import { posix } from 'node:path';
import {
  add,
  declarations,
  digest,
  fail,
  object,
  read,
  reachable,
  reference,
  registryIdentity,
  safePath,
  scopes,
  string,
  type Snapshot,
  type Tree,
} from './common';
import { isRange, inRange } from './formats.mjs';

export function npmSnapshot(tree: Tree, registries: readonly string[]): Snapshot {
  const manifest = read(tree, 'package.json'),
    lock = read(tree, 'package-lock.json');
  const version = lock.lockfileVersion;
  if (version !== 2 && version !== 3) fail('UNSUPPORTED_LOCK');
  if (manifest.workspaces || (manifest.packageManager && !/^npm@/.test(string(manifest.packageManager))))
    fail('UNSUPPORTED_WORKSPACE');
  const packages = object(lock.packages),
    root = object(packages['']);
  for (const path of Object.keys(packages))
    if (path && (!safePath(path) || !path.startsWith('node_modules/'))) fail('UNSUPPORTED_WORKSPACE');
  const snapshot: Snapshot = {
    manager: version === 2 ? 'npm-lock-v2' : 'npm-lock-v3',
    items: new Map(),
    issues: new Set(),
    importers: ['.'],
    configuration: digest([manifest.overrides ?? {}, manifest.packageManager ?? null, manifest.engines ?? {}]),
    lockDigest: digest(lock),
  };
  const { issues } = snapshot;
  for (const scope of scopes)
    if (digest(manifest[scope] ?? {}) !== digest(root[scope] ?? {})) fail('MANIFEST_LOCK_MISMATCH');
  function resolve(parent: string, name: string): string | null {
    let dir = parent;
    while (true) {
      const path = dir ? dir + '/node_modules/' + name : 'node_modules/' + name;
      if (Object.hasOwn(packages, path)) return path;
      if (!dir) return null;
      const next = posix.dirname(dir);
      dir = next === '.' ? '' : next;
    }
  }
  function node(id: string) {
    const row = object(packages[id]),
      edges: string[] = [];
    for (const scope of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, spec] of Object.entries(object(row[scope] ?? {}))) {
        const path = resolve(id, name);
        if (!path) {
          issues.add('UNRESOLVED_EDGE');
          continue;
        }
        const child = object(packages[path]);
        if (typeof spec !== 'string' || !inRange(String(child.version), spec)) issues.add('UNVERIFIED_EDGE');
        edges.push(path);
      }
    }
    const nodeName = id.split('node_modules/').at(-1)!;
    if (
      row.link ||
      typeof row.version !== 'string' ||
      registryIdentity({
        name: nodeName,
        spec: row.version,
        version: row.version,
        integrity: row.integrity,
        url: row.resolved,
        registries,
        peers: null,
        patch: null,
        closure: '',
        issues,
      }).source !== 'registry'
    )
      issues.add('UNVERIFIED_CLOSURE');
    return { metadata: row, edges };
  }
  for (const [name, decl] of declarations(manifest, issues)) {
    const id = resolve('', name);
    if (decl.scope === 'peerDependencies') issues.add('PEER_DECLARATION');
    if (!id) {
      if (decl.scope !== 'peerDependencies') fail('MISSING_RESOLUTION');
      add(snapshot, '.', { ...decl, artifact: reference(name, decl.specifier, 'peer-only') });
      continue;
    }
    const row = object(packages[id]),
      closure = reachable(id, node);
    const resolved = typeof row.resolved === 'string' ? row.resolved : '';
    const peers = Object.keys(object(row.peerDependencies ?? {}))
      .sort()
      .map((peer) => {
        const path = resolve(id, peer);
        return [peer, path ? (object(packages[path]).version ?? null) : null];
      });
    const artifact =
      row.link || !isRange(decl.specifier) || (row.name && row.name !== name)
        ? reference(name, decl.specifier, [row, closure], row.link ? 'workspace' : undefined)
        : registryIdentity({
            name,
            spec: decl.specifier,
            version: string(row.version),
            integrity: row.integrity,
            url: resolved,
            registries,
            peers: peers.length ? digest(peers) : null,
            patch: null,
            closure,
            issues,
          });
    if (artifact.source !== 'registry') issues.add('UNSUPPORTED_SOURCE');
    add(snapshot, '.', { ...decl, artifact });
  }
  return snapshot;
}
