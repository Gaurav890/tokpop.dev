import type { PoolClient } from 'pg';
import { z } from 'zod';
import { finalMergeTimeSql } from './coverage-observations';
import { getDatabase } from './client';
import { context } from './tenant-authority';
import { enrollment } from './repository-preview';
import { workerScope } from './admission';
import { sharedRun } from './run-assertions';
import { assertionRepository, providerId } from '../lib/staging-github';
import {
  proofTree,
  sameInputs,
  trustedChecks,
  workflowProofVersion,
  issuerKey,
  type Check,
  type RunContract,
  type ProofRepo,
} from '../lib/assertion-proof';
import { pinnedTree } from '../lib/decision-proof';
import { dependencyInventory } from '../packages/dependency-diff/src';
import { hash } from '../lib/decision-catalog';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { deliveryOutcome } from '../packages/decision-contracts/src/meter/delivery';
import { currentPull } from '../lib/preview-github';
import { reject, staged, ServiceError } from '../lib/staged-api';
import type { Enrollment } from '../lib/preview-github';

const day = 86400000;
const missing = [
  'NON_FAST_FORWARD',
  'HISTORY_UNAVAILABLE',
  'TARGET_UNAVAILABLE',
  'INCOMPLETE_BASELINE',
  'INCOMPLETE_TREE',
  'AMBIGUOUS_LINEAGE',
];
type Merge = { number: number; head: string; merge: string; time: string };
type Landing = { epoch: number; landed_oid: string; observed_at: Date; record: { merges: Merge[] } };
type Delivery = {
  oid: string;
  epoch: number;
  landed_at: string;
  observed_at: string;
  check: string;
  tested: string;
  tree: string;
  workflow: string | null;
  workflow_attempt?: number | null;
};
type Run = {
  run_id: string;
  anchor_at: Date;
  outcome: string;
  delivery: Delivery | null;
  durability: string;
  snapshot: RunContract;
  proof_version: number;
  repository_epoch: number;
  state: string;
};
type Scope = { tenant: string; repository: string; generation: number };
async function history(tx: PoolClient, k: Scope, start: Date, end: Date) {
  const keys = [k.tenant, k.repository, k.generation];
  const c = (
    await tx.query(
      'SELECT * FROM branch_cursors WHERE tenant_id=$1 AND repository=$2 AND generation=$3',
      keys,
    )
  ).rows[0];
  const alerts = await tx.query(
    `SELECT 1 FROM branch_alerts WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND reason=ANY($4) AND created_at BETWEEN $5 AND $6 LIMIT 1`,
    [...keys, missing, start, end],
  );
  return {
    known: !!c && !alerts.rowCount && !c.inventory.issues?.length,
    current: !!c && c.phase === 'idle' && Date.now() - Number(c.due_at) <= 120000,
    epoch: c?.epoch,
  };
}
async function durability(tx: PoolClient, k: Scope, r: Run, delivery: Delivery) {
  if (r.durability === 'reversed') return 'reversed';
  const end = new Date(Date.parse(delivery.landed_at) + 30 * day);
  const h = await history(tx, k, new Date(delivery.observed_at), new Date());
  const rows = await tx.query(
    `SELECT ${finalMergeTimeSql} AS merged,l.observed_at,c->'after'->'artifact' AS artifact
    FROM landed_changes l,jsonb_array_elements(l.record->'changes') AS c WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND epoch=$4
    AND l.observed_at>$5 AND c->>'importer'=$6 AND c->'before'->'artifact' IS NOT NULL AND c->'before'->'artifact'=$7::jsonb
    AND (c->'after'->'artifact') IS DISTINCT FROM (c->'before'->'artifact') ORDER BY observed_at`,
    [
      k.tenant,
      k.repository,
      k.generation,
      delivery.epoch,
      delivery.observed_at,
      r.snapshot.importer,
      (
        await tx.query(
          'SELECT identity FROM run_segments WHERE tenant_id=$1 AND run_id=$2 AND segment=1 AND attempt=1',
          [k.tenant, r.run_id],
        )
      ).rows[0]?.identity,
    ],
  );
  if (rows.rows.some((x) => new Date(x.merged ?? x.observed_at) <= end)) return 'reversed';
  if (r.durability === 'retained_30d') return 'retained_30d';
  if (!h.known || h.epoch !== delivery.epoch || !h.current || rows.rows.some((x) => !x.merged))
    return 'unknown';
  return Date.now() >= Number(end) ? 'retained_30d' : 'observing';
}
async function rememberCheck(tx: PoolClient, tenant: string, run: string, c: Check) {
  const result = await tx.query(
    `INSERT INTO assertion_checks(tenant_id,run_id,provider_id,tested_oid,concluded_at,conclusion,suite,workflow_run,workflow_attempt) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT(tenant_id,run_id,provider_id) DO UPDATE SET workflow_attempt=excluded.workflow_attempt WHERE
    (assertion_checks.workflow_attempt IS NULL OR assertion_checks.workflow_attempt=excluded.workflow_attempt) AND
    (assertion_checks.tested_oid,assertion_checks.concluded_at,assertion_checks.conclusion,assertion_checks.suite,assertion_checks.workflow_run) IS NOT DISTINCT FROM
    (excluded.tested_oid,excluded.concluded_at,excluded.conclusion,excluded.suite,excluded.workflow_run)`,
    [tenant, run, c.id, c.head, c.at, c.conclusion, c.suite, c.workflow, c.attempt],
  );
  if (!result.rowCount) reject(409, 'CHECK_CHANGED');
}
async function evaluate(tx: PoolClient, r: Run, e: Enrollment, repo: ProofRepo) {
  const cfg = r.snapshot,
    k = { tenant: e.tenant, repository: e.repository, generation: r.repository_epoch },
    keys = [k.tenant, k.repository, k.generation];
  async function save(outcome: string, reason: string, delivery: Delivery | null = null) {
    const lasting = delivery ? await durability(tx, k, r, delivery) : 'unknown';
    await tx.query(
      `UPDATE run_assertions SET outcome=$3,reason=$4,delivery=$5,durability=$6,checked_at=clock_timestamp(),
      due_at=clock_timestamp()+CASE WHEN $6 IN ('retained_30d','reversed') THEN interval '30 days' ELSE interval '15 minutes' END WHERE tenant_id=$1 AND run_id=$2`,
      [e.tenant, r.run_id, outcome, reason, delivery, lasting],
    );
    return { state: 'processed', outcome, reason, durability: lasting };
  }
  if (r.outcome === 'verified' && r.delivery) return save('verified', 'TRUSTED_DELIVERY', r.delivery);
  const segments = (
    await tx.query(
      'SELECT segment,attempt,identity FROM run_segments WHERE tenant_id=$1 AND run_id=$2 ORDER BY segment,attempt',
      [e.tenant, r.run_id],
    )
  ).rows;
  if (!segments.length || hash(canonicalJson(segments[0].identity)) !== cfg.identity)
    return save('unknown', 'ORIGINAL_ARTIFACT_UNAVAILABLE');
  if (segments.some((s) => hash(canonicalJson(s.identity)) !== cfg.identity))
    return save('switched', 'ORIGINAL_CHOICE_SWITCHED');
  if (r.state === 'abandoned') return save('abandoned', 'RUN_ABANDONED');
  const bindings = (
    await tx.query(
      `SELECT DISTINCT pr,head_oid,created_at FROM decision_bindings WHERE tenant_id=$1 AND repository=$2 AND decision=$3 AND importer=$4 AND task=$5
    AND ($6::timestamptz IS NULL OR created_at>=$6) ORDER BY created_at DESC LIMIT 101`,
      [e.tenant, e.repository, cfg.decision, cfg.importer, cfg.definition.task, e.reboundAt ?? null],
    )
  ).rows;
  if (bindings.length > 100) return save('unknown', 'AMBIGUOUS_LINEAGE');
  const all = (
    await tx.query<Landing>(
      `SELECT DISTINCT l.epoch,l.landed_oid,l.record,l.observed_at FROM landed_changes l
   CROSS JOIN LATERAL jsonb_array_elements(l.record->'merges') AS m
   WHERE l.tenant_id=$1 AND l.repository=$2 AND l.generation=$3 AND l.observed_at >= $4 AND
    (l.record->'decisions' ? $5 OR EXISTS(SELECT 1 FROM decision_bindings b WHERE b.tenant_id=l.tenant_id AND b.repository=l.repository
    AND b.decision=$5 AND b.importer=$6 AND b.task=$7 AND b.pr::text=m->>'number' AND b.head_oid=m->>'head' AND b.created_at<=(m->>'time')::timestamptz AND ($8::timestamptz IS NULL OR b.created_at>=$8)))
    LIMIT 2`,
      [...keys, r.anchor_at, cfg.decision, cfg.importer, cfg.definition.task, e.reboundAt ?? null],
    )
  ).rows;
  const landed = all[0];
  if (all.length > 1) return save('unknown', 'AMBIGUOUS_LINEAGE');
  const start = Number(r.anchor_at),
    expired = Date.now() > start + 14 * day;
  const h = await history(tx, k, r.anchor_at, landed?.observed_at ?? new Date());
  if (!h.known || (landed && landed.epoch !== h.epoch)) return save('unknown', 'INCOMPLETE_HISTORY');
  const heads = new Set<string>();
  let final: string | undefined,
    merged: string | null = null;
  if (landed) {
    const record = landed.record as Landing['record'] & { reason?: string };
    if (!record.merges?.length || missing.includes(record.reason ?? ''))
      return save('unknown', 'AMBIGUOUS_LINEAGE');
    final = landed.landed_oid;
    const mergeTimes = record.merges.map((p) => p.time).sort((a, b) => Date.parse(a) - Date.parse(b));
    merged = mergeTimes.at(-1)!;
    const protectedAt = (
      await tx.query(
        'SELECT rule,checked_at FROM coverage_rules WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND observed_at<=$4 ORDER BY observed_at DESC,id DESC LIMIT 1',
        [...keys, mergeTimes[0]],
      )
    ).rows[0];
    if (
      !protectedAt?.rule?.pull_request ||
      !protectedAt.checked_at ||
      Date.parse(merged) - Number(protectedAt.checked_at) > 1800000
    )
      return save('unknown', 'TARGET_PROTECTION_UNVERIFIED');
    heads.add(final);
    for (const p of record.merges)
      if (bindings.some((b) => b.pr === p.number && b.head_oid === p.head)) heads.add(p.head);
  } else {
    const numbers = [...new Set(bindings.map((b) => Number(b.pr)))];
    if (numbers.length !== 1)
      return save('unknown', numbers.length ? 'AMBIGUOUS_LINEAGE' : 'NO_BOUND_PROPOSAL');
    const p = await currentPull(repo, e, numbers[0]);
    if (!p) {
      const closed = await repo.read('/pulls/' + numbers[0]);
      if (
        closed.number !== numbers[0] ||
        closed.base?.ref !== e.target ||
        String(closed.base?.repo?.id) !== e.repository ||
        closed.state !== 'closed' ||
        closed.merged !== false
      )
        return save('unknown', 'DELIVERY_UNRECONCILED');
      return save(
        expired ? (h.current ? 'no_delivery' : 'unknown') : 'pending',
        h.current ? 'CLOSED_WITHOUT_MERGE' : 'INCOMPLETE_HISTORY',
      );
    }
    if (!bindings.some((b) => b.pr === p.number && b.head_oid === p.head))
      return save('unknown', 'HEAD_CHANGED');
    final = p.head;
    heads.add(final);
  }
  const tree = await proofTree(repo, final);
  if (!sameInputs(tree.entries, cfg)) return save('unknown', 'ASSERTION_INPUT_CHANGED');
  const inv = dependencyInventory((await pinnedTree(repo, final, [], e.repository)).tree);
  if (inv.issues.length) return save('unknown', 'ARTIFACT_UNVERIFIED');
  if (!inv.items.some((i) => i.importer === cfg.importer && hash(canonicalJson(i.artifact)) === cfg.identity))
    return save(landed ? 'switched' : 'unknown', 'ORIGINAL_ARTIFACT_ABSENT');
  const proofs: Check[] = [];
  let unsettled = false;
  for (const head of heads) {
    if (head !== final && (await proofTree(repo, head)).oid !== tree.oid) continue;
    const results = await trustedChecks(
      repo,
      e.repository,
      head,
      cfg,
      issuerKey(r.run_id, e.tenant, e.repository, cfg),
    );
    for (const c of results.checks) {
      if (Date.parse(c.at) < start) continue;
      await rememberCheck(tx, e.tenant, r.run_id, c);
      if (Date.parse(c.at) <= start + 14 * day) proofs.push(c);
    }
    unsettled ||= results.incomplete;
    // A final-tree rerun always supersedes a result on a remapped PR commit.
    if (head === final && (proofs.length || unsettled)) break;
  }
  // Provider times can tie to the second. Within one workflow run the attempt number is authoritative.
  const latest = new Map<string, number>();
  for (const c of proofs) {
    if (c.workflow && c.attempt) latest.set(c.workflow, Math.max(c.attempt, latest.get(c.workflow) ?? 0));
  }
  const sorted = proofs
    .filter((c) => !c.workflow || c.attempt === latest.get(c.workflow))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || Number(b.id) - Number(a.id));
  const check = sorted[0];
  if (!landed && expired)
    return h.current ? save('no_delivery', 'UNMERGED_AT_DEADLINE') : save('unknown', 'INCOMPLETE_HISTORY');
  if (unsettled || !check || sorted.some((c) => c.at === check.at && c.conclusion !== check.conclusion))
    return save('unknown', unsettled ? 'CHECK_UNRESOLVED' : 'ASSERTION_UNVERIFIED');
  const outcome = deliveryOutcome(
    start,
    Date.parse(check.at),
    check.conclusion,
    merged ? Date.parse(merged) : null,
  );
  if (outcome === 'verified' && landed && merged)
    return save('verified', 'TRUSTED_DELIVERY', {
      oid: landed.landed_oid,
      epoch: landed.epoch,
      landed_at: merged,
      observed_at: landed.observed_at.toISOString(),
      check: check.id,
      tested: check.head,
      tree: tree.oid,
      workflow: check.workflow,
      workflow_attempt: check.attempt,
    });
  return save(
    outcome,
    outcome === 'assertion_failed'
      ? 'ASSERTION_FAILED_CAUSE_UNKNOWN'
      : outcome === 'awaiting_merge'
        ? 'PULL_OPEN'
        : outcome === 'late'
          ? 'LANDED_AFTER_DEADLINE'
          : 'ASSERTION_UNVERIFIED',
  );
}
export async function workRunProof(
  tenant: string,
  repository: string,
  run?: string,
  connect = assertionRepository,
) {
  staged('GITHUB_APP');
  staged('RUN_PROOF');
  providerId(tenant);
  providerId(repository);
  if (run && !z.uuid().safeParse(run).success) reject(422, 'INVALID_RUN');
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    if (
      !(
        await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,27)) AS ok', [
          canonicalJson([tenant, repository]),
        ])
      ).rows[0].ok
    )
      return { state: 'busy' };
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const scope = sharedRun.replace('r.run_id=$3', '($3::uuid IS NULL OR r.run_id=$3)');
    const r = (
      await tx.query<Run>(
        'SELECT s.*,r.state' +
          scope +
          ` AND s.run_id IS NOT NULL AND ($3::uuid IS NOT NULL OR s.due_at<=clock_timestamp()
            OR (s.proof_version<$4 AND s.snapshot->'definition'->>'kind'='workflow')) ORDER BY s.due_at,s.run_id LIMIT 1 FOR SHARE OF r,g,d,ir,i,a,owner`,
        [tenant, repository, run ?? null, workflowProofVersion],
      )
    ).rows[0];
    if (!r) return { state: 'idle' };
    if (r.snapshot.definition.kind === 'workflow' && r.proof_version < workflowProofVersion) {
      await tx.query(
        `UPDATE run_assertions SET proof_version=$3,outcome='unknown',reason='WORKFLOW_RECHECK_REQUIRED',
          delivery=null,durability='unknown' WHERE tenant_id=$1 AND run_id=$2`,
        [tenant, r.run_id, workflowProofVersion],
      );
      r.outcome = 'unknown';
      r.delivery = null;
      r.durability = 'unknown';
    }
    try {
      const repo = await connect(e.installation, repository, r.snapshot.definition.kind === 'workflow');
      if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
      return await evaluate(tx, r, e, repo);
    } catch (err) {
      if (!(err instanceof ServiceError || err instanceof z.ZodError)) throw err;
      const reason = err instanceof ServiceError ? err.code : 'INVALID_PROVIDER_METADATA';
      await tx.query(
        `UPDATE run_assertions SET outcome=CASE WHEN delivery IS NULL THEN 'unknown' ELSE outcome END,reason=CASE WHEN delivery IS NULL THEN $3 ELSE reason END,durability=CASE WHEN durability IN ('reversed','retained_30d') THEN durability ELSE 'unknown' END,checked_at=now(),due_at=now()+interval '5 minutes' WHERE tenant_id=$1 AND run_id=$2`,
        [tenant, r.run_id, reason],
      );
      return { state: 'deferred', reason };
    }
  });
}
