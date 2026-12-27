import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseData } from './formats.mjs';
import { diffDependencies, type Tree } from './index';
import root from '../fixtures/tokpop/root.json';

const lockText = readFileSync(new URL('../fixtures/tokpop/lock.yaml', import.meta.url), 'utf8');
const lock = parseData(lockText, 'yaml');
const tree = (l = lock, r: object = root): Tree => ({
  'package.json': JSON.stringify(r),
  'pnpm-workspace.yaml': 'packages: ["packages/*"]',
  'pnpm-lock.yaml': l === lock ? lockText : JSON.stringify(l),
  'packages/local/package.json': '{"name":"local-lib","version":"1.0.0"}',
});
it('reads the Tokpop workspace closure, preserves next peer context, and detects a lock-only fflate update', () => {
  const empty = structuredClone(lock);
  empty.importers['.'] = {};
  const baseline = diffDependencies(tree(empty, { ...root, dependencies: {} }), tree());
  expect(baseline.status).toBe('complete');
  expect(baseline.changes.map((c) => c.name)).toEqual(['fflate', 'next']);
  expect(baseline.changes[0].after).toMatchObject({ specifier: '^0.8.3', artifact: { version: '0.8.3' } });
  expect(baseline.changes[1].after?.artifact).toMatchObject({
    peer_context: expect.stringContaining('(react-dom@19.2.6(react@19.2.6))'),
  });
  const updated = structuredClone(lock);
  updated.importers['.'].dependencies.fflate.version = '0.8.4';
  updated.packages['fflate@0.8.4'] = {
    resolution: { integrity: 'sha512-' + createHash('sha512').update('fixture for 0.8.4').digest('base64') },
  };
  updated.snapshots['fflate@0.8.4'] = {};
  expect(diffDependencies(tree(), tree(updated))).toMatchObject({
    status: 'complete',
    changes: [{ name: 'fflate', kind: 'update' }],
  });
  expect(diffDependencies(tree(), tree())).toEqual({ status: 'complete', issues: [], changes: [] });
});
it('isolates workspace links, reconciliation of importer paths, peers and override changes', () => {
  const linked = structuredClone(lock);
  linked.importers['.'].dependencies['local-lib'] = { specifier: 'workspace:*', version: 'link:packages/local' };
  const manifest = { ...root, dependencies: { ...root.dependencies, 'local-lib': 'workspace:*' } };
  expect(diffDependencies(tree(), tree(linked, manifest))).toMatchObject({
    status: 'review',
    changes: [{ name: 'local-lib', after: { artifact: { source: 'workspace' } } }],
  });
  linked.importers['.'].dependencies['local-lib'].version = 'link:../outside';
  expect(diffDependencies(tree(), tree(linked, manifest)).status).toBe('incomplete');
  const peer = structuredClone(lock);
  const key = 'next@' + peer.importers['.'].dependencies.next.version,
    replacement = key.replace('(react@19.2.6)', '(react@19.2.5)');
  peer.importers['.'].dependencies.next.version = replacement.slice(5);
  peer.snapshots[replacement] = peer.snapshots[key];
  expect(diffDependencies(tree(), tree(peer)).issues).toContain('UNVERIFIED_PEER');
  const changed = structuredClone(lock);
  changed.overrides = { ff: '1.2.3' };
  expect(diffDependencies(tree(), tree(changed)).status).toBe('incomplete');
  expect(
    diffDependencies(tree(), tree(changed, { ...root, pnpm: { overrides: changed.overrides } })).issues,
  ).toContain('CONFIGURATION_CHANGED');
  expect(diffDependencies(tree(), { ...tree(), 'pnpm-workspace.yaml': 'packages: ["apps/*"]' }).status).toBe(
    'incomplete',
  );
});
it('binds the patch to the checked-in bytes and refuses missing patch or registry configuration', () => {
  const patched = structuredClone(lock),
    path = 'patches/library.patch',
    bytes = 'fixture patch\n',
    hash = createHash('sha256').update(bytes).digest('hex');
  const marker = 'yecvh66brdbevrqhq2h3jyq7xi';
  const key = 'fflate@0.8.3',
    ref = '0.8.3(patch_hash=' + marker + ')';
  patched.patchedDependencies = { [key]: { path, hash: marker } };
  patched.snapshots['fflate@' + ref] = {};
  patched.importers['.'].dependencies.fflate.version = ref;
  const files = tree(patched, { ...root, pnpm: { ...root.pnpm, patchedDependencies: { [key]: path } } });
  expect(diffDependencies(tree(), files).status).toBe('incomplete');
  const withPatch = { ...files, [path]: bytes };
  expect(diffDependencies(tree(), withPatch).issues).not.toContain('UNVERIFIED_PATCH');
  expect(diffDependencies(tree(), withPatch).changes[0].after?.artifact).toMatchObject({ patch_digest: hash });
  expect(diffDependencies(withPatch, { ...files, [path]: 'changed' }).issues).toContain('UNVERIFIED_PATCH');
  expect(diffDependencies(tree(), { ...tree(), '.npmrc': 'registry=https://test.invalid' }).status).toBe(
    'incomplete',
  );
});

it('produces identical changes from equivalent YAML and JSON trees in different file orders', () => {
  const after = structuredClone(lock);
  delete after.importers['.'].dependencies.fflate;
  const manifest = { ...root, dependencies: { next: root.dependencies.next } };
  const regular = diffDependencies(tree(), tree(after, manifest));
  const jsonTree = { ...tree(), 'pnpm-lock.yaml': JSON.stringify(lock) };
  const reversed = Object.fromEntries(Object.entries(tree(after, manifest)).reverse());
  expect(JSON.stringify(diffDependencies(jsonTree, reversed))).toBe(JSON.stringify(regular));
  expect(regular.changes[0].kind).toBe('remove');
});
