import { expect, it } from 'vitest';
import manifest from '../../decision-contracts/fixtures/workspace/package.json';
import lock from '../../decision-contracts/fixtures/workspace/package-lock.json';
import { diffDependencies, type Tree } from './index';

const registry = ['https://registry.example.invalid/'];
const entry = lock.packages['node_modules/parser-a'];
const deps = { 'parser-a': '^3.1.0' };
const tree = (packages: object, depsMap: object = deps, version = 3, extra: object = {}): Tree => ({
  'package.json': JSON.stringify({ ...manifest, dependencies: depsMap }),
  'package-lock.json': JSON.stringify({
    lockfileVersion: version,
    packages: { '': { dependencies: depsMap }, ...packages },
    ...extra,
  }),
});
const first = tree({ 'node_modules/parser-a': entry });
const empty = tree({}, {});

it.each([2, 3])('emits the canonical registry add, update and removal from npm lock v%i', (v) => {
  const old = tree({}, {}, v),
    fresh = tree({ 'node_modules/parser-a': entry }, deps, v);
  const result = diffDependencies(old, fresh, registry);
  expect(result).toMatchObject({
    status: 'complete',
    issues: [],
    changes: [
      {
        manager: 'npm-lock-v' + v,
        kind: 'add',
        importer: '.',
        before: null,
        after: {
          scope: 'dependencies',
          specifier: '^3.1.0',
          artifact: { source: 'registry', version: '3.1.0', registry: registry[0], integrity: entry.integrity },
        },
      },
    ],
  });
  expect(result.changes[0].after).toMatchSnapshot();
  expect(diffDependencies(fresh, old, registry).changes[0].before).toEqual(result.changes[0].after);
  const updated = tree(
    {
      'node_modules/parser-a': { ...entry, version: '3.1.1', resolved: entry.resolved.replace('3.1.0', '3.1.1') },
    },
    deps,
    v,
  );
  expect(diffDependencies(fresh, updated, registry)).toMatchObject({
    status: 'complete',
    changes: [{ kind: 'update', after: { artifact: { version: '3.1.1' } } }],
  });
  expect(diffDependencies(fresh, fresh, registry)).toEqual({ status: 'complete', issues: [], changes: [] });
});

it('keeps rehosted, aliased, unverified and transitive artifacts out of public selection', () => {
  const foreign = tree({
    'node_modules/parser-a': {
      ...entry,
      resolved: entry.resolved.replace('registry.example.invalid', 'mirror.invalid'),
    },
  });
  expect(diffDependencies(first, foreign, registry)).toMatchObject({
    status: 'review',
    changes: [{ after: { artifact: { source: 'internal' } } }],
  });
  const alias = tree({ 'node_modules/parser-a': { ...entry, name: 'alt' } }, { 'parser-a': 'npm:alt@3.1.0' });
  expect(diffDependencies(first, alias, registry).changes[0].after?.artifact.source).toBe('alias');
  const nested = (version: string) =>
    tree({
      'node_modules/parser-a': { ...entry, dependencies: { child: '^1' } },
      'node_modules/child': { ...entry, version, resolved: registry[0] + 'child/-/child-' + version + '.tgz' },
    });
  expect(diffDependencies(nested('1.0.0'), nested('1.0.1'), registry)).toMatchObject({
    status: 'review',
    issues: ['CLOSURE_CHANGED'],
    changes: [{ name: 'parser-a' }],
  });
});

it('reports a missing lock, unsupported workspace, duplicate key, malformed identity or ambiguous manager', () => {
  const invalid: Tree[] = [
    { 'package.json': '{}' },
    { ...first, 'yarn.lock': '' },
    { ...first, 'package.json': '{"dependencies":{},"dependencies":{}}' },
    { ...first, 'package.json': '{"workspaces":["apps/*"]}' },
    { ...first, 'nested/link': null },
    { ...first, '../other': '{}' },
  ];
  for (const bad of invalid)
    expect(diffDependencies(first, bad, registry)).toMatchObject({ status: 'incomplete', changes: [] });
  expect(
    diffDependencies(empty, tree({ 'node_modules/parser-a': { ...entry, integrity: 'unavailable' } }), registry),
  ).toMatchObject({ status: 'review' });
  expect(
    diffDependencies(empty, tree({ 'node_modules/parser-a': entry }, { 'parser-a': '^5' }), registry).issues,
  ).toContain('RANGE_MISMATCH');
});

it('reports changes to policy or otherwise unclassified lock metadata on a zero-direct diff', () => {
  const idle = tree({ 'node_modules/parser-a': entry, 'node_modules/unreferenced': { version: '1.0.0' } });
  expect(diffDependencies(first, idle, registry)).toEqual({
    status: 'review',
    changes: [],
    issues: ['UNCLASSIFIED_LOCK_CHANGE'],
  });
  expect(diffDependencies(first, { ...first, '.tokpop.yaml': 'revision: 2' }, registry).issues).toContain(
    'CONFIGURATION_CHANGED',
  );
  const sensitive = tree(
    { 'node_modules/parser-a': entry },
    { 'parser-a': 'https://user:fixture@registry.invalid/file.tgz' },
  );
  expect(diffDependencies(first, sensitive, registry)).toEqual({
    status: 'incomplete',
    changes: [],
    issues: ['CREDENTIAL_IN_REFERENCE'],
  });
});
