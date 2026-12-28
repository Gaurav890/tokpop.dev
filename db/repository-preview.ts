import { observeProposal } from './coverage-observations';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { getDatabase } from './client';
import { context } from './tenant-authority';
import { activePolicy } from './policy';
import { catalog, constraintsDigest, hash, profiles } from '../lib/decision-catalog';
import { installationFixture } from '../lib/staging-fixture.mjs';
import { previewRepository, providerId } from '../lib/staging-github';
import {
  currentPull,
  previewDiff,
  publishNeutral,
  type Enrollment,
  type PreviewRepo,
  type Pull,
  type Diff,
} from '../lib/preview-github';
import { canonicalJson, decisionReceipt } from '../packages/decision-contracts/src/decision';
import { policyInput, type PolicyInput } from '../packages/decision-contracts/src/policy';
import { admit, type Resolution } from '../packages/resolver/src';
import { reviewScope, reviewable, uniqueHead } from '../lib/scoped-review';
import { reject, ServiceError, staged } from '../lib/staged-api';

export const observedFacts = policyInput.shape.items.element.pick({
  integrity: true,
  mandatory: true,
  license: true,
  security: true,
});
export async function enrollment(
  tx: PoolClient,
  tenant: string,
  repository: string,
): Promise<Enrollment & { repositoryEpoch: number }> {
  await context(tx, tenant);
  const row = (
    await tx.query(
      `SELECT r.repository,r.target,coalesce(r.enrollment_epoch,r.generation) AS epoch,r.rebound_at,i.installation,i.generation,i.app FROM installed_repositories r
    JOIN app_installations i USING(tenant_id,installation,generation) WHERE r.tenant_id=$1 AND r.repository=$2 AND i.state='active' FOR SHARE OF i,r`,
      [tenant, repository],
    )
  ).rows[0];
  if (!row) reject(404, 'INSTALLATION_INACTIVE');
  return {
    tenant,
    repository,
    installation: row.installation,
    generation: row.generation,
    repositoryEpoch: row.epoch,
    reboundAt: row.rebound_at,
    target: row.target,
    app: row.app,
  };
}
export async function activeReleases(tx: PoolClient) {
  return (await catalog(tx, true))
    .flatMap((v) =>
      v.cells
        .filter((c) => c.state === 'current' && Date.parse(c.evidence.expires_at) > Date.now())
        .map((c) => c.evidence.release),
    )
    .sort();
}
export async function artifactWitness(
  tx: PoolClient,
  e: Enrollment,
  artifacts: PolicyInput['items'][number]['artifact'][],
  releases: string[],
  policyDigest: string,
) {
  const digests = artifacts.map((a) => hash(canonicalJson(a)));
  const observed = (
    await tx.query(
      `SELECT artifact_digest,facts,source_reference,expires_at FROM artifact_observations
    WHERE tenant_id=$1 AND repository=$2 AND artifact_digest=ANY($3::text[]) AND expires_at>clock_timestamp() AND generation=$4 AND policy_digest=$5 AND ($6::timestamptz IS NULL OR observed_at>=$6)
    ORDER BY artifact_digest FOR SHARE`,
      [e.tenant, e.repository, digests, e.generation, policyDigest, e.reboundAt ?? null],
    )
  ).rows;
  // Include expirations and the witnesses for every exception in its scope fingerprint.
  const witness = hash(
    canonicalJson([
      releases,
      observed.map((r) => [r.artifact_digest, r.facts, r.source_reference, r.expires_at.toISOString()]),
    ]),
  );
  return { observed, digests, witness };
}
export async function previewInputs(tx: PoolClient, e: Enrollment, p: Pull, diff: Diff) {
  // Publication and policy updates take compatible organization and evidence-cell locks.
  await tx.query('SELECT 1 FROM organizations WHERE tenant_id=$1 FOR SHARE', [e.tenant]);
  const policy = await activePolicy(tx, e.tenant, e.repository),
    releases = await activeReleases(tx);
  const rows = (
    await tx.query(
      `SELECT d.result FROM decision_bindings b JOIN decision_records d USING(tenant_id,repository,decision)
    WHERE b.tenant_id=$1 AND b.repository=$2 AND b.pr=$3 AND b.head_oid=$4 AND b.state<>'superseded' FOR SHARE OF b,d`,
      [e.tenant, e.repository, p.number, p.head],
    )
  ).rows;
  const bindings = rows.map((row) => {
    const v: Resolution = row.result;
    return {
      receipt: decisionReceipt.parse(v.receipt),
      head_oid: p.head,
      current_releases: releases,
      required_releases:
        v.evidence.find((x) => x.artifact_id === v.receipt.selected_id)?.cells.map((x) => x.release) ?? [],
    };
  });
  const artifacts = diff.changes.map((c) => (c.after ?? c.before)!.artifact);
  const { observed, witness, digests } = await artifactWitness(tx, e, artifacts, releases, policy.digest);
  const facts: Parameters<typeof admit>[0]['facts'] = {};
  for (const [i, c] of diff.changes.entries()) {
    const row = observed.find((v) => v.artifact_digest === digests[i]);
    if (row) facts[canonicalJson([c.importer, artifacts[i]])] = observedFacts.parse(row.facts);
  }
  const scope = {
    tenant: e.tenant,
    repository: e.repository,
    installation: e.installation,
    generation: e.generation,
    target: e.target,
    actor: p.actor,
    importer: '.',
    base_oid: p.base,
    task: 'csv.parse@1',
    profile: profiles[0],
    constraints_digest: constraintsDigest,
    policy_digest: policy.digest,
    policy_rev: Math.max(1, policy.effectiveRevision),
  };
  const input: Parameters<typeof admit>[0] = {
    scope,
    policy: policy.effective,
    head_oid: p.head,
    diff,
    facts,
    bindings,
    now: Date.now(),
    authority: policy.effectiveRevision ? 'pass' : 'unknown',
    installation: 'pass',
  };
  return { input, witness };
}
type Connect = (installation: string, repo: string) => Promise<PreviewRepo>;
export async function assessPull(tx: PoolClient, e: Enrollment, repo: PreviewRepo, p: Pull, changes: Diff) {
  const diff: Diff =
    changes.changes.length > 128 ? { status: 'incomplete', issues: ['CHANGE_LIMIT'], changes: [] } : changes;
  const { input, witness } = await previewInputs(tx, e, p, diff);
  let simulation: PolicyInput | undefined;
  const result = admit(input, (s) => {
    simulation = s;
  });
  const items = result.items.map((item, i) => ({
    ...item,
    task:
      input.policy.bindings.find(
        (b) =>
          b.name === diff.changes[i].name && b.importer === diff.changes[i].importer && b.target === e.target,
      )?.task ?? null,
    importer: diff.changes[i].importer,
    artifact: (diff.changes[i].after ?? diff.changes[i].before)!.artifact,
    kind: diff.changes[i].kind,
  }));
  const outcome = {
    result: result.result,
    reasons: [...result.reasons] as string[],
    issues: result.diff_issues,
    items,
  };
  if (
    result.result === 'review' &&
    input.policy.allow_exceptions?.includes('UNMAPPED_TASK') &&
    items.some(reviewable)
  ) {
    const scopes = items.map((i) => reviewScope(e, p, input.scope.policy_digest, witness, i));
    const approvals = await tx.query(
      `SELECT c.scope_digest FROM review_cases c
      JOIN memberships m ON m.tenant_id=c.tenant_id AND m.user_id=c.reviewed_by AND m.account_generation=c.reviewer_generation
      JOIN repository_access a ON a.tenant_id=m.tenant_id AND a.user_id=m.user_id AND a.account_generation=m.account_generation AND a.repository=c.repository
      JOIN memberships requester ON requester.tenant_id=c.tenant_id AND requester.user_id=c.requested_by AND requester.account_generation=c.requester_generation
      JOIN repository_access ra ON ra.tenant_id=requester.tenant_id AND ra.user_id=requester.user_id AND ra.account_generation=requester.account_generation AND ra.repository=c.repository
      WHERE c.tenant_id=$1 AND c.repository=$2 AND c.scope_digest=ANY($3::text[]) AND c.state='approved' AND c.expires_at>clock_timestamp()
        AND m.role IN ('owner','reviewer') AND a.access_level='write' AND ra.access_level='write' AND a.expires_at>clock_timestamp() AND ra.expires_at>clock_timestamp()
        AND a.installation_generation=$4 AND ra.installation_generation=$4 FOR SHARE OF c,m,a,requester,ra`,
      [e.tenant, e.repository, scopes, e.generation],
    );
    if (approvals.rowCount && (await uniqueHead(repo, e, p))) {
      const covered = new Set(approvals.rows.map((v) => v.scope_digest));
      for (const [i, item] of items.entries())
        if (reviewable(item) && covered.has(scopes[i])) {
          item.result = 'allow';
          item.reasons = ['SCOPED_EXCEPTION'];
        }
      if (items.every((i) => i.result === 'allow') && !result.reasons.includes('REMOVAL_REVIEW'))
        outcome.result = 'allow';
      outcome.reasons = [
        ...new Set([
          ...items.flatMap((i) => i.reasons),
          ...result.reasons.filter((r) => r === 'REMOVAL_REVIEW'),
        ]),
      ];
    }
  }
  const decisions = items.map((item, i) => {
    if (!item.reasons.includes('EXACT_MATCH')) return null;
    const selection = simulation?.items[i].selection;
    if (!selection) return null;
    const matches = input.bindings.filter(
      (b) =>
        b.head_oid === p.head &&
        canonicalJson(b.receipt.scope) === canonicalJson(selection.scope) &&
        b.receipt.candidates.some(
          (c) =>
            c.artifact_id === b.receipt.selected_id &&
            canonicalJson(c.artifact) === canonicalJson(item.artifact),
        ),
    );
    return matches.length === 1 ? matches[0].receipt.decision_id : null;
  });
  return { diff, input, witness, simulation, outcome, decisions };
}
export async function evaluatePreview(
  tx: PoolClient,
  e: Enrollment,
  repo: PreviewRepo,
  p: Pull,
  changes: Diff,
) {
  const { diff, input, witness, simulation, outcome } = await assessPull(tx, e, repo, p, changes);
  let check: string | null = null;
  try {
    // An inaccessible fork SHA may be retained privately but cannot receive a check.
    if (gitVisible(await repo.read('/git/commits/' + p.head), p.head))
      check = await publishNeutral(repo, e, p, outcome.result);
  } catch (error) {
    if (!(error instanceof ServiceError && error.status === 403 && diff.status === 'incomplete')) throw error;
  }
  const observed = await currentPull(repo, e, p.number);
  if (canonicalJson(observed) !== canonicalJson(p)) reject(409, 'HEAD_CHANGED');
  await observeProposal(tx, e, p, diff.changes, outcome.items);
  const opts = [e.tenant, e.repository, p.number];
  await tx.query(
    `UPDATE policy_evaluations SET state='superseded' WHERE tenant_id=$1 AND state='open' AND id IN
    (SELECT id FROM repository_previews WHERE tenant_id=$1 AND repository=$2 AND pr=$3)`,
    opts,
  );
  const id = randomUUID();
  await tx.query(
    "INSERT INTO policy_evaluations(tenant_id,id,repository,state,simulation_input) VALUES($1,$2,$3,'open',$4)",
    [e.tenant, id, e.repository, simulation],
  );
  await tx.query(
    `INSERT INTO repository_previews(tenant_id,id,repository,generation,pr,base_oid,head_oid,actor,policy_digest,evidence_digest,outcome,provider_check)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      e.tenant,
      id,
      e.repository,
      e.generation,
      p.number,
      p.base,
      p.head,
      p.actor,
      input.scope.policy_digest,
      witness,
      outcome,
      check,
    ],
  );
  return { id, check, prediction: outcome.result };
}
function gitVisible(commit: { sha: string }, head: string) {
  if (commit.sha !== head) reject(409, 'HEAD_CHANGED');
  return true;
}
// A bounded invocation processes one durable job. A rollback leaves it available for the next invocation.
export async function workPreview(tenant: string, repository: string, connect: Connect = previewRepository) {
  staged('GITHUB_APP');
  staged('PREVIEW');
  providerId(tenant);
  providerId(repository);
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    const lock = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,16)) AS acquired', [
      canonicalJson([tenant, repository]),
    ]);
    if (!lock.rows[0].acquired) return { state: 'busy' };
    const e = await enrollment(tx, tenant, repository),
      fixture = installationFixture();
    if (
      e.app !== process.env.TOKPOP_APP_ID ||
      (fixture && (tenant !== fixture.organization || repository !== fixture.repository))
    )
      reject(403, 'INVALID_SCOPE');
    const job = (
      await tx.query(
        `SELECT o.delivery,o.generation,i.normalized,i.event FROM github_outbox o JOIN github_inbox i USING(tenant_id,delivery)
      WHERE o.tenant_id=$1 AND o.lane='preview' AND i.normalized->>'repository'=$2 AND o.available_at<=now()
      ORDER BY o.available_at,o.delivery LIMIT 1 FOR UPDATE OF o`,
        [tenant, repository],
      )
    ).rows[0];
    const binding =
      !job &&
      (
        await tx.query(
          `SELECT id,pr FROM decision_bindings WHERE tenant_id=$1 AND repository=$2 AND (state='queued' OR (state='checked' AND recheck_at<=now()))
      ORDER BY created_at LIMIT 1 FOR UPDATE`,
          [tenant, repository],
        )
      ).rows[0];
    const stale =
      !job &&
      !binding &&
      (
        await tx.query(
          `SELECT p.pr FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id)
      WHERE p.tenant_id=$1 AND p.repository=$2 AND v.state='open' AND (v.stale_at IS NOT NULL OR p.created_at<now()-interval '15 minutes')
      ORDER BY p.created_at LIMIT 1`,
          [tenant, repository],
        )
      ).rows[0];
    const recovered =
      !job &&
      !binding &&
      !stale &&
      process.env.TOKPOP_RECONCILE === '1' &&
      (
        await tx.query(
          'SELECT pr FROM branch_open_heads WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND preview_pending ORDER BY pr LIMIT 1 FOR UPDATE',
          [tenant, repository, e.repositoryEpoch],
        )
      ).rows[0];
    if (!job && !binding && !stale && !recovered) return { state: 'idle' };
    const ids: number[] = [];
    if (!job || job.generation === e.generation) {
      const repo = await connect(e.installation, e.repository);
      if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
      if (job && job.event !== 'pull_request') {
        const matches = await repo.read('/commits/' + job.normalized.head + '/pulls?per_page=100');
        if (!Array.isArray(matches) || matches.length >= 100) reject(503, 'INCOMPLETE_PULLS');
        ids.push(
          ...matches
            .filter(
              (v) =>
                v.state === 'open' &&
                String(v.base?.repo?.id) === repository &&
                v.base?.ref === e.target &&
                v.head?.sha === job.normalized.head,
            )
            .map((v) => Number(providerId(v.number))),
        );
      } else ids.push(Number(providerId(job?.normalized.number ?? binding?.pr ?? stale?.pr ?? recovered.pr)));
      for (const number of new Set(ids)) {
        const p = await currentPull(repo, e, number);
        if (p) {
          await evaluatePreview(tx, e, repo, p, await previewDiff(repo, e, p));
          if (process.env.TOKPOP_RECONCILE === '1')
            await tx.query(
              'UPDATE branch_open_heads SET preview_pending=false WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND pr=$4 AND head_oid=$5 AND base_oid=$6',
              [tenant, repository, e.repositoryEpoch, p.number, p.head, p.base],
            );
        } else
          await tx.query(
            `UPDATE policy_evaluations SET state='closed' WHERE tenant_id=$1 AND state='open' AND id IN
          (SELECT id FROM repository_previews WHERE tenant_id=$1 AND repository=$2 AND pr=$3)`,
            [tenant, repository, number],
          );
        await tx.query(
          `UPDATE policy_rechecks SET completed_at=now() WHERE tenant_id=$1 AND completed_at IS NULL AND evaluation IN
          (SELECT p.id FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id) WHERE p.tenant_id=$1 AND p.repository=$2 AND p.pr=$3 AND v.state<>'open')`,
          [tenant, repository, number],
        );
      }
    }
    if (job)
      await tx.query('DELETE FROM github_outbox WHERE tenant_id=$1 AND delivery=$2', [tenant, job.delivery]);
    if (binding)
      await tx.query(
        "UPDATE decision_bindings SET state=CASE WHEN recheck_at<=now() THEN 'expired' ELSE 'checked' END WHERE tenant_id=$1 AND id=$2",
        [tenant, binding.id],
      );
    return { state: 'processed', pulls: ids.length };
  });
}
