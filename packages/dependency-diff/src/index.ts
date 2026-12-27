import { compare, digest, fail, InputError, safePath, type Snapshot, type Tree } from './common';
import { pnpmSnapshot } from './pnpm';
import { npmSnapshot } from './npm';
export type { Tree } from './common';

function snapshot(tree: Tree, registries: readonly string[]): Snapshot {
  const paths = Object.keys(tree);
  if (paths.length > 10000 || paths.some((p) => !safePath(p))) fail('INVALID_TREE');
  if (paths.some((p) => tree[p] === null)) fail('UNRESOLVED_SYMLINK');
  let bytes = 0;
  for (const path of paths) {
    const size = Buffer.byteLength(tree[path]!);
    bytes += size;
    if (size > 4 * 1024 * 1024 || bytes > 16 * 1024 * 1024) fail('SIZE_LIMIT');
  }
  const locks = paths.filter((p) =>
    /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(p),
  );
  if (locks.length !== 1) fail(locks.length ? 'AMBIGUOUS_LOCK' : 'MISSING_LOCK');
  if (paths.some((p) => /(?:^|\/)(?:\.npmrc|\.?pnpmfile\.cjs)$/.test(p))) fail('UNSUPPORTED_REGISTRY_CONFIG');
  const result =
    locks[0] === 'package-lock.json'
      ? npmSnapshot(tree, registries)
      : locks[0] === 'pnpm-lock.yaml'
        ? pnpmSnapshot(tree, registries)
        : fail('UNSUPPORTED_LOCK');
  const config = paths.filter((p) => p.startsWith('.tokpop/') || /^\.tokpop\.(?:ya?ml|json)$/.test(p)).sort();
  result.configuration = digest([result.configuration, config.map((p) => [p, tree[p]])]);
  return result;
}

export function diffDependencies(
  before: Tree,
  after: Tree,
  registries: readonly string[] = ['https://registry.npmjs.org/'],
) {
  try {
    if (
      !registries.length ||
      registries.some((origin) => {
        const url = new URL(origin);
        return (
          url.protocol !== 'https:' ||
          url.href !== origin ||
          !origin.endsWith('/') ||
          !!(url.username || url.password || url.search || url.hash)
        );
      })
    )
      fail('INVALID_REGISTRY');
    return compare(snapshot(before, registries), snapshot(after, registries));
  } catch (error) {
    return {
      status: 'incomplete' as const,
      issues: [error instanceof InputError ? error.message : 'INVALID_INPUT'],
      changes: [],
    };
  }
}

export const dependencyFile = (path: string) =>
  /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.?pnpmfile\.cjs)$/.test(
    path,
  ) ||
  path.startsWith('.tokpop/') ||
  /^\.tokpop\.(?:ya?ml|json)$/.test(path) ||
  path.endsWith('.patch');

export function inspectDependencies(tree: Tree, importer: string) {
  try {
    const result = snapshot(tree, ['https://registry.npmjs.org/']);
    if (!result.importers.includes(importer)) fail('UNKNOWN_IMPORTER');
    const items = [...result.items]
      .filter(([key]) => key.split('\0')[0] === importer)
      .map(([, value]) => value);
    return { manager: result.manager, items, issues: [...result.issues].sort() };
  } catch (error) {
    return {
      manager: null,
      items: [],
      issues: [error instanceof InputError ? error.message : 'INVALID_INPUT'],
    };
  }
}

export function dependencyInventory(tree: Tree) {
  try {
    const result = snapshot(tree, ['https://registry.npmjs.org/']);
    if (result.items.size > 512) fail('INVENTORY_LIMIT');
    return {
      manager: result.manager,
      importers: result.importers,
      issues: [...result.issues].sort(),
      items: [...result.items]
        .map(([key, e]) => ({
          importer: key.split('\0')[0],
          name: e.artifact.name,
          scope: e.scope,
          artifact: e.artifact,
        }))
        .sort((a, b) => compareKeys(a.importer, b.importer) || compareKeys(a.name, b.name)),
    };
  } catch (error) {
    return {
      manager: null,
      importers: [],
      items: [],
      issues: [error instanceof InputError ? error.message : 'INVALID_INPUT'],
    };
  }
}
const compareKeys = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
