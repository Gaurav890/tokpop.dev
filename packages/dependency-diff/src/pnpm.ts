import { inRange, workspaceMatcher } from './formats.mjs';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import {
  add,
  declarations,
  digest,
  fail,
  localTarget,
  object,
  read,
  reachable,
  reference,
  registryIdentity,
  safePath,
  scopes,
  string,
  type Dict,
  type Snapshot,
  type Tree,
} from './common';

function importersIn(tree: Tree, workspace: Dict) {
  const patterns = workspace.packages ?? [];
  if (
    !Array.isArray(patterns) ||
    patterns.length > 128 ||
    patterns.some((p) => typeof p !== 'string' || p.length > 256 || /(?:^|\/)\.\.(?:\/|$)|[\\:\x00-\x1f]/.test(p))
  )
    fail('WORKSPACE_PATTERNS');
  const manifests = Object.keys(tree)
    .filter((p) => p.endsWith('/package.json'))
    .map(posix.dirname);
  const include = patterns.filter((p) => !p.startsWith('!')).map(workspaceMatcher);
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => workspaceMatcher(p.slice(1)));
  const included = manifests.filter(
    (dir) => include.some((matches) => matches(dir)) && !exclude.some((matches) => matches(dir)),
  );
  return ['.', ...included.sort()];
}
// pnpm 9's lock marker is unpadded lowercase base32 over normalized patch text.
function lockPatchMarker(text: string) {
  const bytes = createHash('md5').update(text.replaceAll('\r\n', '\n')).digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0,
    buffer = 0,
    marker = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      marker += alphabet[(buffer >>> bits) & 31];
    }
  }
  return bits ? marker + alphabet[(buffer << (5 - bits)) & 31] : marker;
}
function patchOf(tree: Tree, patches: Dict, name: string, base: string, ref: string, issues: Set<string>) {
  const entry = patches[name + '@' + base] ?? patches[name];
  const marker = ref.match(/\(patch_hash=([^()]+)\)/)?.[1];
  if (!entry && !marker) return null;
  if (!entry) fail('MISSING_PATCH');
  const patch = object(entry),
    path = string(patch.path);
  if (!safePath(path) || !Object.hasOwn(tree, path) || typeof tree[path] !== 'string') fail('MISSING_PATCH');
  const hash = createHash('sha256').update(tree[path]!).digest('hex');
  if (!marker || marker !== patch.hash || marker !== lockPatchMarker(tree[path]!)) issues.add('UNVERIFIED_PATCH');
  return hash;
}

export function pnpmSnapshot(tree: Tree, registries: readonly string[]): Snapshot {
  const lock = read(tree, 'pnpm-lock.yaml', 'yaml');
  if (lock.lockfileVersion !== '9.0') fail('UNSUPPORTED_LOCK');
  const root = read(tree, 'package.json');
  if (root.packageManager && !/^pnpm@9\./.test(string(root.packageManager))) fail('MANAGER_MISMATCH');
  const workspace = Object.hasOwn(tree, 'pnpm-workspace.yaml') ? read(tree, 'pnpm-workspace.yaml', 'yaml') : {};
  const importers = importersIn(tree, workspace),
    resolutions = object(lock.importers);
  if (digest(Object.keys(resolutions).sort()) !== digest([...importers].sort())) fail('IMPORTER_MISMATCH');
  const rootConfig = object(root.pnpm ?? {}),
    overrides = object(lock.overrides ?? {});
  if (digest(overrides) !== digest(workspace.overrides ?? rootConfig.overrides ?? {})) fail('OVERRIDE_MISMATCH');
  const patches = object(lock.patchedDependencies ?? {}),
    declaredPatches = object(workspace.patchedDependencies ?? rootConfig.patchedDependencies ?? {});
  if (
    digest(Object.keys(patches).sort()) !== digest(Object.keys(declaredPatches).sort()) ||
    Object.entries(patches).some(([key, v]) => object(v).path !== declaredPatches[key])
  )
    fail('PATCH_CONFIG_MISMATCH');
  const config = { workspace, rootConfig, settings: lock.settings ?? {}, overrides, patches };
  const snapshot: Snapshot = {
    manager: 'pnpm-lock-9',
    items: new Map(),
    issues: new Set(),
    importers,
    lockDigest: digest(lock),
    configuration: digest([root.packageManager ?? null, config]),
  };
  const { issues } = snapshot,
    packages = object(lock.packages ?? {}),
    snapshots = object(lock.snapshots ?? {});
  function inspect(id: string) {
    const entry = object(snapshots[id]),
      key = id.split('(')[0],
      pkg = object(packages[key]);
    const at = key.lastIndexOf('@'),
      name = key.slice(0, at),
      version = key.slice(at + 1);
    const resolution = object(pkg.resolution);
    if (Object.keys(resolution).some((key) => !['integrity', 'tarball'].includes(key)))
      fail('UNSUPPORTED_RESOLUTION');
    const patch = patchOf(tree, patches, name, version, id, issues);
    const defaultURL =
      'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz';
    const url = resolution.tarball ?? defaultURL;
    const edges: string[] = [];
    for (const scope of ['dependencies', 'optionalDependencies']) {
      for (const [child, value] of Object.entries(object(entry[scope] ?? {}))) {
        const reference = string(value),
          edge = child + '@' + reference;
        if (Object.hasOwn(snapshots, edge)) edges.push(edge);
        else if (Object.hasOwn(snapshots, reference)) {
          issues.add('ALIASED_EDGE');
          edges.push(reference);
        } else issues.add('UNRESOLVED_EDGE');
      }
    }
    for (const [peer, range] of Object.entries(object(pkg.peerDependencies ?? {}))) {
      const ref = object(entry.dependencies ?? {})[peer];
      if (ref === undefined && object(object(pkg.peerDependenciesMeta ?? {})[peer] ?? {}).optional === true)
        continue;
      if (
        typeof range !== 'string' ||
        typeof ref !== 'string' ||
        !inRange(ref.split('(')[0], range) ||
        !id.includes('(' + peer + '@' + ref + ')')
      )
        issues.add('UNVERIFIED_PEER');
    }
    if (
      registryIdentity({
        name,
        version,
        spec: version,
        integrity: resolution.integrity,
        url,
        registries,
        peers: null,
        patch,
        closure: '',
        issues,
      }).source !== 'registry'
    )
      issues.add('UNVERIFIED_CLOSURE');
    return { metadata: [pkg, entry, patch], edges, base: version, patch, url, integrity: resolution.integrity };
  }
  for (const importer of importers) {
    const manifest = importer === '.' ? root : read(tree, importer + '/package.json');
    const importerLock = object(resolutions[importer]),
      declared = declarations(manifest, issues);
    for (const scope of scopes)
      for (const name of Object.keys(object(importerLock[scope] ?? {}))) {
        if (!Object.hasOwn(object(manifest[scope] ?? {}), name)) fail('MANIFEST_LOCK_MISMATCH');
      }
    for (const [name, decl] of declared) {
      const rawEntry = object(importerLock[decl.scope] ?? {})[name];
      if (decl.scope === 'peerDependencies' && !rawEntry) {
        issues.add('PEER_DECLARATION');
        add(snapshot, importer, { ...decl, artifact: reference(name, decl.specifier, 'peer-only') });
        continue;
      }
      const row = object(rawEntry);
      if (
        decl.specifier !== row.specifier &&
        !(typeof overrides[name] === 'string' && row.specifier === overrides[name])
      )
        fail('MANIFEST_LOCK_MISMATCH');
      const ref = string(row.version),
        id = name + '@' + ref;
      if (ref.startsWith('link:')) {
        const target = localTarget(importer, ref.slice(5));
        if (!importers.includes(target)) fail('MISSING_WORKSPACE_LINK');
        const linked = target === '.' ? root : read(tree, target + '/package.json');
        if (linked.name !== name) issues.add('LINK_NAME_MISMATCH');
        add(snapshot, importer, {
          ...decl,
          artifact: reference(name, decl.specifier, [target, linked.name, linked.version ?? null], 'workspace'),
        });
        continue;
      }
      if (ref.startsWith('file:') || !Object.hasOwn(snapshots, id)) {
        if (!/^(?:file:|workspace:|git[+:]|https?:|npm:)/.test(decl.specifier)) fail('MISSING_RESOLUTION');
        issues.add('UNSUPPORTED_SOURCE');
        add(snapshot, importer, { ...decl, artifact: reference(name, decl.specifier, ref) });
        continue;
      }
      const node = inspect(id),
        context = ref.slice(node.base.length).replace(/\(patch_hash=[^()]+\)/g, '');
      if (row.specifier !== decl.specifier) issues.add('OVERRIDDEN_SPECIFIER');
      const artifact = registryIdentity({
        name,
        spec: string(row.specifier),
        version: node.base,
        integrity: node.integrity,
        url: node.url,
        registries,
        peers: context || null,
        patch: node.patch,
        closure: reachable(id, inspect),
        issues,
      });
      add(snapshot, importer, { ...decl, artifact });
    }
  }
  return snapshot;
}
