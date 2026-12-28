import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { member } from './repository-setup';
import { historyDays } from './billing-protection';
import { sharedRun } from './run-assertions';
import { costAccess, receiptMember } from './receipt-access';
import { runCharges } from './charges';
import { workflowProofVersion } from '../lib/assertion-proof';
import { reject, staged } from '../lib/staged-api';
import type { GitHubSession } from '../lib/auth';
import { componentSpend, scopeSpend, summarizeUsage } from '../lib/run-receipt';
import { valueUsage } from '../packages/usage-core/src/rates';
import { transferPlan } from '../packages/decision-contracts/src/meter/transfer';
import { usage, type Usage } from '../packages/decision-contracts/src/meter/contracts';

export function receiptProof(row: {
  outcome?: string;
  reason?: string;
  durability?: string;
  proof_version?: number;
  snapshot?: { definition: { kind: string } };
  checked_at?: Date;
}) {
  if (process.env.TOKPOP_RUN_PROOF !== '1' || !row.snapshot)
    return { outcome: 'unknown', reason: 'NO_BASELINE_VERIFIER', durability: 'unknown', checked: null };
  if (row.snapshot.definition.kind === 'workflow' && (row.proof_version ?? 0) < workflowProofVersion)
    return { outcome: 'unknown', reason: 'WORKFLOW_RECHECK_REQUIRED', durability: 'unknown', checked: null };
  return {
    outcome: row.outcome ?? 'unknown',
    reason: row.reason ?? 'ASSERTION_UNVERIFIED',
    durability: row.durability ?? 'unknown',
    checked: row.checked_at?.toISOString() ?? null,
  };
}
export async function readReceipt(user: GitHubSession, tenant: string, run: string) {
  staged('RUN_RECEIPTS');
  if (!z.uuid().safeParse(run).success) reject(404, 'INACCESSIBLE');
  return getDatabase().transaction(async (tx) => {
    await receiptMember(tx, user, tenant);
    const repo = (
      await tx.query('SELECT repository FROM effort_runs WHERE tenant_id=$1 AND run_id=$2', [tenant, run])
    ).rows[0]?.repository;
    if (!repo) reject(404, 'INACCESSIBLE');
    const viewer = await member(tx, user, tenant, repo);
    const days = await historyDays(tx, tenant);
    const row = (
      await tx.query(
        'SELECT r.owner,r.state,r.started_at,r.account_generation,r.decision,s.snapshot,s.outcome,s.reason,s.durability,s.proof_version,s.checked_at' +
          sharedRun +
          " AND r.started_at>now()-$4*interval '1 day' FOR SHARE OF r,g,d,ir,i,a,owner",
        [tenant, repo, run, days],
      )
    ).rows[0];
    if (!row) reject(404, 'INACCESSIBLE');
    const own = row.owner === user.userId && row.account_generation === user.generation;
    const money = await costAccess(tx, tenant, repo, user);
    if (!own && !money && !['owner', 'editor', 'reviewer'].includes(viewer.role)) reject(404, 'INACCESSIBLE');
    const proof = receiptProof(row);
    const header = {
      repository: String(repo),
      outcome: proof.outcome,
      reason: proof.reason,
      checked: proof.checked,
      durability: proof.durability,
    };
    if (!own && !money) return { view: 'proof' as const, ...header };
    const segments = (
      await tx.query(
        'SELECT segment,attempt,artifact FROM run_segments WHERE tenant_id=$1 AND run_id=$2 ORDER BY segment,attempt LIMIT 1001',
        [tenant, run],
      )
    ).rows;
    const details = await usageDetails(tx, tenant, run, row.state, money);
    const attempts = [...new Set<number>(segments.map((s) => s.attempt))];
    const charges =
      money && process.env.TOKPOP_PRICE_IMPORT === '1'
        ? await runCharges(tx, tenant, run)
        : { complete: false, amounts: [] };
    const currencies = [...new Set(charges.amounts.map((l) => l.currency))].sort();
    return {
      view: 'receipt' as const,
      ...header,
      own,
      state: String(row.state),
      started: row.started_at.toISOString() as string,
      segments: segments
        .slice(0, 1000)
        .map((s) => ({
          segment: Number(s.segment),
          attempt: Number(s.attempt),
          artifact: String(s.artifact),
        })),
      usage: details.usage,
      sources: details.sources,
      gaps: details.gaps,
      coverage: details.coverage,
      costs: money
        ? {
            matched: currencies.map((currency) => {
              const scope = ['model', 'dedicated_ci'],
                settled = charges.complete && ['stopped', 'abandoned'].includes(row.state);
              return {
                currency,
                components: ['model', 'tool', 'dedicated_ci'].map((c) =>
                  componentSpend(charges.amounts, attempts, c, currency),
                ),
                modelAndCi: scopeSpend(charges.amounts, attempts, scope, currency, settled),
                attempts: attempts.map((n) => ({
                  number: n,
                  ...scopeSpend(
                    charges.amounts.filter((l) => l.attempt === n),
                    [n],
                    scope,
                    currency,
                    settled,
                  ),
                })),
              };
            }),
            provisional: charges.amounts
              .filter((l) => l.basis === 'before_credits')
              .map((l) => ({
                component: l.component,
                amount: l.amount,
                currency: l.currency,
                revision: l.revision,
              })),
            estimate: details.estimate,
            inputsAvailable: charges.complete,
          }
        : null,
    };
  });
}
async function usageDetails(tx: PoolClient, tenant: string, run: string, state: string, price: boolean) {
  const k = [tenant, run];
  const streams = (
    await tx.query(
      'SELECT stream_id,span_id,source,adapter,model,basis,segment,attempt FROM source_leases WHERE tenant_id=$1 AND run_id=$2 ORDER BY attempt,segment,stream_id LIMIT 1001',
      k,
    )
  ).rows;
  const rows = (
    await tx.query(
      `SELECT u.*, l.span_id,l.source,l.adapter,l.model,l.basis,l.segment,l.attempt
    FROM usage_events u JOIN source_leases l USING(tenant_id,run_id,stream_id)
    WHERE u.tenant_id=$1 AND u.run_id=$2 AND u.expires_at>now() ORDER BY u.stream_id,u.seq LIMIT 10001`,
      k,
    )
  ).rows;
  const limited = rows.length > 10000 || streams.length > 1000;
  const events: Usage[] = limited
    ? []
    : rows.map((e) =>
        usage.parse({
          kind: 'usage.final',
          span: e.span_id,
          event: e.event,
          seq: e.seq,
          rev: e.rev,
          supersedes: e.rev === 1 ? null : e.rev - 1,
          attempt: e.attempt,
          segment: e.segment,
          source: e.source,
          adapter: e.adapter,
          model: e.model,
          basis: e.basis,
          rate_key: e.rate_key,
          duration_ms: e.duration_ms,
          time_bucket_utc: e.time_bucket.toISOString(),
          units: e.units,
          coverage: e.coverage,
          gap_codes: e.gap_codes,
        }),
      );
  const gaps = new Set<string>(
    (await tx.query('SELECT DISTINCT code FROM run_gaps WHERE tenant_id=$1 AND run_id=$2', k)).rows.map(
      (g) => g.code,
    ),
  );
  for (const event of events) for (const gap of event.gap_codes) gaps.add(gap);
  const transfer = (
    await tx.query(
      'SELECT plan,earliest FROM meter_transfers WHERE tenant_id=$1 AND run_id=$2 AND revoked_at IS NULL',
      k,
    )
  ).rows[0];
  const plan = transfer ? transferPlan.parse(transfer.plan) : null;
  if (plan) for (const span of plan.spans) for (const gap of span.gaps) gaps.add(gap);
  if (limited) gaps.add('DETAIL_LIMIT');
  if (plan && plan.spans.reduce((n, s) => n + s.count, 0) !== events.length) gaps.add('MISSING_RANGE');
  const measured = summarizeUsage(events);
  const complete = state === 'stopped' && !!plan && measured.complete && !gaps.size;
  let estimate: Pick<
    ReturnType<typeof valueUsage>,
    'revision' | 'currency' | 'known_amount' | 'amount' | 'coverage'
  > | null = null;
  if (price && events.length && process.env.TOKPOP_METER_RATES === '1') {
    const catalogs = (
      await tx.query(
        'SELECT catalog FROM meter_rate_catalogs WHERE tenant_id=$1 AND retired_at IS NULL ORDER BY approved_at DESC LIMIT 2',
        [tenant],
      )
    ).rows;
    if (catalogs.length === 1 && plan) {
      const accepted = (
        await tx.query('SELECT max(created_at) AS at FROM meter_batches WHERE tenant_id=$1 AND run_id=$2', k)
      ).rows[0]?.at;
      const windows = Object.fromEntries(
        events.map((e) => [e.span, { from: e.time_bucket_utc, until: accepted?.toISOString() ?? null }]),
      );
      try {
        const v = valueUsage(catalogs[0].catalog, events, windows, { tenant, complete });
        estimate = {
          revision: v.revision,
          currency: v.currency,
          known_amount: v.known_amount,
          amount: v.amount,
          coverage: v.coverage,
        };
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !['REVISION_GAP', 'EVENT_CONFLICT', 'AMOUNT_OVERFLOW'].includes(error.message)
        )
          throw error;
        gaps.add(error.message);
      }
    }
  }
  return {
    usage: measured,
    sources: streams
      .slice(0, 1000)
      .map((s) => ({
        source: String(s.source),
        model: String(s.model),
        basis: String(s.basis),
        adapter: Number(s.adapter),
        attempt: Number(s.attempt),
        segment: Number(s.segment),
      })),
    estimate,
    gaps: [...gaps].sort(),
    coverage: complete && !gaps.size ? 'complete' : events.length ? 'partial' : 'unknown',
  };
}
export type PrivateReceipt = Awaited<ReturnType<typeof readReceipt>>;
