import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  baseline,
  evaluatePolicy,
  intersect,
  weakens,
  policyInput,
  policyCommand,
  rules,
  type Rules,
  type PolicyInput,
} from '../packages/decision-contracts/src/policy';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { freshSession, type GitHubSession } from '../lib/auth';
import { requirePaidPolicy } from './billing-protection';
import { reject } from '../lib/staged-api';
import { getDatabase } from './client';
import { audit, context } from './tenant-authority';
const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
const scopeFor = (repository: string | null) => (repository ? 'repo/' + repository : 'organization');

async function authorize(
  tx: PoolClient,
  user: GitHubSession,
  tenant: string,
  repository: string | null,
  edit: boolean,
) {
  if (!user.generation || user.exp <= Date.now() / 1000 || (edit && !freshSession(user)))
    reject(401, 'REAUTHENTICATE');
  await context(tx, tenant);
  const { rows } = await tx.query(
    `SELECT m.role FROM organizations o JOIN memberships m USING(tenant_id)
    WHERE o.tenant_id=$1 AND m.user_id=$2 AND m.account_generation=$3 FOR UPDATE OF o FOR SHARE OF m`,
    [tenant, user.userId, user.generation],
  );
  if (!rows.length || rows[0].role === 'billing') reject(404, 'UNAVAILABLE');
  if (edit && !['owner', 'editor'].includes(rows[0].role)) reject(403, 'SCOPE');
  if (
    repository &&
    !(
      await tx.query(
        `SELECT 1 FROM repository_access WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3
    AND repository=$4 AND expires_at>now() AND ($5=false OR access_level='write') FOR SHARE`,
        [tenant, user.userId, user.generation, repository, edit],
      )
    ).rowCount
  )
    reject(404, 'UNAVAILABLE');
  return rows[0].role as string;
}
export async function activePolicy(tx: PoolClient, tenant: string, repository: string | null) {
  const scope = scopeFor(repository),
    order = repository ? ['enterprise', 'organization', scope] : ['enterprise', scope];
  const { rows } = await tx.query(
    `SELECT v.scope,v.rev,v.rules,v.digest FROM policy_heads h
    JOIN policy_versions v USING(tenant_id,scope,rev) WHERE h.tenant_id=$1 AND h.scope=ANY($2::text[])`,
    [tenant, order],
  );
  const versions = order.flatMap((key) => rows.filter((row) => row.scope === key));
  const apply = (versions: typeof rows) =>
    versions.reduce<Rules>((a, row) => intersect(a, rules.parse(row.rules)), baseline);
  return {
    scope,
    rev: versions.find((v) => v.scope === scope)?.rev ?? 0,
    effectiveRevision: versions.at(-1)?.rev ?? 0,
    digest: digest(versions.map((v) => [v.scope, v.rev, v.digest])),
    parent: apply(versions.filter((v) => v.scope !== scope)),
    effective: apply(versions),
  };
}
/** Trusted evaluation call. Draft simulations have a separate route and never write this result. */
export async function evaluatePublishedPolicy(
  tx: PoolClient,
  tenant: string,
  repository: string,
  input: PolicyInput,
) {
  await context(tx, tenant);
  const head = await activePolicy(tx, tenant, repository);
  const current =
    input.scope.tenant === tenant &&
    input.scope.repository === repository &&
    head.effectiveRevision > 0 &&
    input.scope.policy_rev === head.effectiveRevision &&
    input.scope.policy_digest === head.digest;
  const result = evaluatePolicy(head.effective, current ? input : { ...input, authority: 'unknown' });
  if (!current) result.reasons.push('POLICY_CHANGED');
  return result;
}
export async function readPolicy(user: GitHubSession, tenant: string, repository: string | null) {
  return getDatabase().transaction(async (tx) => {
    await authorize(tx, user, tenant, repository, false);
    const { rev, digest, effective, effectiveRevision } = await activePolicy(tx, tenant, repository);
    return { revision: rev, effective_revision: effectiveRevision, digest, rules: effective };
  });
}
function proposed(parent: Rules, child: Rules) {
  try {
    return intersect(parent, child, true);
  } catch {
    return reject(422, 'PARENT_CONSTRAINT');
  }
}
export async function changePolicy(
  user: GitHubSession,
  tenant: string,
  body: unknown,
  ifMatch: string | null = null,
) {
  const parsed = policyCommand.safeParse(body);
  if (!parsed.success) reject(422, 'INVALID_SHAPE');
  const cmd = parsed.data;
  return getDatabase().transaction(async (tx) => {
    const role=await authorize(tx, user, tenant, cmd.repository, true);
    const head = await activePolicy(tx, tenant, cmd.repository);
    if (cmd.op === 'draft') {
      proposed(head.parent, cmd.rules);
      const { rows } = await tx.query(
        'INSERT INTO policy_drafts(tenant_id,scope,base_digest,rules,actor) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [tenant, head.scope, head.digest, cmd.rules, user.userId],
      );
      await audit(tx, user, tenant, 'policy.drafted', rows[0].id);
      return { draft: rows[0].id, revision: head.rev, etag: head.digest };
    }
    const draft = cmd.draft
      ? (
          await tx.query('SELECT * FROM policy_drafts WHERE tenant_id=$1 AND id=$2 AND scope=$3', [
            tenant,
            cmd.draft,
            head.scope,
          ])
        ).rows[0]
      : null;
    if (cmd.draft && !draft) reject(404, 'UNAVAILABLE');
    if (cmd.op === 'simulate') {
      const proposedRules = draft ? proposed(head.parent, rules.parse(draft.rules)) : head.effective;
      if (cmd.input) {
        if (
          cmd.input.scope.tenant !== tenant ||
          (cmd.repository && cmd.repository !== cmd.input.scope.repository)
        )
          reject(404, 'UNAVAILABLE');
        const before = evaluatePolicy(head.effective, cmd.input);
        const after = evaluatePolicy(proposedRules, cmd.input);
        return {
          simulation: true,
          before,
          after,
          changed_items: before.items.filter((r, i) => canonicalJson(r) !== canonicalJson(after.items[i]))
            .length,
        };
      }
      const history = await tx.query(
        `SELECT e.repository,e.simulation_input FROM policy_evaluations e
        WHERE e.tenant_id=$1 AND ($2::text IS NULL OR e.repository=$2) AND e.observed_at>=now()-interval '30 days'
        ORDER BY e.observed_at DESC,e.id LIMIT 1001`,
        [tenant, cmd.repository],
      );
      const counts = { newly_passing: 0, newly_blocked: 0, unknown: 0, unchanged: 0 };
      const samples = history.rows.slice(0, 1000);
      const keys = cmd.repository ? [] : [...new Set(samples.map((row) => scopeFor(row.repository)))];
      const children = await tx.query(
        `SELECT v.scope,v.rules FROM policy_heads h JOIN policy_versions v USING(tenant_id,scope,rev)
        WHERE h.tenant_id=$1 AND h.scope=ANY($2::text[])`,
        [tenant, keys],
      );
      const repoRules = new Map(children.rows.map((r) => [r.scope, rules.parse(r.rules)]));
      const now = Date.now();
      for (const entry of samples) {
        const parsed = policyInput.safeParse(entry.simulation_input);
        if (
          !parsed.success ||
          parsed.data.scope.tenant !== tenant ||
          parsed.data.scope.repository !== entry.repository
        ) {
          counts.unknown++;
          continue;
        }
        const child = repoRules.get(scopeFor(entry.repository));
        const before = evaluatePolicy(
          child ? intersect(head.effective, child) : head.effective,
          parsed.data,
          now,
        ).result;
        const after = evaluatePolicy(
          child ? intersect(proposedRules, child) : proposedRules,
          parsed.data,
          now,
        ).result;
        const passing = (r: string) => r === 'allow' || r === 'verified_noop';
        if (before === 'incomplete' || after === 'incomplete') counts.unknown++;
        else if (passing(before) === passing(after)) counts.unchanged++;
        else if (passing(after)) counts.newly_passing++;
        else counts.newly_blocked++;
      }
      const result = {
        simulation: true,
        counts,
        days: 30,
        sampled: Math.min(history.rows.length, 1000),
        coverage:
          history.rows.length === 0
            ? 'empty'
            : history.rows.length > 1000 || counts.unknown
              ? 'partial'
              : 'complete',
      };
      if (draft)
        await tx.query(
          `INSERT INTO policy_draft_simulations(tenant_id,draft,actor,account_generation,base_digest,result)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,draft,actor,account_generation) DO UPDATE
        SET base_digest=excluded.base_digest,result=excluded.result,observed_at=now()`,
          [tenant, draft.id, user.userId, user.generation, head.digest, result],
        );
      return result;
    }
    await requirePaidPolicy(tx,tenant,!cmd.repository || role!=='owner');
    if (!ifMatch) reject(428, 'PRECONDITION_REQUIRED');
    if (
      ifMatch !== '"' + head.digest + '"' ||
      draft.base_digest !== head.digest ||
      cmd.expected_revision !== head.rev
    )
      reject(409, 'POLICY_CHANGED');
    const next = proposed(head.parent, rules.parse(draft.rules));
    if (weakens(head.effective, next) && draft.actor === user.userId)
      reject(403, 'INDEPENDENT_PUBLISHER_REQUIRED');
    const simulated = await tx.query(
      `SELECT 1 FROM policy_draft_simulations WHERE tenant_id=$1 AND draft=$2 AND actor=$3
      AND account_generation=$4 AND base_digest=$5 AND observed_at>now()-interval '15 minutes'`,
      [tenant, draft.id, user.userId, user.generation, head.digest],
    );
    if (!simulated.rowCount) reject(428, 'SIMULATION_REQUIRED');
    const rev = head.rev + 1;
    await tx.query(
      'INSERT INTO policy_versions(tenant_id,scope,rev,rules,digest,parent_digest,actor) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [tenant, head.scope, rev, draft.rules, digest(draft.rules), head.digest, user.userId],
    );
    await tx.query(
      'INSERT INTO policy_heads VALUES($1,$2,$3) ON CONFLICT(tenant_id,scope) DO UPDATE SET rev=excluded.rev',
      [tenant, head.scope, rev],
    );
    const { rowCount } = await tx.query(
      `WITH affected AS (UPDATE policy_evaluations SET stale_at=now() WHERE tenant_id=$1 AND state='open'
      AND ($2::text IS NULL OR repository=$2) RETURNING id)
      INSERT INTO policy_rechecks(tenant_id,evaluation,scope,rev) SELECT $1,id,$3,$4 FROM affected`,
      [tenant, cmd.repository, head.scope, rev],
    );
    await tx.query(
      'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND ($2::text IS NULL OR repository=$2) AND active',
      [tenant, cmd.repository],
    );
    await audit(tx, user, tenant, 'policy.published', head.scope + '/' + rev);
    return { revision: rev, pending_rechecks: rowCount };
  });
}
