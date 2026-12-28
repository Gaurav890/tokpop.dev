import { z } from 'zod';
import { finalMergeTimeSql } from './coverage-observations';
import { getDatabase } from './client';
import { context, audit } from './tenant-authority';
import { member } from './repository-setup';
import type { GitHubSession } from '../lib/auth';
import { installationFixture } from '../lib/staging-fixture.mjs';
import { ruleFresh } from '../lib/repository-rules';
import { providerId } from '../lib/staging-github';
import { reject, staged } from '../lib/staged-api';

const day = 86400000,
  date = z.iso.date(),
  id = z.string().regex(/^[1-9]\d{0,15}$/);
const filters = z.strictObject({
  repository: id.optional(),
  target: z.string().min(1).max(200).optional(),
  from: date.optional(),
  to: date.optional(),
  task: z.string().min(1).max(120).optional(),
  source: z.enum(['unknown', 'linked-client']).optional(),
  category: z
    .enum([
      'early',
      'review',
      'exception',
      'timing_unknown',
      'unmatched',
      'remove',
      'revert',
      'transitive',
      'noop',
    ])
    .optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});
function allowedFixture(tenant: string, repo?: string) {
  const f = installationFixture();
  if (f && (f.organization !== tenant || (repo && f.repository !== repo))) reject(404, 'INACCESSIBLE');
  return repo ?? f?.repository ?? null;
}
const scopes = `WITH scopes AS (
 SELECT r.tenant_id,r.repository,r.target,coalesce(r.enrollment_epoch,r.generation) AS generation,
 m.role,c.cursor_oid,c.epoch,c.phase,c.inventory,c.due_at,t.staged_at,coalesce((SELECT rm.user_id FROM memberships rm JOIN repository_access ra ON ra.tenant_id=rm.tenant_id AND ra.user_id=rm.user_id AND ra.account_generation=rm.account_generation
   WHERE rm.tenant_id=r.tenant_id AND rm.role='owner' AND ra.repository=r.repository AND ra.installation_generation=i.generation AND ra.expires_at>now() ORDER BY (rm.user_id=t.staged_by) DESC NULLS LAST,rm.user_id LIMIT 1),t.staged_by) AS staged_by,t.rule_report,t.rule_checked_at,
 b.minutes AS baseline_minutes,b.sample_count
 FROM installed_repositories r JOIN app_installations i USING(tenant_id,installation,generation)
 JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.installation_generation=i.generation
 JOIN memberships m ON m.tenant_id=a.tenant_id AND m.user_id=a.user_id AND m.account_generation=a.account_generation JOIN users u ON u.id=m.user_id AND u.account_generation=m.account_generation
 LEFT JOIN branch_cursors c ON c.tenant_id=r.tenant_id AND c.repository=r.repository AND c.generation=coalesce(r.enrollment_epoch,r.generation)
 LEFT JOIN admission_targets t ON t.tenant_id=r.tenant_id AND t.repository=r.repository AND t.generation=coalesce(r.enrollment_epoch,r.generation)
 LEFT JOIN coverage_baselines b ON b.tenant_id=r.tenant_id AND b.repository=r.repository AND b.generation=coalesce(r.enrollment_epoch,r.generation)
 WHERE r.tenant_id=$1 AND m.user_id=$2 AND m.account_generation=$3 AND a.expires_at>now() AND i.state='active'
 AND m.role IN ('owner','editor','reviewer','member','viewer') AND ($4::text IS NULL OR r.repository=$4) AND ($5::text IS NULL OR r.target=$5)
)`;
const units = `, expanded AS (
 SELECT s.repository,s.target,l.epoch,l.landed_oid,l.outcome,l.record,l.observed_at,
 coalesce(${finalMergeTimeSql},l.observed_at) AS event_at,v.c,
 l.record->'measurements'->(v.idx::integer-1) AS m,
 ar.proof->'items'->(v.idx::integer-1) AS item,rv.minutes
 FROM scopes s JOIN landed_changes l USING(tenant_id,repository,generation)
 LEFT JOIN LATERAL jsonb_array_elements(l.record->'changes') WITH ORDINALITY AS v(c,idx) ON true
 LEFT JOIN admission_runs ar ON ar.tenant_id=l.tenant_id AND ar.repository=l.repository AND ar.generation=l.generation AND ar.id::text=l.record->>'admission'
 LEFT JOIN coverage_reviews rv ON rv.tenant_id=l.tenant_id AND rv.repository=l.repository AND rv.generation=l.generation
 AND rv.epoch=l.epoch AND rv.landed_oid=l.landed_oid AND rv.importer=v.c->>'importer' AND rv.name=v.c->>'name'
 ), classified AS (SELECT *,coalesce(m->>'source','unknown') AS source,coalesce(m->>'task','unknown') AS task,
 CASE WHEN c IS NULL THEN 'noop'
 WHEN c->>'kind'='update' AND c->'before' IS DISTINCT FROM c->'after' AND ((c->'before') #- '{artifact,closure_digest}')=((c->'after') #- '{artifact,closure_digest}') THEN 'transitive'
 WHEN m->>'revert'='true' THEN 'revert' WHEN c->>'kind'='remove' THEN 'remove'
 ELSE coalesce(m->>'category',CASE WHEN outcome<>'admitted' THEN 'unmatched' WHEN item->'reasons' ? 'SCOPED_EXCEPTION' THEN 'exception' WHEN item IS NULL OR item->'reasons' ? 'EXACT_MATCH' THEN 'timing_unknown' ELSE 'review' END) END AS category
 FROM expanded WHERE event_at >= $6 AND event_at < $7 AND (c IS NOT NULL OR outcome='verified_noop' OR record->>'inventory_complete'='true' OR (outcome='unverified' AND record->>'reason'='UNVERIFIED_PUSH' AND record->'issues'='[]'::jsonb))),
 filtered AS (SELECT * FROM classified WHERE ($8::text IS NULL OR task=$8) AND ($9::text IS NULL OR source=$9) AND ($10::text IS NULL OR category=$10))`;
const gapReasons = [
  'AMBIGUOUS_LINEAGE',
  'HISTORY_UNAVAILABLE',
  'NON_FAST_FORWARD',
  'TARGET_UNAVAILABLE',
  'INCOMPLETE_TREE',
  'INCOMPLETE_BASELINE',
];
export async function organizationCoverage(user: GitHubSession, tenant: string, raw: unknown) {
  staged('COVERAGE');
  providerId(tenant);
  if (!user.generation || user.exp * 1000 <= Date.now()) reject(401, 'REAUTHENTICATE');
  const v = filters.safeParse(raw);
  if (!v.success) reject(422, 'INVALID_FILTERS');
  const q = v.data,
    repo = allowedFixture(tenant, q.repository);
  const until = Date.parse(q.to ?? new Date().toISOString().slice(0, 10)) + day;
  const since = q.from ? Date.parse(q.from) : until - 28 * day;
  if (until <= since || until - since > 366 * day) reject(422, 'INVALID_DATES');
  const start = new Date(since),
    end = new Date(until),
    base = [tenant, user.userId, user.generation, repo, q.target ?? null];
  const values = [...base, start, end, q.task ?? null, q.source ?? null, q.category ?? null];
  return getDatabase().transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await context(tx, tenant);
    const targets = (await tx.query(scopes + ' SELECT * FROM scopes ORDER BY repository', base)).rows;
    if (
      !targets.length &&
      (!q.target ||
        !(await tx.query(scopes + ' SELECT 1 FROM scopes LIMIT 1', [...base.slice(0, 4), null])).rowCount)
    )
      reject(404, 'INACCESSIBLE');
    const gaps = (
      await tx.query(
        scopes +
          ` SELECT repository,target,a.reason,a.before_oid,a.head_oid,a.created_at FROM scopes s JOIN branch_alerts a USING(tenant_id,repository,generation)
      WHERE a.reason=ANY($8) AND NOT (a.reason='INCOMPLETE_TREE' AND EXISTS(SELECT 1 FROM landed_changes verified WHERE verified.tenant_id=s.tenant_id AND verified.repository=s.repository AND verified.generation=s.generation AND verified.epoch=a.epoch AND verified.landed_oid=a.head_oid AND verified.record->>'inventory_complete'='true')) AND a.created_at>=$6 AND coalesce((SELECT max(l.observed_at) FROM landed_changes l WHERE l.tenant_id=s.tenant_id AND l.repository=s.repository AND l.generation=s.generation AND l.landed_oid=a.before_oid),s.staged_at,'-infinity'::timestamptz)<$7 ORDER BY created_at DESC,repository`,
        [...base, start, end, gapReasons],
      )
    ).rows;
    for (const t of targets)
      if (
        (!t.due_at ? until > Date.now() : until > Number(t.due_at) - 60000) &&
        (!t.cursor_oid ||
          t.phase !== 'idle' ||
          t.inventory?.issues?.length ||
          Date.now() - Number(t.due_at) > 120000)
      )
        gaps.push({
          repository: t.repository,
          target: t.target,
          head_oid: t.cursor_oid,
          reason: !t.cursor_oid
            ? 'PENDING_INVENTORY'
            : t.phase !== 'idle'
              ? 'RECONCILING'
              : t.inventory?.issues?.length
                ? 'INCOMPLETE_TREE'
                : 'STALE_INVENTORY',
        });
    const summary = (
      await tx.query(
        scopes +
          units +
          ` SELECT category,count(*)::int AS count,
     count(*) FILTER(WHERE category IN ('early','review','exception','timing_unknown') AND m->>'required'='true')::int AS required,
     count(*) FILTER(WHERE category IN ('early','review','exception','timing_unknown') AND (m->>'required') IS NULL)::int AS unknown_rule,
     count(*) FILTER(WHERE category='timing_unknown')::int AS unknown_timing,
     count(*) FILTER(WHERE category IN ('early','review','exception','timing_unknown') AND m->>'reuse'='true')::int AS reuse FROM filtered GROUP BY category`,
        values,
      )
    ).rows;
    const counts = {
      early: 0,
      review: 0,
      exception: 0,
      timing_unknown: 0,
      unmatched: 0,
      remove: 0,
      revert: 0,
      transitive: 0,
      noop: 0,
    };
    let required = 0,
      unknownRule = 0,
      unknownTiming = 0,
      reuse = 0;
    for (const row of summary) {
      counts[row.category as keyof typeof counts] = row.count;
      required += row.required;
      unknownRule += row.unknown_rule;
      unknownTiming += row.unknown_timing;
      reuse += row.reuse;
    }
    const total = counts.early + counts.review + counts.exception + counts.timing_unknown + counts.unmatched,
      admitted = total - counts.unmatched;
    const percent = (n: number, missing = 0) =>
      total && !gaps.length && !missing ? Math.round((n * 1000) / total) / 10 : null;
    const times = (
      await tx.query(
        scopes +
          units +
          ` SELECT count(minutes)::int AS review_samples, percentile_cont(0.5) WITHIN GROUP(ORDER BY minutes) AS review_minutes,
      count(m->>'fix_ms')::int AS fix_samples,percentile_cont(0.5) WITHIN GROUP(ORDER BY (m->>'fix_ms')::double precision/60000) AS fix_minutes FROM filtered`,
        values,
      )
    ).rows[0];
    const byRepo = (
      await tx.query(
        scopes +
          units +
          ` SELECT repository,count(minutes)::int AS n,percentile_cont(0.5) WITHIN GROUP(ORDER BY minutes) AS median FROM filtered GROUP BY repository`,
        values,
      )
    ).rows;
    const rules = (
      await tx.query(
        scopes +
          `, transitions AS (SELECT s.repository,s.target,h.id,h.observed_at,h.rule,h.checked_at,h.canaries,
      row_number() OVER w AS seq,lag(jsonb_build_array(h.rule,h.checked_at IS NOT NULL,h.canaries)) OVER w AS prior
      FROM scopes s JOIN coverage_rules h USING(tenant_id,repository,generation) WHERE h.observed_at<$7
      WINDOW w AS (PARTITION BY s.repository ORDER BY h.observed_at,h.id))
      SELECT id,repository,target,observed_at,rule,checked_at FROM transitions WHERE observed_at>=$6 AND (seq=1 OR prior IS DISTINCT FROM jsonb_build_array(rule,checked_at IS NOT NULL,canaries)) ORDER BY observed_at DESC,id DESC LIMIT 100`,
        [...base, start, end],
      )
    ).rows;
    const changes = (
      await tx.query(
        scopes +
          units +
          ` SELECT repository,target,epoch,landed_oid,event_at,record->'prs' AS pulls,record->>'reason' AS reason,c->>'name' AS name,c->>'importer' AS importer,c->>'kind' AS kind,category,task,source,m->'required' AS required,m->'fix_ms' AS fix_ms,minutes AS review_minutes
      FROM filtered ORDER BY event_at DESC,repository,epoch,landed_oid,c->>'importer',c->>'name' LIMIT 50 OFFSET $11`,
        [...values, (q.page - 1) * 50],
      )
    ).rows;
    return {
      from: start.toISOString().slice(0, 10),
      to: new Date(until - day).toISOString().slice(0, 10),
      page: q.page,
      total,
      admitted,
      required,
      unknownRule,
      unknownTiming,
      reuse,
      counts,
      earlyPercent: percent(counts.early, unknownTiming),
      admissionPercent: percent(admitted),
      requiredPercent: percent(required, unknownRule),
      times,
      targets: targets.map((t) => ({
        repository: t.repository,
        target: t.target,
        lastCommit: t.cursor_oid,
        owner: t.staged_by,
        role: t.role,
        rule: t.rule_report,
        checked: t.rule_checked_at,
        baselineMinutes: t.baseline_minutes,
        sampleCount: t.sample_count,
        measured: byRepo.find((b) => b.repository === t.repository)?.median ?? null,
        measuredCount: byRepo.find((b) => b.repository === t.repository)?.n ?? 0,
        fresh: t.rule_checked_at ? ruleFresh(t.rule_checked_at) : false,
      })),
      rules,
      gaps,
      changes,
    };
  });
}
const minutes = z.number().int().min(0).max(10080);
const measurement = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('baseline'),
    repository: id,
    minutes,
    samples: z.number().int().positive().max(1000000),
  }),
  z.strictObject({
    op: z.literal('review'),
    repository: id,
    minutes,
    epoch: z.number().int().positive(),
    oid: z.string().regex(/^[a-f0-9]{40,64}$/),
    importer: z.string().max(512),
    name: z.string().max(214),
  }),
]);
export async function recordReviewTime(user: GitHubSession, tenant: string, raw: unknown) {
  staged('COVERAGE');
  const valid = measurement.safeParse(raw);
  if (!valid.success) reject(422, 'INVALID_MEASUREMENT');
  const v = valid.data;
  allowedFixture(tenant, v.repository);
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, v.repository, true);
    if (m.role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const k = [tenant, v.repository, m.repository_epoch];
    if (v.op === 'baseline')
      await tx.query(
        `INSERT INTO coverage_baselines(tenant_id,repository,generation,minutes,sample_count,actor) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(tenant_id,repository,generation) DO UPDATE SET minutes=excluded.minutes,sample_count=excluded.sample_count,actor=excluded.actor,recorded_at=now()`,
        [...k, v.minutes, v.samples, user.userId],
      );
    else {
      const result = await tx.query(
        `INSERT INTO coverage_reviews(tenant_id,repository,generation,epoch,landed_oid,importer,name,minutes,actor)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE EXISTS(SELECT 1 FROM landed_changes l,jsonb_array_elements(record->'changes') AS c
          WHERE l.tenant_id=$1 AND l.repository=$2 AND l.generation=$3 AND l.epoch=$4 AND l.landed_oid=$5 AND c->>'importer'=$6 AND c->>'name'=$7)
        ON CONFLICT ON CONSTRAINT coverage_review_pk DO UPDATE SET minutes=excluded.minutes,actor=excluded.actor,recorded_at=now()`,
        [...k, v.epoch, v.oid, v.importer, v.name, v.minutes, user.userId],
      );
      if (!result.rowCount) reject(404, 'UNKNOWN_CHANGE');
    }
    await audit(tx, user, tenant, 'coverage.' + v.op, v.repository);
    return { saved: true };
  });
}
