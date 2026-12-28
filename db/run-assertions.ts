import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { member } from './repository-setup';
import { enrollment } from './repository-preview';
import { workerScope } from './admission';
import { audit } from './tenant-authority';
import type { GitHubSession } from '../lib/auth';
import { assertionRepository } from '../lib/staging-github';
import {
  readRegistration,
  issuerKey,
  proofTree,
  sameInputs,
  workflowProofVersion,
  type RunContract,
} from '../lib/assertion-proof';
import { reject, staged, ServiceError } from '../lib/staged-api';
import { gitOid, task, canonicalJson } from '../packages/decision-contracts/src/shared';
import type { DecisionReceipt } from '../packages/decision-contracts/src/decision';
import { hash } from '../lib/decision-catalog';
import { effectiveRule } from '../lib/repository-rules';
const command = z.strictObject({ task });
export async function registerAssertion(
  user: GitHubSession,
  tenant: string,
  repository: string,
  raw: unknown,
  connect = assertionRepository,
) {
  staged('GITHUB_APP');
  staged('RUN_PROOF');
  const parsed = command.safeParse(raw);
  if (!parsed.success) reject(422, 'INVALID_ASSERTION');
  return getDatabase().transaction(async (tx) => {
    if ((await member(tx, user, tenant, repository, true)).role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const repo = await connect(e.installation, repository);
    if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
    const branch = '/branches/' + encodeURIComponent(e.target);
    const base = gitOid.parse((await repo.read(branch)).commit?.sha);
    const rule = await effectiveRule(repo, e.target, e.app);
    if (!rule.pull_request) reject(422, 'PROTECTED_TARGET_REQUIRED');
    const config = await readRegistration(repo, base, parsed.data.task);
    if (config.definition.kind === 'workflow' && process.env.TOKPOP_ASSERTION_ACTIONS !== '1')
      reject(403, 'ACTIONS_READ_UNAVAILABLE');
    if ((await repo.read(branch)).commit?.sha !== base) reject(409, 'BASE_CHANGED');
    const k = [tenant, repository, e.repositoryEpoch];
    await tx.query(
      `INSERT INTO assertion_registrations(tenant_id,repository,generation,target,task,base_oid,config,actor) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT ON CONSTRAINT assertion_registration_pk DO UPDATE SET base_oid=excluded.base_oid,config=excluded.config,actor=excluded.actor,registered_at=clock_timestamp()`,
      [...k, e.target, parsed.data.task, base, config, user.userId],
    );
    // Record the protected-target observation without overwriting admission's independent rule or canary.
    await tx.query(
      `INSERT INTO coverage_rules(tenant_id,repository,generation,observed_at,checked_at,rule,canaries) SELECT $1,$2,$3,clock_timestamp(),clock_timestamp(),$4,
      (SELECT canary_proof FROM admission_targets WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND rule_report=$4::jsonb)`,
      [...k, rule],
    );
    await audit(tx, user, tenant, 'assertion.registered', repository);
    return { task: parsed.data.task, base, digest: config.digest, definition: config.definition };
  });
}
export async function snapshotAssertion(
  tx: PoolClient,
  run: string,
  choice: DecisionReceipt,
  local: boolean,
  epoch: number,
  connect = assertionRepository,
) {
  if (process.env.TOKPOP_RUN_PROOF !== '1') return;
  const s = choice.scope,
    candidate = choice.candidates.find((c) => c.artifact_id === choice.selected_id);
  if (!candidate) return;
  const row = (
    await tx.query(
      `SELECT config,base_oid FROM assertion_registrations WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND target=$4
   AND task=$5 AND (NOT $6::boolean OR registered_at <= $7::timestamptz) FOR SHARE`,
      [s.tenant, s.repository, epoch, s.target, s.task, local, choice.issued_at],
    )
  ).rows[0];
  if (!row) return;
  // Run sharing remains available if the installation can no longer verify the approved assertion.
  let tip: string;
  try {
    const repo = await connect(s.installation, s.repository);
    if (repo.owner !== s.tenant) return;
    const branch = '/branches/' + encodeURIComponent(s.target);
    tip = gitOid.parse((await repo.read(branch)).commit?.sha);
    if (!(await effectiveRule(repo, s.target, process.env.TOKPOP_APP_ID ?? '')).pull_request) return;
    for (const [before, after] of [
      [row.base_oid, s.base_oid],
      [s.base_oid, tip],
    ]) {
      if (before === after) continue;
      const cmp = await repo.read('/compare/' + before + '...' + after + '?per_page=1');
      if (cmp.status !== 'ahead' || cmp.merge_base_commit?.sha !== before) return;
    }
    for (const head of new Set([tip, s.base_oid]))
      if (!sameInputs((await proofTree(repo, head)).entries, row.config)) return;
    if ((await repo.read(branch)).commit?.sha !== tip) return;
  } catch (err) {
    if (err instanceof ServiceError || err instanceof z.ZodError) return;
    throw err;
  }
  const evidence = (
    await tx.query(
      'SELECT result FROM decision_records WHERE tenant_id=$1 AND repository=$2 AND decision=$3',
      [s.tenant, s.repository, choice.decision_id],
    )
  ).rows[0]?.result.evidence;
  const releases: string[] = [
    ...new Set<string>([
      ...(candidate.evidence ? [candidate.evidence.release] : []),
      ...(Array.isArray(evidence)
        ? evidence
            .filter((x) => x.artifact_id === candidate.artifact_id)
            .flatMap((x) => x.cells.map((cell: { release: string }) => cell.release))
        : []),
    ]),
  ];
  const snapshot: RunContract = {
    ...row.config,
    releases,
    protected_tip: tip,
    registered_base: row.base_oid,
    base: s.base_oid,
    decision: choice.decision_id,
    importer: s.importer,
    identity: hash(canonicalJson(candidate.artifact)),
    installation: s.installation,
    generation: s.generation,
  };
  await tx.query(
    `INSERT INTO run_assertions(tenant_id,run_id,repository,repository_epoch,target,snapshot,anchor_at,proof_version)
    SELECT tenant_id,run_id,repository,$3,$4,$5,CASE WHEN $6 THEN $7::timestamptz ELSE started_at END,$8 FROM effort_runs WHERE tenant_id=$1 AND run_id=$2`,
    [s.tenant, run, epoch, s.target, snapshot, local, choice.issued_at, workflowProofVersion],
  );
}
export const eligibleRun = ` FROM effort_runs r JOIN meter_grants g USING(tenant_id,run_id)
 JOIN meter_devices d ON d.tenant_id=r.tenant_id AND d.device_id=r.device_id
 JOIN memberships owner ON owner.tenant_id=r.tenant_id AND owner.user_id=r.owner AND owner.account_generation=r.account_generation
 JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.user_id=r.owner AND a.account_generation=r.account_generation
 JOIN installed_repositories ir ON ir.tenant_id=r.tenant_id AND ir.repository=r.repository
 JOIN app_installations i ON i.tenant_id=ir.tenant_id AND i.installation=ir.installation AND i.generation=ir.generation
 LEFT JOIN run_assertions s ON s.tenant_id=r.tenant_id AND s.run_id=r.run_id
 WHERE r.tenant_id=$1 AND r.deleted_at IS NULL AND r.expires_at>clock_timestamp() AND g.revoked_at IS NULL AND d.revoked_at IS NULL
 AND owner.role IN ('owner','member','editor','reviewer') AND a.access_level='write' AND a.expires_at>clock_timestamp() AND a.installation_generation=i.generation
 AND i.state='active' AND r.installation=i.installation AND r.installation_generation=i.generation
 AND (s.run_id IS NULL OR (s.repository_epoch=coalesce(ir.enrollment_epoch,ir.generation) AND s.target=ir.target))`;
export const sharedRun=eligibleRun+' AND r.repository=$2 AND r.run_id=$3';
export async function readRunProof(user: GitHubSession, tenant: string, repository: string, run: string) {
  staged('GITHUB_APP');
  staged('RUN_PROOF');
  if (!z.uuid().safeParse(run).success) reject(404, 'INACCESSIBLE');
  return getDatabase().transaction(async (tx) => {
    await member(tx, user, tenant, repository);
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const row = (await tx.query('SELECT s.*' + sharedRun, [tenant, repository, run])).rows[0];
    if (!row) reject(404, 'INACCESSIBLE');
    if (!row.snapshot)
      return { outcome: 'unknown', reason: 'NO_BASELINE_VERIFIER', checks: [], withdrawals: [] };
    const checks = (
      await tx.query(
        `SELECT provider_id,tested_oid,concluded_at,suite,workflow_run,workflow_attempt,
          CASE WHEN workflow_run IS NOT NULL AND workflow_attempt IS NULL THEN 'unknown' ELSE conclusion END AS conclusion
          FROM assertion_checks WHERE tenant_id=$1 AND run_id=$2 ORDER BY concluded_at,workflow_attempt,provider_id`,
        [tenant, run],
      )
    ).rows;
    const withdrawals = (
      await tx.query(
        'SELECT digest,withdrawn_at,withdrawal_reason FROM evidence_releases WHERE digest=ANY($1::text[]) AND withdrawn_at IS NOT NULL ORDER BY withdrawn_at,digest',
        [row.snapshot.releases ?? []],
      )
    ).rows;
    const recheck = row.snapshot.definition.kind === 'workflow' && row.proof_version < workflowProofVersion;
    return {
      outcome: recheck ? 'unknown' : row.outcome,
      reason: recheck ? 'WORKFLOW_RECHECK_REQUIRED' : row.reason,
      withdrawals,
      durability: recheck ? 'unknown' : row.durability,
      delivery: recheck ? null : row.delivery,
      checked: row.checked_at,
      checks,
      task: row.snapshot.definition.task,
      assertion: row.snapshot.digest,
      issuer: row.snapshot.definition.app,
      expectedTest: row.snapshot.definition.test,
      externalId: issuerKey(run, tenant, repository, row.snapshot),
    };
  });
}
