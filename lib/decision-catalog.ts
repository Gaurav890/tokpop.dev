import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import suite from '../packages/csv-evidence/fixtures/suite.json';
import pins from '../packages/csv-evidence/fixtures/candidate-inputs.json';
import { canonicalJson, evidence } from '../packages/decision-contracts/src/decision';
import { baseline } from '../packages/decision-contracts/src/policy';
import { select, pairedInterval, type Entry } from '../packages/resolver/src';
import { reject } from './staged-api';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const profiles = ['node22.13.0-linux-x64-esm', 'node24.12.0-linux-x64-esm'] as const;
export const publicQuery = z.strictObject({
  task: z.literal('csv.parse@1'),
  profile: z.enum(profiles),
  require: z.tuple([z.literal('keep_ids')]),
});
export const constraintsDigest = hash(canonicalJson({ require: ['keep_ids'] }));
type Published = {
  digest: string;
  cell: string;
  bytes: string;
  withdrawn_at: Date | null;
  qualified: boolean;
  active: string | null;
};
function project(row: Published) {
  if (hash(row.bytes) !== row.digest) reject(503, 'EVIDENCE_INTEGRITY');
  const snapshot = JSON.parse(row.bytes),
    m = snapshot.manifest;
  const pin = pins.artifacts.find(
    (p) =>
      p.name === m.name &&
      p.version === m.version &&
      p.closure === m.closure &&
      p.integrity === m.integrity &&
      p.registry === m.registry,
  );
  if (!pin || m.adapter !== pins.adapter || m.options !== pins.options || m.verifier !== pins.verifier)
    reject(503, 'EVIDENCE_INTEGRITY');
  const cell = evidence.parse({
    release: row.digest,
    cell: hash(row.cell),
    profile: 'node' + m.node + '-' + m.platform,
    adapter: m.adapter,
    options: { coerce: false },
    observed_at: new Date(snapshot.observed_at).toISOString(),
    expires_at: new Date(Date.parse(snapshot.observed_at) + 14 * 86400000).toISOString(),
    parents: snapshot.summary.parents,
    passed: snapshot.summary.passed,
    independent: !!(
      snapshot.probe?.readOnly &&
      snapshot.probe?.socketAbsent &&
      snapshot.probe?.uid === 65532 &&
      [0, 1, 2, 3].every((n) =>
        snapshot.cost?.jobs?.some(
          (j: { repeat: number; status: string }) => j.repeat === n && j.status === 'completed',
        ),
      )
    ),
    repetitions: m.repetitions,
    keep_ids:
      snapshot.summary.keep_ids &&
      suite.parents
        .filter((p) => p.family === 'text')
        .every((p) =>
          snapshot.observations.some(
            (x: { id: string; grade: string }) => x.id === p.id && x.grade === 'pass',
          ),
        )
        ? 'pass'
        : 'fail',
  });
  const times: Record<string, number> = {};
  for (const p of snapshot.observations)
    if (p.grade === 'pass' && p.measured.length === 3)
      times[p.id] = p.measured
        .map((m: { wall_ms: number }) => m.wall_ms)
        .sort((a: number, b: number) => a - b)[1];
  const state: Entry['cells'][number]['state'] = row.withdrawn_at
    ? 'withdrawn'
    : row.qualified && row.active !== row.digest
      ? 'superseded'
      : 'current';
  return { name: pin.name, cell: { evidence: cell, state, times } };
}
const published = `FROM evidence_releases r JOIN evidence_snapshots s USING(digest) LEFT JOIN evidence_current c ON c.cell=s.cell
 WHERE (SELECT count(*) FROM evidence_approvals a WHERE a.digest=r.digest)>=2`;
const columns = 'r.digest,s.cell,s.bytes,r.withdrawn_at,s.qualified,c.digest AS active';
export async function catalog(tx: PoolClient, lock = false): Promise<Entry[]> {
  if (lock) {
    const cells = pins.artifacts
      .flatMap((p) =>
        profiles.map((profile) =>
          ['csv.parse@1', p.name, p.version, profile.slice(4).split('-')[0], 'linux-x64-esm'].join('/'),
        ),
      )
      .sort();
    for (const key of cells)
      await tx.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [key]);
  }
  const { rows } = await tx.query<Published>(
    'SELECT DISTINCT ON (s.cell) ' +
      columns +
      ' ' +
      published +
      ' ORDER BY s.cell,s.observed_at DESC,r.published_at DESC,r.digest DESC',
  );
  const cells = rows.map(project);
  return pins.artifacts.map((p) => ({
    artifact_id: 'pkg-' + p.closure,
    artifact: {
      source: 'registry',
      name: p.name,
      version: p.version,
      registry: p.registry,
      integrity: p.integrity,
      closure_digest: p.closure,
      peer_context: null,
      patch_digest: null,
    },
    availability: 'new',
    approval_expires_at: null,
    license: null,
    hard_denial: false,
    cells: cells.filter((c) => c.name === p.name).map((c) => c.cell),
  }));
}
export async function publicCell(tx: PoolClient, release: string, cell: string, status: boolean) {
  const { rows } = await tx.query<Published>('SELECT ' + columns + ' ' + published + ' AND r.digest=$1', [
    release,
  ]);
  if (!rows.length || hash(rows[0].cell) !== cell) reject(404, 'INACCESSIBLE');
  const p = project(rows[0]);
  if (status) {
    const latest = await catalog(tx);
    const current = latest.flatMap((e) => e.cells).find((c) => c.evidence.cell === cell);
    return {
      schema: 'evidence.status.v1',
      release,
      state: rows[0].withdrawn_at
        ? 'withdrawn'
        : current?.evidence.release === release
          ? current.state
          : 'superseded',
    };
  }
  const summary = { schema: 'evidence.summary.v1', name: p.name, evidence: p.cell.evidence };
  return { ...summary, content_digest: hash(canonicalJson(summary)) };
}
export function publicComparison(entries: Entry[], query: z.infer<typeof publicQuery>, now: Date) {
  const result = select({
    entries,
    scope: {
      actor: 'public',
      tenant: 'public',
      repository: 'public',
      installation: 'public',
      generation: 1,
      target: 'public',
      importer: '.',
      base_oid: '0'.repeat(40),
      task: query.task,
      profile: query.profile,
      constraints_digest: constraintsDigest,
      policy_digest: hash(canonicalJson(baseline)),
      policy_rev: 1,
    },
    decision_id: 'public-comparison',
    issued_at: now.toISOString(),
    profiles: [query.profile],
    policy: baseline,
    set_complete: true,
    context_ready: true,
    context_expires_at: null,
    mapped: true,
  });
  return {
    schema: 'public.comparison.v1',
    task: query.task,
    profile: query.profile,
    action: result.receipt.action,
    selected_id: result.receipt.selected_id,
    candidates: result.receipt.candidates,
    reasons: result.receipt.reasons,
    unresolved_tie: result.unresolved_tie,
    next: result.next,
    expires_at: result.receipt.expires_at,
  };
}

export function publicRelease(entries: Entry[], now = new Date()) {
  const timing = [];
  for (const [i, a] of entries.entries())
    for (const b of entries.slice(i + 1))
      for (const left of a.cells) {
        const right = b.cells.find((c) => c.evidence.profile === left.evidence.profile);
        const interval = right && pairedInterval(left.times, right.times);
        if (interval)
          timing.push({
            left: a.artifact_id,
            right: b.artifact_id,
            profile: left.evidence.profile,
            ...interval,
          });
      }
  const release = {
    schema: 'public.release.v1',
    checked_at: now.toISOString(),
    entries: entries.map((e) => ({ ...e, cells: e.cells.map((c) => ({ ...c, times: {} })) })),
    timing,
  };
  return { release, content_digest: hash(canonicalJson(release)) };
}
