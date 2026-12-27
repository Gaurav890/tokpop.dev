import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { canonicalJson, dependencyChange, type DependencyChange } from '@tokpop/decision-contracts';
import { parseData, inRange, isRange } from './formats.mjs';

export type Tree = Readonly<Record<string, string | null>>;
export type Endpoint = NonNullable<DependencyChange['after']>;
export type Artifact = Endpoint['artifact'];
export type Manager = DependencyChange['manager'];
export type Dict = Record<string, unknown>;
export type Snapshot = {
  manager: Manager;
  items: Map<string, Endpoint>;
  issues: Set<string>;
  importers: string[];
  configuration: string;
  lockDigest: string;
};
export class InputError extends Error {}
export function fail(reason: string): never {
  throw new InputError(reason);
}
export function object(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_STRUCTURE');
  return value as Dict;
}
export function string(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 8192) fail('INVALID_VALUE');
  return value;
}
export function read(tree: Tree, path: string, format: 'json' | 'yaml' = 'json'): Dict {
  if (!Object.hasOwn(tree, path) || tree[path] == null) fail('MISSING_FILE');
  try {
    return object(parseData(tree[path], format));
  } catch {
    return fail('INVALID_DOCUMENT');
  }
}
export function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export function safePath(path: string) {
  return (
    path === '.' ||
    (path.length <= 512 &&
      !/[\\:\p{Cc}]/u.test(path) &&
      path.split('/').every((p) => p && p !== '..' && p !== '.'))
  );
}
export function localTarget(importer: string, reference: string) {
  if (reference.startsWith('/') || reference.includes('\\')) fail('UNSAFE_PATH');
  const path = posix.normalize(posix.join(importer, reference));
  if (!safePath(path)) fail('UNSAFE_PATH');
  return path;
}
export const scopes = ['devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies'] as const;
export function declarations(manifest: Dict, issues: Set<string>) {
  const declared = new Map<string, { scope: Endpoint['scope']; specifier: string }>();
  for (const scope of scopes)
    for (const [name, value] of Object.entries(object(manifest[scope] ?? {}))) {
      if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || name.length > 214)
        fail('INVALID_NAME');
      if (declared.has(name)) {
        issues.add('OVERLAPPING_SCOPES');
        if (scope === 'peerDependencies') continue;
      }
      if (typeof value === 'string' && /(?:https?|git\+https?):\/\/[^/\s]+@/i.test(value))
        fail('CREDENTIAL_IN_REFERENCE');
      declared.set(name, { scope, specifier: string(value) });
    }
  return declared;
}
export function reference(
  name: string,
  spec: string,
  context: unknown,
  forced?: Exclude<Artifact['source'], 'registry'>,
): Artifact {
  const source =
    forced ??
    (spec.startsWith('workspace:') || spec.startsWith('link:')
      ? 'workspace'
      : spec.startsWith('npm:')
        ? 'alias'
        : /^(git[+:]|github:|gitlab:|bitbucket:)|^[\w-]+\/[\w.-]+(?:#|$)/.test(spec)
          ? 'git'
          : /^(file:|\.{1,2}\/|\/)/.test(spec)
            ? 'file'
            : /^https?:/.test(spec)
              ? 'tarball'
              : 'unknown');
  return { name, source, reference_digest: digest([spec, context]) };
}
type RegistryInput = {
  name: string;
  spec: string;
  version: string;
  integrity: unknown;
  url: unknown;
  registries: readonly string[];
  peers: string | null;
  patch: string | null;
  closure: string;
  issues: Set<string>;
};
export function registryIdentity(input: RegistryInput): Artifact {
  const { name, spec, version, integrity, url, registries, peers, patch, closure, issues } = input;
  if (!isRange(spec) || !inRange(version, spec)) {
    issues.add(isRange(spec) ? 'RANGE_MISMATCH' : 'UNSUPPORTED_SOURCE');
    return reference(name, spec, [version, integrity ?? null, url ?? null, closure]);
  }
  const filename = name.split('/').at(-1) + '-' + version + '.tgz';
  const registry = registries.find(
    (origin) =>
      typeof url === 'string' &&
      [origin + name + '/-/' + filename, origin + name.replace('/', '%2f') + '/-/' + filename].includes(url),
  );
  if (!registry || typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity)) {
    issues.add(!registry ? 'UNVERIFIED_ORIGIN' : 'UNVERIFIED_INTEGRITY');
    return reference(
      name,
      spec,
      [version, url ?? null, integrity ?? null, closure],
      registry ? 'unknown' : 'internal',
    );
  }
  return {
    source: 'registry',
    name,
    version,
    integrity,
    registry,
    peer_context: peers,
    patch_digest: patch,
    closure_digest: closure,
  };
}

export function add(snapshot: Snapshot, importer: string, endpoint: Endpoint) {
  const name = endpoint.artifact.name;
  const validated = dependencyChange.safeParse({
    schema: 'dependency.change.v1',
    manager: snapshot.manager,
    importer,
    name,
    kind: 'add',
    before: null,
    after: endpoint,
  });
  if (!validated.success) fail('INVALID_IDENTITY');
  if (snapshot.items.size >= 4096) fail('DIRECT_LIMIT');
  snapshot.items.set(importer + '\0' + name, endpoint);
}
export function compare(before: Snapshot, after: Snapshot) {
  const issues = new Set([...before.issues, ...after.issues]);
  if (before.manager !== after.manager) issues.add('MANAGER_CHANGED');
  if (before.configuration !== after.configuration) issues.add('CONFIGURATION_CHANGED');
  if (canonicalJson(before.importers) !== canonicalJson(after.importers)) issues.add('IMPORTERS_CHANGED');
  const changes: DependencyChange[] = [];
  for (const key of [...new Set([...before.items.keys(), ...after.items.keys()])].sort()) {
    const left = before.items.get(key) ?? null,
      right = after.items.get(key) ?? null;
    if (canonicalJson(left) === canonicalJson(right)) continue;
    const [importer, name] = key.split('\0');
    if (
      left?.artifact.source === 'registry' &&
      right?.artifact.source === 'registry' &&
      left.artifact.version === right.artifact.version &&
      left.artifact.closure_digest !== right.artifact.closure_digest
    )
      issues.add('CLOSURE_CHANGED');
    if (changes.length >= 128) fail('CHANGE_LIMIT');
    changes.push(
      dependencyChange.parse({
        schema: 'dependency.change.v1',
        manager: after.manager,
        importer,
        name,
        kind: !left ? 'add' : !right ? 'remove' : 'update',
        before: left,
        after: right,
      }),
    );
    if ([left, right].some((e) => e && e.artifact.source !== 'registry')) issues.add('NON_REGISTRY_CHANGE');
  }
  if (!changes.length && before.lockDigest !== after.lockDigest) issues.add('UNCLASSIFIED_LOCK_CHANGE');
  return {
    status: issues.size ? ('review' as const) : ('complete' as const),
    changes,
    issues: [...issues].sort(),
  };
}

export function reachable(root: string, node: (id: string) => { metadata: unknown; edges: string[] }) {
  const pending = [root],
    seen = new Map<string, unknown>();
  while (pending.length) {
    const key = pending.pop()!;
    if (seen.has(key)) continue;
    if (seen.size >= 20000) fail('GRAPH_LIMIT');
    const { metadata, edges } = node(key);
    seen.set(key, [metadata, edges.slice().sort()]);
    pending.push(...edges);
  }
  return digest([...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
