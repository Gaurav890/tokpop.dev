import pins from '../packages/csv-evidence/fixtures/candidate-inputs.json';
import vectors from '../packages/decision-contracts/fixtures/v1/decision-vectors.json';
import { publicComparison, profiles, publicCell, catalog } from './decision-catalog';
import { entry } from '../packages/resolver/src';
import { getDatabase } from '../db/client';
type Params = Record<string, string | string[] | undefined>;
export const publicFilters = {
  task: ['csv.parse@1'],
  runtime: ['24', '22', 'other'],
  mode: ['sample', 'reviewed'],
  require: ['keep_ids'],
} as const;
export function readPublicFilters(params: Params) {
  for (const [key, value] of Object.entries(params)) {
    const options: readonly string[] | undefined = Object.hasOwn(publicFilters, key)
      ? publicFilters[key as keyof typeof publicFilters]
      : undefined;
    if (!options || typeof value !== 'string' || !options.includes(value)) return null;
  }
  return { runtime: (params.runtime ?? '24') as string, mode: (params.mode ?? 'sample') as string };
}
export function publicLink(runtime: string, mode: string) {
  if (!readPublicFilters({ runtime, mode })) throw Error('Invalid public filter');
  return (
    '/resolve?' + new URLSearchParams({ task: 'csv.parse@1', runtime, require: 'keep_ids', mode }).toString()
  );
}
export const sampleTime = new Date(vectors.envelope.issued_at);
export const sampleEntries = [vectors.candidates.eligible, vectors.candidates.excluded].map((c) =>
  entry.parse({
    artifact_id: c.artifact_id,
    artifact: c.artifact,
    availability: 'new',
    approval_expires_at: null,
    license: 'MIT',
    hard_denial: false,
    cells: [
      {
        state: 'current',
        times: {},
        evidence: { ...c.evidence, profile: profiles[1], release: 'example-r18' },
      },
    ],
  }),
);
export type Comparison = ReturnType<typeof publicComparison>;
export async function comparison(runtime: string, mode: string): Promise<Comparison | null> {
  if (runtime === 'other') return null;
  const query = {
    task: 'csv.parse@1' as const,
    profile: runtime === '22' ? profiles[0] : profiles[1],
    require: ['keep_ids'] as ['keep_ids'],
  };
  if (mode === 'sample') return publicComparison(sampleEntries, query, sampleTime);
  if (process.env.BACKEND_URL) {
    const { backendJson } = await import('./server-api');
    return backendJson('/api/v2/public/resolve', {
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query) },
    });
  }
  return getDatabase().transaction(async (tx) => publicComparison(await catalog(tx), query, new Date()));
}
type Summary = { name: string; evidence: (typeof sampleEntries)[number]['cells'][number]['evidence'] };
export async function evidenceDetail(release: string, cell: string) {
  if (release === 'example-r18') {
    const row = sampleEntries.find((e) => e.cells[0].evidence.cell === cell);
    return row
      ? {
          name: row.artifact.name,
          version: row.artifact.source === 'registry' ? row.artifact.version : null,
          evidence: row.cells[0].evidence,
          state: 'sample',
        }
      : null;
  }
  if (![release, cell].every((v) => /^[0-9a-f]{64}$/.test(v))) return null;
  let data: Summary, state: { state: string };
  if (process.env.BACKEND_URL) {
    const { backendJson, BackendRequestError } = await import('./server-api'),
      url = '/api/v2/public/evidence/' + release + '/' + cell;
    try {
      [data, state] = await Promise.all([
        backendJson<Summary>(url),
        backendJson<{ state: string }>(url + '/status'),
      ]);
    } catch (e) {
      if (e instanceof BackendRequestError && e.status === 404) return null;
      throw e;
    }
  } else {
    const { ServiceError } = await import('./staged-api');
    try {
      [data, state] = await getDatabase().transaction(async (tx) => [
        (await publicCell(tx, release, cell, false)) as Summary,
        (await publicCell(tx, release, cell, true)) as { state: string },
      ]);
    } catch (e) {
      if (e instanceof ServiceError && e.status === 404) return null;
      throw e;
    }
  }
  return {
    ...data,
    state:
      state.state === 'current' && Date.parse(data.evidence.expires_at) <= Date.now()
        ? 'expired'
        : state.state,
    version: pins.artifacts.find((p) => p.name === data.name)?.version ?? null,
  };
}

export async function releasedCells() {
  let entries;
  if (process.env.BACKEND_URL) {
    const { backendJson } = await import('./server-api');
    entries = (await backendJson<{ release: { entries: typeof sampleEntries } }>('/api/v2/public/release'))
      .release.entries;
  } else entries = await getDatabase().transaction((tx) => catalog(tx));
  return entries.flatMap((row) =>
    row.cells.map((c) => ({
      name: row.artifact.name,
      profile: c.evidence.profile,
      state: c.state === 'current' && Date.parse(c.evidence.expires_at) <= Date.now() ? 'expired' : c.state,
      release: c.evidence.release,
      cell: c.evidence.cell,
    })),
  );
}
