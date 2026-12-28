import { requirePaidPolicy } from './billing-protection';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { getDatabase } from './client';
import { repositoryAccess } from './decision-links';
import { member } from './repository-setup';
import { audit } from './tenant-authority';
import { activePolicy } from './policy';
import { enrollment, activeReleases, artifactWitness } from './repository-preview';
import { decisionRepository } from '../lib/staging-github';
import { currentPull } from '../lib/preview-github';
import { reviewScope, reviewable, uniqueHead, type PreviewItem } from '../lib/scoped-review';
import { reject } from '../lib/staged-api';
import type { GitHubSession } from '../lib/auth';

const redacted = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    (v) => !/[\r\n@<>]|https?:\/\/|(?:bearer|password|secret|token)\s*[:=]|[A-Za-z0-9_\-]{36,}/i.test(v),
  );
export const reviewCommand = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('request'),
    evaluation: z.uuid(),
    item: z.int().min(0).max(127),
    hours: z.int().min(1).max(24),
    reason: z.literal('UNMAPPED_TASK'),
    note: redacted.optional(),
  }),
  z.strictObject({
    op: z.enum(['approve', 'reject']),
    case: z.uuid(),
    reason: z.enum(['BOUNDED_EXCEPTION', 'CORRECT_DEPENDENCY', 'INSUFFICIENT_EVIDENCE']),
  }),
]);
type Connect = typeof decisionRepository;
async function currentContext(
  tx: PoolClient,
  tenant: string,
  repository: string,
  evaluation: string,
  idx: number,
  connect: Connect,
) {
  const previous = (
    await tx.query('SELECT * FROM repository_previews WHERE tenant_id=$1 AND repository=$2 AND id=$3', [
      tenant,
      repository,
      evaluation,
    ])
  ).rows[0];
  if (!previous) reject(404, 'INACCESSIBLE');
  const e = await enrollment(tx, tenant, repository);
  // Match the immutable tuple across equivalent subsequent evaluations.
  const latest = (
    await tx.query(
      `SELECT p.*,v.stale_at,v.simulation_input FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id)
    WHERE p.tenant_id=$1 AND p.repository=$2 AND p.pr=$3 AND v.state='open' FOR SHARE OF p,v`,
      [tenant, repository, previous.pr],
    )
  ).rows[0];
  const item: PreviewItem | undefined = previous.outcome.items[idx];
  if (
    !latest ||
    !item ||
    previous.generation !== e.generation ||
    latest.generation !== e.generation ||
    previous.base_oid !== latest.base_oid ||
    previous.head_oid !== latest.head_oid ||
    previous.policy_digest !== latest.policy_digest ||
    previous.evidence_digest !== latest.evidence_digest ||
    latest.stale_at ||
    latest.simulation_input?.complete !== true ||
    latest.simulation_input.authority !== 'pass' ||
    !reviewable(item)
  )
    reject(409, 'STALE_OR_INELIGIBLE');
  const repo = await connect(e.installation, e.repository);
  const p = await currentPull(repo, e, latest.pr);
  if (
    !p ||
    p.head !== latest.head_oid ||
    p.base !== latest.base_oid ||
    p.actor !== latest.actor ||
    !(await uniqueHead(repo, e, p))
  )
    reject(409, 'HEAD_CHANGED_OR_SHARED');
  const policy = await activePolicy(tx, tenant, repository);
  if (policy.digest !== latest.policy_digest || !policy.effective.allow_exceptions?.includes('UNMAPPED_TASK'))
    reject(409, 'POLICY_CHANGED');
  const items: PreviewItem[] = latest.outcome.items;
  const { witness } = await artifactWitness(
    tx,
    e,
    items.map((i) => i.artifact),
    await activeReleases(tx),
    policy.digest,
  );
  if (witness !== latest.evidence_digest) reject(409, 'EVIDENCE_CHANGED');
  const scope = reviewScope(e, p, policy.digest, witness, item);
  if (!items.some((v) => reviewable(v) && reviewScope(e, p, policy.digest, witness, v) === scope))
    reject(409, 'STALE_OR_INELIGIBLE');
  return { scope, prActor: p.actor, live: latest.id };
}
export async function reviewAction(
  user: GitHubSession,
  tenant: string,
  repository: string,
  raw: unknown,
  connect: Connect = decisionRepository,
) {
  const parsed = reviewCommand.safeParse(raw);
  if (!parsed.success) reject(422, 'INVALID_REVIEW');
  const cmd = parsed.data;
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository, true);
    // Match policy publication lock order and serialize dispositions for this organization.
    await tx.query('SELECT 1 FROM organizations WHERE tenant_id=$1 FOR UPDATE', [tenant]);
    if (cmd.op === 'approve') await requirePaidPolicy(tx,tenant,true);
    if (cmd.op === 'request') {
      const ctx = await currentContext(tx, tenant, repository, cmd.evaluation, cmd.item, connect);
      const existing = await tx.query(
        "SELECT id FROM review_cases WHERE tenant_id=$1 AND repository=$2 AND scope_digest=$3 AND state IN ('pending','approved') AND expires_at>clock_timestamp()",
        [tenant, repository, ctx.scope],
      );
      if (existing.rowCount) reject(409, 'CASE_EXISTS');
      const { rows } = await tx.query(
        `INSERT INTO review_cases(tenant_id,repository,evaluation,item_index,scope_digest,requested_by,requester_generation,
        reason,redacted_note,state,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',clock_timestamp()+$10*interval '1 hour') RETURNING id,expires_at`,
        [
          tenant,
          repository,
          cmd.evaluation,
          cmd.item,
          ctx.scope,
          user.userId,
          user.generation,
          cmd.reason,
          cmd.note ?? null,
          cmd.hours,
        ],
      );
      await audit(tx, user, tenant, 'review.requested', rows[0].id);
      return rows[0];
    }
    if (!['owner', 'reviewer'].includes(m.role)) reject(403, 'REVIEWER_REQUIRED');
    const row = (
      await tx.query('SELECT * FROM review_cases WHERE tenant_id=$1 AND repository=$2 AND id=$3 FOR UPDATE', [
        tenant,
        repository,
        cmd.case,
      ])
    ).rows[0];
    if (!row) reject(404, 'INACCESSIBLE');
    if (row.state !== 'pending' || +row.expires_at <= Date.now()) reject(409, 'CASE_CLOSED');
    await repositoryAccess(tx, tenant, repository, row.requested_by, row.requester_generation, true);
    if (row.requested_by === user.userId) reject(403, 'SELF_REVIEW');
    const ctx = await currentContext(tx, tenant, repository, row.evaluation, row.item_index, connect);
    const gh = await tx.query('SELECT github_id FROM users WHERE id=$1 AND account_generation=$2', [
      user.userId,
      user.generation,
    ]);
    if ('github:' + gh.rows[0]?.github_id === ctx.prActor) reject(403, 'SELF_REVIEW');
    if (ctx.scope !== row.scope_digest) reject(409, 'STALE_OR_INELIGIBLE');
    if ((cmd.op === 'approve') !== (cmd.reason === 'BOUNDED_EXCEPTION')) reject(422, 'INVALID_DISPOSITION');
    const state = cmd.op === 'approve' ? 'approved' : 'rejected';
    const changed = await tx.query(
      `UPDATE review_cases SET state=$4,reviewed_by=$5,disposition=$6,reviewer_generation=$7,closed_at=clock_timestamp()
      WHERE tenant_id=$1 AND repository=$2 AND id=$3 AND state='pending' AND expires_at>clock_timestamp() RETURNING id`,
      [tenant, repository, row.id, state, user.userId, cmd.reason, user.generation],
    );
    if (!changed.rowCount) reject(409, 'CASE_CLOSED');
    await tx.query(
      'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND ($2::text IS NULL OR repository=$2) AND active',
      [tenant, repository],
    );
    await tx.query('UPDATE policy_evaluations SET stale_at=now() WHERE tenant_id=$1 AND id=$2', [
      tenant,
      ctx.live,
    ]);
    await audit(tx, user, tenant, 'review.' + state, row.id);
    return { id: row.id, state };
  });
}
export async function reviewWorkspace(user: GitHubSession, tenant: string, repository: string) {
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository);
    const cases = await tx.query(
      `SELECT c.id,c.evaluation,c.item_index,c.requested_by,c.reason,c.redacted_note,c.expires_at,c.reviewed_by,c.disposition,
      CASE WHEN c.expires_at<=now() AND c.state IN ('pending','approved') THEN 'expired' ELSE c.state END AS state,
      p.pr,p.head_oid,p.base_oid,p.policy_digest,p.outcome->'items'->c.item_index AS item
      FROM review_cases c JOIN repository_previews p ON (p.tenant_id,p.id)=(c.tenant_id,c.evaluation)
      WHERE c.tenant_id=$1 AND c.repository=$2 AND p.generation=$3 ORDER BY c.created_at DESC LIMIT 100`,
      [tenant, repository, m.generation],
    );
    const latest = await tx.query(
      `SELECT p.id,p.pr,p.head_oid,p.outcome FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id)
      WHERE p.tenant_id=$1 AND p.repository=$2 AND p.generation=$3 AND v.state='open' AND v.stale_at IS NULL ORDER BY p.created_at DESC LIMIT 100`,
      [tenant, repository, m.generation],
    );
    const policy = await activePolicy(tx, tenant, repository);
    const eligible = policy.effective.allow_exceptions?.includes('UNMAPPED_TASK')
      ? latest.rows.flatMap((p) =>
          (p.outcome.items as PreviewItem[]).flatMap((item, index) =>
            reviewable(item) ? [{ evaluation: p.id, pr: p.pr, head: p.head_oid, index, item }] : [],
          ),
        )
      : [];
    return { role: m.role, user: user.userId, cases: cases.rows, eligible };
  });
}
export async function reviewAudit(user: GitHubSession, tenant: string, repository: string) {
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository);
    if (!['owner', 'reviewer', 'editor'].includes(m.role)) reject(403, 'SCOPE');
    const result = await tx.query(
      `SELECT a.action,a.actor_id,a.resource_id,a.created_at FROM audit_events a WHERE a.tenant_id=$1 AND (
      (a.action IN ('inventory.classified','repository.inspected','artifact.observed','admission.staged','admission.canaries_verified') AND a.resource_id=$2) OR
      (a.action LIKE 'review.%' AND EXISTS(SELECT 1 FROM review_cases c WHERE c.tenant_id=a.tenant_id AND c.repository=$2 AND c.id::text=a.resource_id)) OR
      (a.action='policy.drafted' AND EXISTS(SELECT 1 FROM policy_drafts d WHERE d.tenant_id=a.tenant_id AND d.scope='repo/'||$2 AND d.id::text=a.resource_id)) OR
      (a.action='policy.published' AND split_part(a.resource_id,'/',1)='repo' AND split_part(a.resource_id,'/',2)=$2))
      UNION ALL SELECT 'artifact.observed','artifact-verifier',h.digest,h.accepted_at FROM artifact_observation_history h WHERE h.tenant_id=$1 AND h.repository=$2
      ORDER BY created_at DESC,resource_id LIMIT 100`,
      [tenant, repository],
    );
    return { events: result.rows };
  });
}
