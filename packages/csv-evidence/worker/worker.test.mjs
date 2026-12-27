import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import pins from '../fixtures/candidate-inputs.json';
import suite from '../fixtures/suite.json';
import { cellManifest } from '../src/grader.mjs';
import { parseData } from '../../dependency-diff/src/formats.mjs';
import { installLock, sources } from './stage.mjs';
import { execute, sandboxArgs } from './run.mjs';
import { summarize } from './release.mjs';
const manifest = cellManifest(suite, {
  ...pins.artifacts[1],
  options: pins.options,
  adapter: pins.adapter,
  verifier: pins.verifier,
  image: 'c'.repeat(64),
  node: '22.13.0',
  platform: 'linux-x64-esm',
  locale: 'C.UTF-8',
  cpu: 1,
  memory_mib: 256,
  timeout_ms: 2500,
  seed: 4,
});
it('verifies each staged closure and the actual runner sources', () => {
  const lock = parseData(readFileSync(new URL('../../../pnpm-lock.yaml', import.meta.url), 'utf8'), 'yaml');
  for (const artifact of pins.artifacts)
    expect(installLock(artifact, lock).packages['node_modules/' + artifact.name].integrity).toBe(
      artifact.integrity,
    );
  expect(() => installLock({ ...pins.artifacts[1], closure: 'e'.repeat(64) }, lock)).toThrow();
  expect(sources().runner).toMatch(/^[a-f0-9]{64}$/);
});
it('removes network, mounts, credentials and privileges from the candidate command', () => {
  const args = sandboxArgs('fixture', manifest);
  expect(args).toContain('--network=none');
  expect(args).toContain('--read-only');
  expect(args).toContain('--cap-drop=ALL');
  expect(args).toContain('--memory-swap=256m');
  expect(args.join(' ')).not.toMatch(/--volume|--mount|--privileged|--env-file/);
});
it.skipIf(!process.env.TOKPOP_CSV_HOLDOUTS)(
  'retries infrastructure once, separates warm-up, shuffles and suppresses incomplete evidence',
  () => {
    const hidden = JSON.parse(readFileSync(process.env.TOKPOP_CSV_HOLDOUTS, 'utf8'));
    let calls = 0;
    const orders = [];
    const snap = execute(manifest, hidden, (_, parents) => {
      if (++calls === 2) throw Error();
      orders.push(parents.map((p) => p.id));
      return {
        probe: { readOnly: true, socketAbsent: true, uid: 65532 },
        seconds: 1,
        records: parents.map((p) => ({ result: p.expected, wall_ms: 1, peak_kib: 10 })),
      };
    });
    expect(snap.summary.passed).toBe(100);
    expect(summarize(snap).qualified).toBe(true);
    expect(() => summarize({ ...snap, raw_input: 'private fixture' })).toThrow('Invalid evidence receipt');
    expect(orders.map((o) => o.length)).toEqual([1, 100, 100, 100]);
    expect(orders[1]).not.toEqual(orders[2]);
    expect(JSON.stringify(snap)).not.toContain('chunks');
    let observed = 0;
    const split = execute(manifest, hidden, (_, group) => ({
      probe: { uid: 65532, readOnly: true, socketAbsent: true },
      seconds: ++observed === 2 ? 90 : 1,
      records: group.map((p) => ({ result: p.expected, wall_ms: 1, peak_kib: 1 })),
    }));
    expect(split.cost.jobs.map((j) => j.cases)).toEqual([1, 100, 50, 50, 50, 50]);
    expect(summarize(split).qualified).toBe(true);
    const down = execute(manifest, hidden, () => {
      throw Error();
    });
    expect(down.cost.jobs).toHaveLength(2);
    expect(summarize(down).qualified).toBe(false);
  },
);
