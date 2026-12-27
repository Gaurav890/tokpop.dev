import { createHash } from 'node:crypto';
import { canonicalJson, gitOid } from '../packages/decision-contracts/src/shared';
import {
  dependencyFile,
  inspectDependencies,
  diffDependencies,
  type Tree,
} from '../packages/dependency-diff/src';
import { decisionRepository, providerId } from './staging-github';
import { safePath } from '../packages/dependency-diff/src/common';
import { reject } from './staged-api';
export type ObjectReader = Pick<Awaited<ReturnType<typeof decisionRepository>>, 'read'>;
type BlobEntry = { path: string; mode: string; type: string; size?: number; sha: string };
export async function pinnedTree(
  repo: ObjectReader,
  oid: string,
  paths: readonly string[],
  repository: string,
) {
  const commit = await repo.read('/git/commits/' + gitOid.parse(oid));
  if (commit.sha !== oid) reject(409, 'BASE_CHANGED');
  const treeId = gitOid.parse(commit.tree.sha);
  const data = await repo.read('/git/trees/' + treeId + '?recursive=1');
  if (
    data.sha !== treeId ||
    data.truncated !== false ||
    !Array.isArray(data.tree) ||
    data.tree.length > 50000
  )
    reject(422, 'INCOMPLETE_TREE');
  // A submodule or symlink may hide a workspace, manifest, patch or configuration.
  const seen = new Set<string>();
  if (
    data.tree.some((f: BlobEntry) => {
      if (!f || typeof f.path !== 'string' || !safePath(f.path) || f.path === '.' || seen.has(f.path))
        return true;
      seen.add(f.path);
      return !(
        (f.type === 'tree' && f.mode === '040000') ||
        (f.type === 'blob' && ['100644', '100755'].includes(f.mode))
      );
    })
  )
    reject(422, 'INCOMPLETE_TREE');
  const files: BlobEntry[] = data.tree.filter((f: BlobEntry) => f.type === 'blob' && dependencyFile(f.path));
  if (
    files.length > 96 ||
    files.some((f) => !Number.isSafeInteger(f.size) || f.size! < 0 || f.size! > 4 * 1024 * 1024) ||
    files.reduce((n, f) => n + (f.size ?? 0), 0) > 16 * 1024 * 1024
  )
    reject(422, 'TREE_LIMIT');
  const result: Record<string, string> = Object.create(null);
  for (let n = 0; n < files.length; n += 8)
    await Promise.all(
      files.slice(n, n + 8).map(async (f) => {
        const blob = await repo.read('/git/blobs/' + gitOid.parse(f.sha));
        if (
          blob.sha !== f.sha ||
          blob.encoding !== 'base64' ||
          blob.size !== f.size ||
          typeof blob.content !== 'string'
        )
          reject(422, 'INCOMPLETE_TREE');
        const bytes = Buffer.from(blob.content, 'base64');
        const objectId = createHash(f.sha.length === 64 ? 'sha256' : 'sha1')
          .update('blob ' + bytes.length + '\0')
          .update(bytes)
          .digest('hex');
        if (bytes.length !== f.size || objectId !== f.sha) reject(422, 'INCOMPLETE_TREE');
        result[f.path] = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      }),
    );
  const modules: Record<string, string> = {};
  for (const f of data.tree as BlobEntry[])
    if (paths.includes(f.path) && f.type === 'blob' && ['100644', '100755'].includes(f.mode)) {
      modules[f.path] = createHash('sha256')
        .update(canonicalJson([repository, f.path, gitOid.parse(f.sha)]))
        .digest('hex');
    }
  return { tree: result as Tree, modules };
}
export type Authority = {
  tenant: string;
  repository: string;
  installation: string;
  generation: number;
  target: string;
  actor: string;
  login: string;
  account: string;
  link: string;
  expiry: Date;
  modulePaths?: string[];
};
export async function repositoryProof(
  a: Authority,
  importer: string,
  binding?: { pull_request: number; head_oid: string },
  connect = decisionRepository,
) {
  const repo = await connect(a.installation, a.repository);
  if (repo.owner !== a.tenant) reject(403, 'SCOPE_MISMATCH');
  const endpoint = '/branches/' + encodeURIComponent(a.target);
  const base = gitOid.parse((await repo.read(endpoint)).commit.sha);
  const paths = a.modulePaths ?? [];
  if (!binding) {
    const snapshot = await pinnedTree(repo, base, paths, a.repository);
    return {
      base,
      inventory: inspectDependencies(snapshot.tree, importer),
      modules: snapshot.modules,
      changes: null,
    };
  }
  const path = '/pulls/' + binding.pull_request;
  async function verify() {
    const pr = await repo.read(path);
    if (
      pr.state !== 'open' ||
      providerId(pr.base.repo.id) !== a.repository ||
      pr.base.ref !== a.target ||
      pr.base.sha !== base ||
      pr.head.sha !== binding!.head_oid
    )
      reject(409, 'HEAD_CHANGED');
    if (a.actor !== 'github:' + providerId(pr.user.id)) {
      const permission = await repo.read('/collaborators/' + encodeURIComponent(a.login) + '/permission');
      if (
        a.actor !== 'github:' + providerId(permission.user.id) ||
        !['maintain', 'admin'].includes(permission.role_name)
      )
        reject(403, 'MAINTAINER_REQUIRED');
    }
  }
  await verify();
  const [before, after] = await Promise.all([
    pinnedTree(repo, base, paths, a.repository),
    pinnedTree(repo, binding.head_oid, paths, a.repository),
  ]);
  await verify();
  return {
    base,
    inventory: inspectDependencies(before.tree, importer),
    head_inventory: inspectDependencies(after.tree, importer),
    modules: before.modules,
    head_modules: after.modules,
    changes: diffDependencies(before.tree, after.tree),
  };
}
