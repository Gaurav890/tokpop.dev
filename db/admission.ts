import { observeProposal } from './coverage-observations';
import { reserveProtection, serviceEnded } from './billing-protection';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { audit, context } from './tenant-authority';
import { enrollment, assessPull } from './repository-preview';
import { member } from './repository-setup';
import { activePolicy } from './policy';
import { type GitHubSession } from '../lib/auth';
import { hash } from '../lib/decision-catalog';
import { canonicalJson, gitOid } from '../packages/decision-contracts/src/shared';
import type { DependencyChange } from '../packages/decision-contracts/src/decision';
import { installationFixture } from '../lib/staging-fixture.mjs';
import { admissionRepository, providerId } from '../lib/staging-github';
import { effectiveRule, ruleFresh, type RuleReport } from '../lib/repository-rules';
import {
  currentPull,
  previewDiff,
  type PreviewRepo,
  type Enrollment,
  type Pull,
} from '../lib/preview-github';
import {
  admissionCheck,
  baseIncluded,
  groupCurrent,
  groupMembers,
  pullContexts,
  subjectKey,
  subjectSchema,
  writeAdmission,
  type Subject,
} from '../lib/admission-github';
import { reject, ServiceError, staged } from '../lib/staged-api';

export type Connect = (installation: string, repository: string) => Promise<PreviewRepo>;
export function workerScope(e: Enrollment) {
  const fixture = installationFixture();
  if (
    e.app !== process.env.TOKPOP_APP_ID ||
    (fixture && (fixture.organization !== e.tenant || fixture.repository !== e.repository))
  )
    reject(403, 'INVALID_SCOPE');
}
const scopeKeys = (e: Enrollment) => [e.tenant, e.repository, e.repositoryEpoch ?? e.generation];
const targetFilter = 'tenant_id=$1 AND repository=$2 AND generation=$3';
export async function queueAdmission(
  tx: PoolClient,
  tenant: string,
  repository: string,
  generation: number,
  subject: Subject,
  destroyed = false,
) {
  const s = subjectSchema.parse(subject);
  // A destroyed group is a tombstone. A delayed checks_requested cannot revive it.
  await tx.query(
    `INSERT INTO admission_subjects(tenant_id,repository,generation,subject_key,subject,active)
    SELECT tenant_id,repository,generation,$4,$5,$6 FROM admission_targets WHERE ${targetFilter}
    ON CONFLICT(tenant_id,repository,generation,subject_key) DO UPDATE SET subject=excluded.subject, due_at=now(),
    active=CASE WHEN excluded.subject->>'kind'='group' THEN admission_subjects.active AND excluded.active ELSE excluded.active END`,
    [tenant, repository, generation, subjectKey(s), s, !destroyed],
  );
}

const stageCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('stage_admission') }),
  z.strictObject({
    op: z.literal('verify_admission'),
    failure: z.uuid(),
    success: z.uuid(),
    blocked: z.literal(true),
  }),
]);
async function rememberRule(tx: PoolClient, e: Enrollment, repo: PreviewRepo) {
  const report = await effectiveRule(repo, e.target, e.app);
  await tx.query(`UPDATE admission_targets SET rule_report=$4,rule_checked_at=now() WHERE ${targetFilter}`, [
    ...scopeKeys(e),
    report,
  ]);
  return report;
}
export async function configureAdmission(
  user: GitHubSession,
  tenant: string,
  repository: string,
  command: unknown,
  connect: Connect = admissionRepository,
) {
  staged('ADMISSION');
  const parsed = stageCommand.safeParse(command);
  if (!parsed.success) reject(422, 'INVALID_ADMISSION_COMMAND');
  return getDatabase().transaction(async (tx) => {
    if ((await member(tx, user, tenant, repository, true)).role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const repo = await connect(e.installation, e.repository);
    if (repo.owner !== e.tenant) reject(403, 'INVALID_SCOPE');
    const cmd = parsed.data;
    if (cmd.op === 'stage_admission') {
      await reserveProtection(tx,e);
      const start = gitOid.parse((await repo.read('/branches/' + encodeURIComponent(e.target))).commit?.sha);
      const inserted = await tx.query(
        `INSERT INTO admission_targets(tenant_id,repository,generation,target,start_oid,staged_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [...scopeKeys(e), e.target, start, user.userId],
      );
      if (inserted.rowCount) await audit(tx, user, tenant, 'admission.staged', repository);
      const report = await rememberRule(tx, e, repo);
      for (const { number } of await openHeads(repo, e))
        await queueAdmission(tx, tenant, repository, e.repositoryEpoch, { kind: 'pull', number });
      return { staged: true, rule: report };
    }
    const target = await tx.query(
      `SELECT 1 FROM admission_targets WHERE ${targetFilter} FOR UPDATE`,
      scopeKeys(e),
    );
    if (!target.rowCount) reject(409, 'STAGE_REQUIRED');
    const rows = (
      await tx.query(
        `SELECT * FROM admission_runs WHERE ${targetFilter} AND id=ANY($4::uuid[]) AND evaluated_at>now()-interval '1 day'`,
        [...scopeKeys(e), [cmd.failure, cmd.success]],
      )
    ).rows;
    const failed = rows.find((r) => r.id === cmd.failure),
      passed = rows.find((r) => r.id === cmd.success);
    if (
      !failed ||
      !passed ||
      failed.conclusion !== 'failure' ||
      passed.conclusion !== 'success' ||
      failed.app !== e.app ||
      passed.app !== e.app ||
      failed.head_oid === passed.head_oid ||
      failed.evaluated_at >= passed.evaluated_at ||
      !(
        failed.proof.issue === null ||
        ['GROUP_MEMBER_REVIEW', 'GROUP_CONFLICT', 'GROUP_TUPLE_MISMATCH'].includes(failed.proof.issue)
      ) ||
      !failed.proof.members.length ||
      (!failed.proof.changes.length && failed.subject.kind !== 'group') ||
      failed.subject.kind !== passed.subject.kind ||
      !failed.proof.members.some((a: Pull) => passed.proof.members.some((b: Pull) => b.number === a.number))
    )
      reject(422, 'CANARY_PAIR_UNVERIFIED');
    for (const r of [failed, passed]) {
      const observed = await admissionCheck(repo, e, r.head_oid);
      if (
        !observed ||
        observed.id !== r.provider_id ||
        observed.conclusion !== r.conclusion ||
        observed.status !== 'completed'
      )
        reject(409, 'CANARY_CHANGED');
    }
    const s = subjectSchema.parse(passed.subject);
    if (
      s.kind === 'pull'
        ? (await currentPull(repo, e, s.number))?.head !== passed.head_oid
        : !(await groupCurrent(repo, e, s))
    )
      reject(409, 'CANARY_CHANGED');
    const current = await evaluateSafely(tx, e, repo, s, passed.base_oid, passed.head_oid);
    if (!passing(current.result) || canonicalJson(current) !== canonicalJson(passed.proof))
      reject(409, 'CANARY_CHANGED');
    const rule = await rememberRule(tx, e, repo);
    const mode = s.kind === 'pull' ? 'strict' : 'queue';
    if (!rule.pull_request || !rule.expected_app || !(mode === 'queue' ? rule.queue : rule.strict))
      reject(409, 'RULE_UNVERIFIED');
    await tx.query(
      `UPDATE admission_targets SET canary_proof=coalesce(canary_proof,'{}'::jsonb)||$4::jsonb WHERE ${targetFilter}`,
      [
        ...scopeKeys(e),
        {
          [mode]: {
            failure: cmd.failure,
            success: cmd.success,
            owner: user.userId,
            observed_at: new Date().toISOString(),
          },
        },
      ],
    );
    await audit(tx, user, tenant, 'admission.canaries_verified', repository);
    return { verified: mode, bypass: rule.bypass };
  });
}

export async function openHeads(repo: Pick<PreviewRepo, 'read'>, e: Enrollment) {
  const heads = new Map<number, { number: number; head: string; base: string }>();
  for (let page = 1; page <= 10; page++) {
    const batch = await repo.read(
      '/pulls?state=open&base=' + encodeURIComponent(e.target) + '&per_page=100&page=' + page,
    );
    if (!Array.isArray(batch) || batch.length > 100) reject(503, 'INCOMPLETE_PULLS');
    for (const r of batch) {
      if (r.state !== 'open' || String(r.base?.repo?.id) !== e.repository || r.base.ref !== e.target)
        reject(503, 'INCOMPLETE_PULLS');
      const number = Number(providerId(r.number)),
        head = gitOid.parse(r.head?.sha),
        base = gitOid.parse(r.base?.sha);
      if (heads.has(number)) reject(503, 'INCOMPLETE_PULLS');
      heads.set(number, { number, head, base });
    }
    if (batch.length < 100) return [...heads.values()];
  }
  return reject(503, 'INCOMPLETE_PULLS');
}
export function coverage(target: {
  rule_report: RuleReport | null;
  rule_checked_at: Date | null;
  canary_proof: Record<string, unknown> | null;
}) {
  const r = target.rule_report;
  if (!target.rule_checked_at || !ruleFresh(target.rule_checked_at)) return 'stale';
  if (!r?.pull_request || !r.expected_app) return 'unverified';
  return (r.strict && target.canary_proof?.strict) || (r.queue && target.canary_proof?.queue)
    ? 'verified'
    : 'unverified';
}
export async function admissionStatus(user: GitHubSession, tenant: string, repository: string) {
  staged('ADMISSION');
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository);
    const keys = [tenant, repository, m.repository_epoch];
    const t = (
      await tx.query(
        `SELECT target,rule_report,rule_checked_at,canary_proof FROM admission_targets WHERE ${targetFilter}`,
        keys,
      )
    ).rows[0];
    const runs = (
      await tx.query(
        `SELECT id,subject,head_oid,base_oid,conclusion,provider_id,proof->>'result' AS result,proof->>'issue' AS issue,proof->'reasons' AS reasons,proof->'items' AS items,ARRAY(SELECT c->>'name' FROM jsonb_array_elements(proof->'changes') c) AS dependencies,evaluated_at FROM admission_runs WHERE ${targetFilter} ORDER BY evaluated_at DESC LIMIT 30`,
        keys,
      )
    ).rows;
    const due = (
      await tx.query(
        `SELECT count(*)::int AS n FROM admission_subjects WHERE ${targetFilter} AND active AND (due_at<=now() OR EXISTS(SELECT 1 FROM evidence_releases r WHERE greatest(r.published_at,r.withdrawn_at)>admission_subjects.last_evaluated_at))`,
        keys,
      )
    ).rows[0].n;
    return {
      staged: !!t,
      pending: due,
      coverage: t
        ? coverage({
            rule_report: t.rule_report,
            rule_checked_at: t.rule_checked_at,
            canary_proof: t.canary_proof,
          })
        : 'unverified',
      rule: t?.rule_report ?? null,
      checked_at: t?.rule_checked_at ?? null,
      canaries: t?.canary_proof ?? null,
      runs,
    };
  });
}

type Proof = {
  groupPath?: string[];
  result: string;
  issue: string | null;
  members: Pull[];
  changes: DependencyChange[];
  decisions: (string | null)[];
  policy: string | null;
  witnesses: string[];
  reasons: string[];
  items: { result: string; reasons: string[]; task?: string }[];
};
function blocked(issue: string): Proof {
  return {
    result: 'incomplete',
    issue,
    members: [],
    changes: [],
    decisions: [],
    policy: null,
    witnesses: [],
    reasons: [issue],
    items: [],
  };
}
const passing = (result: string) => result === 'allow' || result === 'verified_noop';
async function evaluate(
  tx: PoolClient,
  e: Enrollment,
  repo: PreviewRepo,
  s: Subject,
  base: string,
  head: string,
): Promise<Proof> {
  let members: Pull[], groupPath: string[] | undefined;
  if (s.kind === 'group') {
    if (!(await groupCurrent(repo, e, s))) return blocked('GROUP_CHANGED');
    const matching = await repo.read('/commits/' + head + '/pulls?per_page=100');
    if (
      !Array.isArray(matching) ||
      matching.length >= 100 ||
      matching.some((r) => r.state === 'open' && r.head?.sha === head)
    )
      return blocked('SHARED_HEAD_CONFLICT');
    const group = await groupMembers(repo, e, s);
    members = group.members;
    groupPath = group.path;
  } else {
    if (
      (
        await tx.query(
          `SELECT 1 FROM admission_subjects WHERE ${targetFilter} AND active AND subject_key=$4`,
          [...scopeKeys(e), 'group/' + head],
        )
      ).rowCount
    )
      return blocked('SHARED_HEAD_CONFLICT');
    const p = await currentPull(repo, e, s.number);
    if (!p || p.head !== head || p.base !== base) return blocked('HEAD_CHANGED');
    if (!(await baseIncluded(repo, base, head))) return blocked('BASE_NOT_CURRENT');
    members = await pullContexts(repo, e, p);
  }
  const proofs: Proof[] = [];
  for (const p of members) {
    const a = await assessPull(tx, e, repo, p, await previewDiff(repo, e, p));
    proofs.push({
      result: a.outcome.result,
      issue: null,
      members: [p],
      changes: a.diff.changes,
      decisions: a.decisions,
      policy: a.input.scope.policy_digest,
      witnesses: [a.witness],
      reasons: a.outcome.reasons,
      items: a.outcome.items.map((i) => ({
        result: i.result,
        reasons: i.reasons,
        ...(i.task && { task: i.task }),
      })),
    });
  }
  const first = proofs[0];
  if (s.kind === 'pull') {
    const signature = (p: Proof) => canonicalJson({ ...p, members: [] });
    if (proofs.some((p) => signature(p) !== signature(first))) return blocked('SHARED_HEAD_CONFLICT');
    return { ...first, members };
  }
  const combined = await previewDiff(repo, e, { ...members[0], base, head });
  if (combined.status !== 'complete' || combined.issues.length || combined.changes.length > 128)
    return blocked('INCOMPLETE_GROUP_TREE');
  const groupFailure = (issue: string): Proof => ({
    ...blocked(issue),
    groupPath,
    members,
    changes: combined.changes,
    policy: first.policy,
    witnesses: proofs.flatMap((p) => p.witnesses),
  });
  const tuples = new Map<
    string,
    { change: DependencyChange; decision: string | null; item: Proof['items'][number] }
  >();
  for (const p of proofs) {
    if (!passing(p.result) || p.policy !== first.policy || p.reasons.includes('SCOPED_EXCEPTION'))
      return groupFailure('GROUP_MEMBER_REVIEW');
    for (const [i, c] of p.changes.entries()) {
      const key = canonicalJson([c.importer, c.name]);
      if (tuples.has(key)) return groupFailure('GROUP_CONFLICT');
      tuples.set(key, { change: c, decision: p.decisions[i], item: p.items[i] });
    }
  }
  const joined = combined.changes.map((c) => tuples.get(canonicalJson([c.importer, c.name])));
  if (
    joined.length !== tuples.size ||
    joined.some((v, i) => !v || canonicalJson(v.change) !== canonicalJson(combined.changes[i]))
  )
    return groupFailure('GROUP_TUPLE_MISMATCH');
  return {
    groupPath,
    result: joined.length ? 'allow' : 'verified_noop',
    issue: null,
    members,
    changes: combined.changes,
    decisions: joined.map((v) => v!.decision),
    policy: first.policy,
    witnesses: proofs.flatMap((p) => p.witnesses),
    reasons: [...new Set(proofs.flatMap((p) => p.reasons))],
    items: joined.map((v) => v!.item),
  };
}
const safeIssues = new Set([
  'GROUP_CHANGED',
  'HEAD_CHANGED',
  'BASE_CHANGED',
  'GROUP_MEMBERS_UNVERIFIED',
  'SHARED_HEAD_CONFLICT',
  'SHARED_HEAD_UNVERIFIED',
  'INSTALLATION_UNVERIFIED',
  'INCOMPLETE_TREE',
  'TREE_LIMIT',
]);
async function evaluateSafely(
  tx: PoolClient,
  e: Enrollment,
  repo: PreviewRepo,
  s: Subject,
  base: string,
  head: string,
) {
  try {
    if (await serviceEnded(tx,e)) return blocked('SERVICE_ENDED');
    return await evaluate(tx, e, repo, s, base, head);
  } catch (err) {
    if (err instanceof ServiceError)
      return blocked(safeIssues.has(err.code) ? err.code : 'PROVIDER_UNAVAILABLE');
    if (err instanceof z.ZodError) return blocked('INVALID_PROVIDER_PROOF');
    throw err;
  }
}

export async function workAdmission(
  tenant: string,
  repository: string,
  connect: Connect = admissionRepository,
) {
  staged('GITHUB_APP');
  staged('ADMISSION');
  providerId(tenant);
  providerId(repository);
  let attempted: { generation: number; key: string; version: string } | undefined;
  try {
    return await getDatabase().transaction(async (tx) => {
      await context(tx, tenant);
      const acquired = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,20)) AS ok', [
        canonicalJson([tenant, repository]),
      ]);
      if (!acquired.rows[0].ok) return { state: 'busy' };
      const e = await enrollment(tx, tenant, repository);
      workerScope(e);
      await tx.query('SELECT 1 FROM organizations WHERE tenant_id=$1 FOR SHARE', [tenant]);
      const keys = scopeKeys(e);
      const target = (
        await tx.query(`SELECT * FROM admission_targets WHERE ${targetFilter} AND target=$4 FOR UPDATE`, [
          ...keys,
          e.target,
        ])
      ).rows[0];
      if (!target) return { state: 'idle' };
      if((await tx.query('SELECT 1 FROM protected_slots WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND released_at IS NOT NULL',keys)).rowCount)
        return {state:'released'};
      const job = (
        await tx.query(
          `SELECT *,due_at::text AS version FROM admission_subjects WHERE ${targetFilter} AND active AND (due_at<=now() OR EXISTS (SELECT 1 FROM evidence_releases r WHERE greatest(r.published_at,r.withdrawn_at)>admission_subjects.last_evaluated_at)) ORDER BY due_at,subject_key LIMIT 1 FOR UPDATE`,
          keys,
        )
      ).rows[0];
      const refresh = !target.rule_checked_at || Date.now() - Number(target.rule_checked_at) >= 15 * 60000;
      if (!job && !refresh) return { state: 'idle' };
      if (job) attempted = { generation: e.repositoryEpoch, key: job.subject_key, version: job.version };
      const repo = await connect(e.installation, e.repository);
      if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
      if (refresh) await rememberRule(tx, e, repo);
      if (!job) return { state: 'refreshed' };
      const s = subjectSchema.parse(job.subject);
      const p = s.kind === 'pull' ? await currentPull(repo, e, s.number) : null;
      if (s.kind === 'pull' && !p) {
        await tx.query(
          `UPDATE admission_subjects SET active=false WHERE ${targetFilter} AND subject_key=$4`,
          [...keys, job.subject_key],
        );
        return { state: 'closed' };
      }
      const base = s.kind === 'group' ? s.base : p!.base,
        head = s.kind === 'group' ? s.head : p!.head;
      let check = await admissionCheck(repo, e, head);
      if (!check)
        check = await writeAdmission(repo, e, head, null, null, 'Evaluating the current dependency change.');
      let proof = await evaluateSafely(tx, e, repo, s, base, head);
      if (passing(proof.result)) {
        const final = await evaluateSafely(tx, e, repo, s, base, head);
        if (canonicalJson(final) !== canonicalJson(proof)) proof = blocked('EVALUATION_CHANGED');
      }
      const conclusion = passing(proof.result) ? 'success' : 'failure';
      const summary =
        conclusion === 'failure'
          ? 'Dependency admission failed. Check the private repository workspace.'
          : proof.result === 'verified_noop'
            ? 'Verified no direct dependency change.'
            : 'Dependency change admitted.';
      check = await writeAdmission(repo, e, head, check, conclusion, summary);
      if (s.kind === 'pull') {
        for (const member of proof.members) await observeProposal(tx, e, member, proof.changes, proof.items);
      }
      const digest = hash(canonicalJson([base, head, s, proof, check.id, conclusion]));
      const latest = (
        await tx.query(
          `SELECT digest FROM admission_runs WHERE ${targetFilter} AND head_oid=$4 ORDER BY evaluated_at DESC,id LIMIT 1`,
          [...keys, head],
        )
      ).rows[0];
      if (latest?.digest !== digest)
        await tx.query(
          `INSERT INTO admission_runs(tenant_id,repository,generation,base_oid,head_oid,subject,app,provider_id,external_id,conclusion,digest,proof,evaluated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,clock_timestamp())`,
          [...keys, base, head, s, e.app, check.id, check.external, conclusion, digest, proof],
        );
      const active = await activePolicy(tx, e.tenant, e.repository);
      const approvalExpiry =
        (active.effective.approvals ?? [])
          .filter(
            (a) =>
              a.repository === e.repository && a.target === e.target && Date.parse(a.expires_at) > Date.now(),
          )
          .map((a) => a.expires_at)
          .sort()[0] ?? null;
      const delay =
        proof.issue === 'EVALUATION_CHANGED' || proof.issue === 'HEAD_CHANGED'
          ? 1
          : proof.issue === 'PROVIDER_UNAVAILABLE'
            ? 20
            : 900;
      await tx.query(
        `UPDATE admission_subjects SET last_evaluated_at=clock_timestamp(),due_at=least(
      clock_timestamp()+$5*interval '1 second',
      (SELECT min(recheck_at) FROM decision_bindings WHERE tenant_id=$1 AND repository=$2 AND pr=ANY($6::int[]) AND state<>'superseded' AND recheck_at>now()),
      (SELECT min(expires_at) FROM artifact_observations WHERE tenant_id=$1 AND repository=$2 AND generation=$8 AND expires_at>now()),
      (SELECT min(expires_at) FROM review_cases WHERE tenant_id=$1 AND repository=$2 AND state='approved' AND expires_at>now()),$7::timestamptz
    ) WHERE ${targetFilter} AND subject_key=$4`,
        [...keys, job.subject_key, delay, proof.members.map((p) => p.number), approvalExpiry, e.generation],
      );
      return { state: 'processed', conclusion, result: proof.result, issue: proof.issue };
    });
  } catch (error) {
    if (attempted && (error instanceof ServiceError || error instanceof z.ZodError)) {
      const { generation, key, version } = attempted;
      await getDatabase().transaction(async (tx) => {
        await context(tx, tenant);
        await tx.query(
          `UPDATE admission_subjects SET last_evaluated_at=clock_timestamp(),due_at=clock_timestamp()+interval '20 seconds'
          WHERE ${targetFilter} AND subject_key=$4 AND due_at=$5::timestamptz AND active`,
          [tenant, repository, generation, key, version],
        );
      });
    }
    throw error;
  }
}
