import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { withTransaction } from '../../../db/transaction.mjs';
import suite from '../fixtures/suite.json' with { type: 'json' };
import { cellManifest } from '../src/grader.mjs';
import { canonical, hash, runtimes } from './stage.mjs';

function onlyFields(value, allowed) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}
const grades = ['pass', 'fail', 'ID_COERCION', 'timeout', 'inconsistent', 'inconclusive'];
const outcomes = [
  'HEADER',
  'ROW_SHAPE',
  'MALFORMED_CSV',
  'UTF8',
  'LIMIT',
  'candidate_exit',
  'invalid_output',
  'output_limit',
  'timeout',
  'rows',
];
export function summarize(snapshot) {
  const { schema, observed_at: at, manifest, observations, summary, cost, probe } = snapshot;
  const { schema: cellSchema, task, suite: commitment, warmups, repetitions, ...pins } = manifest;
  if (
    !onlyFields(snapshot, [
      'schema',
      'observed_at',
      'manifest',
      'controller',
      'base_image',
      'observations',
      'summary',
      'cost',
      'probe',
      'successful_p95_ms',
      'execution',
    ]) ||
    !onlyFields(summary, ['parents', 'passed', 'complete', 'keep_ids', 'review', 'eligible_for_publication']) ||
    (summary.review !== undefined && summary.review !== suite.review) ||
    (summary.eligible_for_publication !== undefined && summary.eligible_for_publication !== false) ||
    (snapshot.successful_p95_ms != null && !Number.isFinite(snapshot.successful_p95_ms)) ||
    typeof summary.keep_ids !== 'boolean' ||
    (cost.sandbox_wall_seconds !== undefined &&
      !(Number.isFinite(cost.sandbox_wall_seconds) && cost.sandbox_wall_seconds >= 0)) ||
    !onlyFields(cost, ['jobs', 'sandbox_wall_seconds', 'currency', 'charge']) ||
    cost.charge != null ||
    cost.currency != null ||
    !Array.isArray(cost.jobs) ||
    cost.jobs.length > 602 ||
    (snapshot.execution !== undefined &&
      (!onlyFields(snapshot.execution, ['initial_cases_per_job', 'budget_seconds']) ||
        snapshot.execution.budget_seconds !== 60 ||
        !Number.isInteger(snapshot.execution.initial_cases_per_job) ||
        snapshot.execution.initial_cases_per_job < 1 ||
        snapshot.execution.initial_cases_per_job > 100)) ||
    cost.jobs.some(
      (j) =>
        !onlyFields(j, ['repeat', 'attempt', 'offset', 'cases', 'seconds', 'status']) ||
        !Number.isInteger(j.repeat) ||
        j.repeat < 0 ||
        j.repeat > 3 ||
        (j.attempt !== undefined && ![1, 2].includes(j.attempt)) ||
        (j.offset !== undefined && (!Number.isInteger(j.offset) || j.offset < 0 || j.offset >= 100)) ||
        (j.cases !== undefined &&
          (!Number.isInteger(j.cases) || j.cases < 1 || (j.offset ?? 0) + j.cases > (j.repeat ? 100 : 1))) ||
        (j.seconds !== undefined && !(Number.isFinite(j.seconds) && j.seconds >= 0)) ||
        !['completed', 'infrastructure_fault'].includes(j.status),
    ) ||
    (probe !== null &&
      (!onlyFields(probe, [
        'runtime',
        'architecture',
        'uid',
        'interfaces',
        'readOnly',
        'socketAbsent',
        'locale',
        'environment',
      ]) ||
        probe.uid !== 65532 ||
        probe.readOnly !== true ||
        probe.socketAbsent !== true ||
        (probe.environment ?? []).some(
          (k) =>
            !['HOME', 'HOSTNAME', 'LANG', 'NODE_VERSION', 'PATH', 'UV_USE_IO_URING', 'YARN_VERSION'].includes(
              k,
            ),
        ) ||
        (probe.interfaces ?? []).some((n) => n !== 'lo') ||
        (probe.runtime !== undefined && probe.runtime !== 'v' + pins.node) ||
        (probe.architecture !== undefined && probe.architecture !== 'x64') ||
        (probe.locale !== undefined && probe.locale !== pins.locale))) ||
    !Array.isArray(observations) ||
    observations.some(
      (r) =>
        !onlyFields(r, ['id', 'grade', 'measured']) ||
        !grades.includes(r.grade) ||
        !Array.isArray(r.measured) ||
        r.measured.length > 3 ||
        r.measured.some(
          (m) =>
            !onlyFields(m, ['wall_ms', 'peak_kib', 'outcome']) ||
            !Number.isFinite(m.wall_ms) ||
            m.wall_ms < 0 ||
            !Number.isSafeInteger(m.peak_kib) ||
            m.peak_kib < 0 ||
            !outcomes.includes(m.outcome),
        ),
    ) ||
    canonical(cellManifest(suite, pins)) !==
      canonical({ schema: cellSchema, task, suite: commitment, warmups, repetitions, ...pins }) ||
    schema !== 'csv.snapshot.v1' ||
    !/^[a-f0-9]{64}$/.test(snapshot.controller) ||
    snapshot.base_image !== runtimes[pins.node] ||
    !Number.isFinite(Date.parse(at)) ||
    Date.parse(at) > Date.now() ||
    observations.length !== suite.parents.length ||
    new Set(observations.map((r) => r.id)).size !== suite.parents.length ||
    observations.some((r) => !suite.parents.some((p) => p.id === r.id))
  )
    throw Error('Invalid evidence receipt.');
  const count = observations.filter((r) => r.grade === 'pass').length;
  const proportion = count / 100,
    z = 1.96;
  const lower =
    (proportion + (z * z) / 200 - z * Math.sqrt((proportion * (1 - proportion)) / 100 + (z * z) / 40000)) /
    (1 + (z * z) / 100);
  const complete = observations.every((r) => r.measured.length === 3 && r.grade !== 'inconclusive');
  if (summary.passed !== count || summary.parents !== 100 || summary.complete !== complete)
    throw Error('Invalid grade summary.');
  const qualified =
    complete &&
    lower >= 0.9 &&
    summary.keep_ids &&
    suite.parents
      .filter((p) => p.family === 'text')
      .every((p) => observations.find((r) => r.id === p.id)?.grade === 'pass') &&
    !!probe?.readOnly &&
    probe.socketAbsent &&
    probe.uid === 65532 &&
    [0, 1, 2, 3].every((n) => cost.jobs.some((j) => j.repeat === n && j.status === 'completed'));
  return { cell: [task, pins.name, pins.version, pins.node, pins.platform].join('/'), qualified };
}
// These operations run on a dedicated evidence database role. The database login is the reviewer identity.
export async function storeSnapshot(client, snapshot) {
  const bytes = canonical(snapshot),
    digest = hash(bytes),
    { cell, qualified } = summarize(snapshot);
  await client.query(
    'INSERT INTO evidence_snapshots(digest,cell,bytes,producer,observed_at,qualified) VALUES($1,$2,$3,session_user,$4,$5) ON CONFLICT DO NOTHING',
    [digest, cell, bytes, snapshot.observed_at, qualified],
  );
  return digest;
}
export async function approveSnapshot(client, digest) {
  const result = await client.query(
    `INSERT INTO evidence_approvals(digest,principal)
    SELECT s.digest,session_user FROM evidence_snapshots s JOIN evidence_reviewers r ON r.principal=session_user
    WHERE s.digest=$1 AND s.producer<>session_user ON CONFLICT DO NOTHING RETURNING digest`,
    [digest],
  );
  if (!result.rowCount) throw Error('Independent review required.');
}
export async function publishSnapshot(client, digest) {
  const { rows } = await client.query(
    `SELECT cell, observed_at,qualified FROM evidence_snapshots
    WHERE digest=$1 AND bytes::jsonb->'summary'->>'complete'='true' AND observed_at>now()-interval '14 days' AND observed_at<=now()
    AND (SELECT count(*) FROM evidence_approvals WHERE digest=$1)>=2 FOR UPDATE`,
    [digest],
  );
  if (!rows.length) throw Error('Reviewed, current evidence required.');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [rows[0].cell]);
  const previous = await client.query(
    'SELECT c.digest,s.observed_at FROM evidence_current c JOIN evidence_snapshots s USING(digest) WHERE c.cell=$1',
    [rows[0].cell],
  );
  const newer = await client.query(
    'SELECT 1 FROM evidence_releases r JOIN evidence_snapshots s USING(digest) WHERE s.cell=$1 AND s.observed_at>$2 LIMIT 1',
    [rows[0].cell, rows[0].observed_at],
  );
  if (newer.rowCount) throw Error('Superseded evidence.');
  await client.query('INSERT INTO evidence_releases(digest) VALUES($1) ON CONFLICT DO NOTHING', [digest]);
  if (
    (await client.query('SELECT withdrawn_at FROM evidence_releases WHERE digest=$1 FOR UPDATE', [digest]))
      .rows[0].withdrawn_at
  )
    throw Error('Withdrawn evidence.');
  if (!rows[0].qualified) await client.query('DELETE FROM evidence_current WHERE cell=$1', [rows[0].cell]);
  else
    await client.query(
      'INSERT INTO evidence_current(cell,digest) VALUES($1,$2) ON CONFLICT(cell) DO UPDATE SET digest=excluded.digest',
      [rows[0].cell, digest],
    );
  if (previous.rows.length && previous.rows[0].digest !== digest)
    await client.query('UPDATE evidence_dependents SET recheck=true WHERE digest=$1', [
      previous.rows[0].digest,
    ]);
}
export async function withdrawSnapshot(client, digest, reason = 'operator_withdrawal') {
  if (!['operator_withdrawal', 'methodology_change', 'fixture_exposure', 'artifact_drift', 'security_withdrawal'].includes(reason))
    throw Error('Invalid withdrawal reason.');
  const { rows } = await client.query('SELECT cell FROM evidence_snapshots WHERE digest=$1 FOR UPDATE', [
    digest,
  ]);
  if (!rows.length) throw Error('Unknown evidence.');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [rows[0].cell]);
  const result = await client.query(
    'UPDATE evidence_releases SET withdrawn_at=coalesce(withdrawn_at,now()),withdrawal_reason=coalesce(withdrawal_reason,$2) WHERE digest=$1',
    [digest, reason],
  );
  if (!result.rowCount) throw Error('Snapshot has no published release.');
  await client.query('DELETE FROM evidence_current WHERE digest=$1', [digest]);
  await client.query('UPDATE evidence_dependents SET recheck=true WHERE digest=$1', [digest]);
}
export async function currentEvidence(client, cell) {
  const { rows } = await client.query(
    `SELECT s.digest,s.bytes,s.observed_at+interval '7 days' AS refresh_at
    FROM evidence_current c JOIN evidence_releases r USING(digest) JOIN evidence_snapshots s USING(digest)
    WHERE c.cell=$1 AND r.withdrawn_at IS NULL AND s.observed_at>now()-interval '14 days'`,
    [cell],
  );
  return rows[0] ?? null;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, value, reason] = process.argv.slice(2);
  if (
    !process.env.EVIDENCE_DATABASE_URL ||
    !['stage', 'approve', 'publish', 'withdraw', 'refresh-due'].includes(action)
  )
    throw Error('Explicit evidence database and action required.');
  const pool = new Pool({ connectionString: process.env.EVIDENCE_DATABASE_URL });
  try {
    const result = await withTransaction(pool, (tx) =>
      action === 'refresh-due'
        ? tx
            .query(
              `SELECT c.cell,c.digest FROM evidence_current c
      JOIN evidence_snapshots s USING(digest) WHERE s.observed_at<=now()-interval '7 days' ORDER BY c.cell`,
            )
            .then((r) => r.rows)
        : action === 'withdraw'
          ? withdrawSnapshot(tx, value, reason)
          : action === 'stage'
            ? storeSnapshot(tx, JSON.parse(readFileSync(value, 'utf8')))
            : { approve: approveSnapshot, publish: publishSnapshot, withdraw: withdrawSnapshot }[action](
                tx,
                value,
              ),
    );
    if (result) console.log(result);
  } finally {
    await pool.end();
  }
}
