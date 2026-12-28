import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { costAccess, receiptMember, teamFinance } from './receipt-access';
import { member } from './repository-setup';
import { historyDays } from './billing-protection';
import { audit } from './tenant-authority';
import { eligibleRun } from './run-assertions';
import { runCharges } from './charges';
import { receiptProof } from './run-receipts';
import { scopeSpend } from '../lib/run-receipt';
import { digest } from '../lib/charge-import';
import { cohortDefinition, summarizeCohort, type CohortDefinition, type Start } from '../lib/cost-cohorts';
import { type GitHubSession } from '../lib/auth';
import { staged, reject } from '../lib/staged-api';

const day = 86400000;
export const registerWindow = z.strictObject({
  op: z.literal('register'),
  repository: z.string().regex(/^[1-9]\d{0,15}$/),
  start: z.iso.date(),
  definition: cohortDefinition,
});
export async function registerCohort(
  user: GitHubSession,
  tenant: string,
  cmd: z.infer<typeof registerWindow>,
) {
  staged('COST_COHORTS');
  return getDatabase().transaction(async (tx) => {
    const owner = await member(tx, user, tenant, cmd.repository, true);
    if (owner.role !== 'owner' || !(await costAccess(tx, tenant, cmd.repository, user)))
      reject(403, 'COST_ACCESS_REQUIRED');
    if (!(await teamFinance(tx, tenant))) reject(403, 'TEAM_COHORT_REQUIRED');
    const from = new Date(cmd.start + 'T00:00:00Z'),
      until = new Date(+from + 14 * day);
    const definition = {
      ...cmd.definition,
      artifacts: [...cmd.definition.artifacts].sort(),
      components: [...cmd.definition.components].sort(),
    };
    const version = digest([owner.repository_epoch, cmd.start, definition]);
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,85))', [tenant + '/' + cmd.repository]);
    const prior = (
      await tx.query(
        'SELECT id,digest FROM cost_cohorts WHERE tenant_id=$1 AND repository=$2 AND starts_at<$4 AND ends_at>$3',
        [tenant, cmd.repository, from, until],
      )
    ).rows[0];
    if (prior?.digest === version) return { cohort: String(prior.id) };
    if (prior || +from < Date.now() || +from > Date.now() + 90 * day) reject(409, 'FIXED_WINDOW_REQUIRED');
    const created = (
      await tx.query(
        'INSERT INTO cost_cohorts(tenant_id,repository,repository_epoch,definition,digest,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [tenant, cmd.repository, owner.repository_epoch, definition, version, from, until],
      )
    ).rows[0];
    await audit(tx, user, tenant, 'cohort.preregistered', version);
    return { cohort: String(created.id) };
  });
}
export async function costOverview(user: GitHubSession, tenant: string) {
  staged('RUN_RECEIPTS');
  return getDatabase().transaction(async (tx) => {
    await receiptMember(tx, user, tenant);
    const days = await historyDays(tx, tenant);
    const runs = (
      await tx.query(
        'SELECT r.run_id,r.started_at,r.state' +
          eligibleRun +
          " AND r.owner=$2 AND r.account_generation=$3 AND r.started_at>now()-$4*interval '1 day' ORDER BY r.started_at DESC,r.run_id LIMIT 50",
        [tenant, user.userId, user.generation, days],
      )
    ).rows;
    const team = await teamFinance(tx, tenant);
    const windows =
      team && process.env.TOKPOP_COST_COHORTS === '1'
        ? (
            await tx.query(
              `SELECT c.id,c.repository,c.starts_at,c.ends_at FROM cost_cohorts c JOIN receipt_cost_grants g USING(tenant_id,repository)
      JOIN installed_repositories r USING(tenant_id,repository) JOIN app_installations i ON i.tenant_id=r.tenant_id AND i.installation=r.installation AND i.generation=r.generation
      JOIN memberships m ON m.tenant_id=g.tenant_id AND m.user_id=g.user_id AND m.account_generation=g.account_generation AND m.membership_epoch=g.membership_epoch
      JOIN repository_access a ON a.tenant_id=g.tenant_id AND a.repository=g.repository AND a.user_id=g.user_id AND a.account_generation=g.account_generation
      WHERE c.tenant_id=$1 AND g.user_id=$2 AND g.account_generation=$3 AND i.state='active' AND g.installation=i.installation
      AND g.repository_epoch=coalesce(r.enrollment_epoch,r.generation) AND c.repository_epoch=g.repository_epoch AND a.installation_generation=i.generation
      AND least(a.expires_at,g.expires_at)>clock_timestamp() ORDER BY c.starts_at DESC LIMIT 50`,
              [tenant, user.userId, user.generation],
            )
          ).rows
        : [];
    return {
      team,
      runs: runs.map((r) => ({
        id: String(r.run_id),
        started: r.started_at.toISOString() as string,
        state: String(r.state),
      })),
      windows: windows.map((c) => ({
        id: String(c.id),
        from: c.starts_at.toISOString() as string,
        until: c.ends_at.toISOString() as string,
      })),
    };
  });
}
async function measureStart(
  tx: PoolClient,
  tenant: string,
  r: Parameters<typeof receiptProof>[0] & {
    run_id: string;
    state: string;
    delivered_at: string | null;
    anchor: Date | null;
  },
  d: CohortDefinition,
): Promise<Start> {
  const k = [tenant, r.run_id];
  const seg = (
    await tx.query(
      'SELECT segment,attempt,identity FROM run_segments WHERE tenant_id=$1 AND run_id=$2 ORDER BY segment,attempt',
      k,
    )
  ).rows;
  const artifact = seg.length ? digest(seg[0].identity) : '';
  const original = seg.filter((s) => digest(s.identity) === artifact);
  const switched = original.length !== seg.length;
  const attempts = [...new Set<number>(seg.map((s) => s.attempt))];
  const charges =
    process.env.TOKPOP_PRICE_IMPORT === '1'
      ? await runCharges(tx, tenant, r.run_id)
      : { complete: false, amounts: [] };
  const sameCurrency = !charges.amounts.some(
    (l) => d.components.includes(l.component as (typeof d.components)[number]) && l.currency !== d.currency,
  );
  function subtotal(subset: number[], split: boolean) {
    const rows = charges.amounts.filter((l) => !split || (l.attempt !== null && subset.includes(l.attempt)));
    return scopeSpend(
      rows,
      subset,
      d.components,
      d.currency,
      charges.complete && sameCurrency && ['abandoned', 'stopped'].includes(r.state),
    );
  }
  const all = subtotal(attempts, false);
  const origAttempts = Array.from(new Set<number>(original.map((s) => s.attempt)));
  const ambiguousAttempt = seg.some(
    (s) => digest(s.identity) !== artifact && origAttempts.includes(s.attempt),
  );
  const outcome = receiptProof(r).outcome;
  const checks = (
    await tx.query(
      "SELECT count(*)::int n,bool_and(conclusion IN ('pass','success')) AS clean FROM assertion_checks WHERE tenant_id=$1 AND run_id=$2",
      k,
    )
  ).rows[0];
  return {
    artifact,
    outcome,
    taskOutcome: switched ? 'unknown' : outcome,
    attempts: attempts.length,
    switched,
    all: all.total,
    original: switched ? (ambiguousAttempt ? null : subtotal(origAttempts, true).total) : all.total,
    known: all.known,
    duration: r.delivered_at ? Math.max(0, Date.parse(r.delivered_at) - Number(r.anchor)) : null,
    firstPass:
      outcome === 'verified' && checks.n > 0
        ? attempts.length === 1 && checks.clean === true
        : outcome === 'unknown'
          ? null
          : false,
  };
}
export async function readCohort(user: GitHubSession, tenant: string, id: string) {
  staged('RUN_RECEIPTS');
  staged('COST_COHORTS');
  if (!z.uuid().safeParse(id).success) reject(404, 'INACCESSIBLE');
  return getDatabase().transaction(async (tx) => {
    await receiptMember(tx, user, tenant);
    const c = (await tx.query('SELECT * FROM cost_cohorts WHERE tenant_id=$1 AND id=$2', [tenant, id]))
      .rows[0];
    if (!c || !(await costAccess(tx, tenant, c.repository, user))) reject(404, 'INACCESSIBLE');
    const m = await member(tx, user, tenant, c.repository);
    if (m.repository_epoch !== c.repository_epoch) reject(404, 'INACCESSIBLE');
    if (!(await teamFinance(tx, tenant))) reject(403, 'TEAM_COHORT_REQUIRED');
    const def = cohortDefinition.parse(c.definition),
      mature = Date.now() >= Number(c.ends_at) + 14 * day;
    const rows =
      mature && c.enrolled <= 250
        ? (
            await tx.query(
              "SELECT r.run_id,r.state,s.snapshot,s.outcome,s.proof_version,s.anchor_at AS anchor,s.delivery->>'landed_at' AS delivered_at" +
                eligibleRun +
                ' AND r.repository=$2 AND EXISTS (SELECT 1 FROM cohort_starts t WHERE t.tenant_id=r.tenant_id AND t.run_id=r.run_id AND t.cohort_id=$3) ORDER BY r.run_id LIMIT 251 FOR SHARE OF r,g,d,ir,i,a,owner',
              [tenant, c.repository, id],
            )
          ).rows
        : [];
    const starts: Start[] = [];
    if (rows.length === c.enrolled && rows.length <= 250)
      for (const row of rows)
        starts.push(
          await measureStart(
            tx,
            tenant,
            {
              ...row,
              run_id: row.run_id,
              state: row.state,
              delivered_at: row.delivered_at,
              anchor: row.anchor,
            },
            def,
          ),
        );
    return {
      definition: def,
      revision: String(c.digest),
      from: c.starts_at.toISOString() as string,
      until: c.ends_at.toISOString() as string,
      ...summarizeCohort(def, starts, c.enrolled, mature),
    };
  });
}
