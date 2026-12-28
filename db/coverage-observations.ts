import type { PoolClient } from 'pg';
import type { Enrollment, Pull } from '../lib/preview-github';
import { ruleFresh } from '../lib/repository-rules';
import type { DependencyChange } from '../packages/decision-contracts/src/decision';
import { canonicalJson } from '../packages/decision-contracts/src/shared';

// A landed_changes row (l) can contain several PRs ordered by number.
export const finalMergeTimeSql =
  "(SELECT max((m->>'time')::timestamptz) FROM jsonb_array_elements(l.record->'merges') m)";

const keys = (e: Enrollment) => [e.tenant, e.repository, e.repositoryEpoch ?? e.generation];
type Item = { result: string; reasons: string[]; task?: string | null };
export async function observeProposal(
  tx: PoolClient,
  e: Enrollment,
  p: Pull,
  changes: DependencyChange[],
  items: Item[],
) {
  if (process.env.TOKPOP_COVERAGE !== '1' || !changes.length) return;
  // Earlier signed heads can precede worker recovery. Only an inventoried head that excluded this
  // package can be discarded when establishing the earliest possible proposal for the unit.
  await tx.query(
    `WITH arrivals AS MATERIALIZED (
    SELECT normalized->>'head' AS head,min(received_at) AS at FROM github_inbox
    WHERE tenant_id=$1 AND installation=$5 AND generation=$6 AND event='pull_request'
    AND normalized->>'repository'=$2 AND normalized->>'number'=$4::text
    AND ($7::timestamptz IS NULL OR received_at>=$7) GROUP BY normalized->>'head'
  ) INSERT INTO coverage_proposals(tenant_id,repository,generation,pr,importer,name,first_seen_at,failed_at)
    SELECT $1,$2,$3,$4::integer,v.importer,v.name,coalesce((SELECT min(a.at) FROM arrivals a
      WHERE a.head=$9 OR NOT EXISTS (
        SELECT 1 FROM repository_previews p WHERE p.tenant_id=$1 AND p.repository=$2 AND p.generation=$6 AND p.pr=$4::integer AND p.head_oid=a.head
        AND ($7 IS NULL OR p.created_at>=$7) AND p.outcome->'issues'='[]'::jsonb AND p.outcome->>'result'<>'incomplete'
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p.outcome->'items') item WHERE item->>'importer'=v.importer AND item->'artifact'->>'name'=v.name)
        UNION ALL SELECT 1 FROM admission_runs r WHERE r.tenant_id=$1 AND r.repository=$2 AND r.generation=$3 AND r.head_oid=a.head
        AND r.subject->>'kind'='pull' AND r.subject->>'number'=$4::text AND r.proof->>'issue' IS NULL AND r.proof->>'result'<>'incomplete'
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(r.proof->'changes') change WHERE change->>'importer'=v.importer AND change->>'name'=v.name)
      )),clock_timestamp()),CASE WHEN v.failed THEN clock_timestamp() END
    FROM jsonb_to_recordset($8) AS v(importer text,name text,failed boolean)
    ON CONFLICT(tenant_id,repository,generation,pr,importer,name) DO UPDATE
    SET first_seen_at=least(coverage_proposals.first_seen_at,excluded.first_seen_at),
    failed_at=coalesce(coverage_proposals.failed_at,excluded.failed_at),
    fixed_at=coalesce(coverage_proposals.fixed_at,CASE WHEN coverage_proposals.failed_at IS NOT NULL AND excluded.failed_at IS NULL THEN clock_timestamp() END)`,
    [
      ...keys(e),
      p.number,
      e.installation,
      e.generation,
      e.reboundAt ?? null,
      JSON.stringify(
        changes.flatMap((c, i) =>
          items[i] ? [{ importer: c.importer, name: c.name, failed: items[i].result !== 'allow' }] : [],
        ),
      ),
      p.head,
    ],
  );
}

export async function measureLanding(
  tx: PoolClient,
  e: Enrollment,
  epoch: number,
  prs: { number: number; time: string }[],
  changes: DependencyChange[],
  run: string | null,
) {
  if (process.env.TOKPOP_COVERAGE !== '1') return undefined;
  const k = keys(e);
  const admission = run
    ? (
        await tx.query(
          'SELECT subject,proof FROM admission_runs WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND id=$4',
          [...k, run],
        )
      ).rows[0]
    : null;
  const decisions: (string | null)[] = admission?.proof.decisions ?? [];
  const receipts = (
    await tx.query(
      'SELECT decision,client_source,result,created_at FROM decision_records WHERE tenant_id=$1 AND repository=$2 AND decision=ANY($3::text[])',
      [e.tenant, e.repository, decisions.filter(Boolean)],
    )
  ).rows;
  const observed = (
    await tx.query(
      `SELECT importer,name,min(first_seen_at) AS first,min(extract(epoch from fixed_at-failed_at)*1000) AS fix_ms FROM coverage_proposals WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND pr=ANY($4::int[]) GROUP BY importer,name`,
      [...k, prs.map((p) => p.number)],
    )
  ).rows;
  const merge = prs.map((p) => p.time).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const snapshot = merge
    ? (
        await tx.query(
          'SELECT * FROM coverage_rules WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND observed_at<=$4 ORDER BY observed_at DESC,id DESC LIMIT 1',
          [...k, merge],
        )
      ).rows[0]
    : null;
  const mode = admission?.subject.kind === 'group' ? 'queue' : 'strict';
  const required = !admission
    ? false
    : !snapshot?.checked_at ||
        snapshot.rule?.status === 'unknown' ||
        !ruleFresh(snapshot.checked_at, Date.parse(merge))
      ? null
      : Boolean(
          snapshot.rule?.expected_app &&
          snapshot.rule.pull_request &&
          snapshot.rule[mode] &&
          snapshot.canaries?.[mode],
        );
  const prior = changes.length
    ? (
        await tx.query(
          `SELECT DISTINCT ON (c->>'importer',c->>'name') c,record->'measurements'->(idx::int-1) AS measurement
    FROM landed_changes l CROSS JOIN LATERAL jsonb_array_elements(record->'changes') WITH ORDINALITY AS v(c,idx)
    JOIN jsonb_to_recordset($5) AS wanted(importer text,name text) ON wanted.importer=c->>'importer' AND wanted.name=c->>'name'
    WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND epoch=$4 ORDER BY c->>'importer',c->>'name',observed_at DESC,landed_oid DESC`,
          [...k, epoch, JSON.stringify(changes.map((c) => ({ importer: c.importer, name: c.name })))],
        )
      ).rows
    : [];
  return changes.map((c, i) => {
    const prev = prior.find((p) => p.c.importer === c.importer && p.c.name === c.name);
    const revert = Boolean(
      prev &&
      !prev.measurement?.revert &&
      canonicalJson(prev.c.before) === canonicalJson(c.after) &&
      canonicalJson(prev.c.after) === canonicalJson(c.before),
    );
    const receipt = receipts.find((r) => r.decision === decisions[i]);
    const proposal = observed.find((o) => o.importer === c.importer && o.name === c.name);
    const item: Item | undefined = admission?.proof.items[i];
    let category = 'unmatched';
    if (admission) {
      if (item?.reasons.includes('SCOPED_EXCEPTION')) category = 'exception';
      else if ((decisions[i] || item?.reasons.includes('EXACT_MATCH')) && (!receipt || !proposal))
        category = 'timing_unknown';
      else category = receipt && proposal && receipt.created_at < proposal.first ? 'early' : 'review';
    }
    return {
      category,
      required,
      revert,
      task: receipt?.result.receipt.scope.task ?? item?.task ?? 'unknown',
      source: receipt?.client_source ?? 'unknown',
      reuse: receipt?.result.receipt.action === 'reuse',
      timing: category === 'timing_unknown' ? 'unknown' : 'observed',
      fix_ms: proposal?.fix_ms == null ? null : Number(proposal.fix_ms),
    };
  });
}
