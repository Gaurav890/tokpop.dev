import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { diffDependencies } from '../../dependency-diff/src/index';
import { parseData } from '../../dependency-diff/src/formats.mjs';
import pins from '../fixtures/candidate-inputs.json';

it('binds candidate manifests to real locked artifacts, dependency closures and verifier sources', () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const hash = (file: string) => createHash('sha256').update(read(file)).digest('hex');
  const lock = parseData(read('../../../pnpm-lock.yaml'), 'yaml');
  const declare = parseData(read('../package.json'), 'json').devDependencies;
  const root = lock.importers['packages/csv-evidence'];
  const tree = (present: boolean) => ({
    'package.json': JSON.stringify({ private: true, devDependencies: present ? declare : {} }),
    'pnpm-lock.yaml': JSON.stringify({
      lockfileVersion: '9.0',
      importers: { '.': present ? root : {} },
      packages: lock.packages,
      snapshots: lock.snapshots,
    }),
  });
  const diff = diffDependencies(tree(false), tree(true));
  expect(diff.status).toBe('complete');
  const artifacts = diff.changes.map((c) => {
    const artifact = c.after?.artifact;
    if (artifact?.source !== 'registry') throw Error('Unpinned candidate.');
    const { name, version, registry, integrity, closure_digest: closure } = artifact;
    return { name, version, registry, integrity, closure };
  });
  expect(pins).toEqual({
    schema: 'csv.inputs.v1',
    adapter: hash('./adapter.mjs'),
    verifier: hash('./grader.mjs'),
    options: hash('../fixtures/options.json'),
    artifacts,
  });
});
