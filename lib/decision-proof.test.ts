import { expect, it } from 'vitest';
import { repositoryProof, type Authority } from './decision-proof';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/decision-contracts/src/decision';
const authority: Authority = {
  tenant: '77',
  repository: '90',
  installation: '42',
  generation: 1,
  target: 'staging',
  actor: 'github:8',
  login: 'fixture',
  account: 'a',
  link: 'b',
  expiry: new Date(),
  modulePaths: ['lib/internal.js'],
};
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  manifest = { name: 'fixture', version: '1.0.0' };
const blobs = [JSON.stringify(manifest), JSON.stringify({ lockfileVersion: 3, packages: { '': manifest } })];
const files = ['package.json', 'package-lock.json'].map((path, i) => ({
  type: 'blob',
  mode: '100644',
  path,
  size: Buffer.byteLength(blobs[i]),
  sha: createHash('sha1')
    .update('blob ' + Buffer.byteLength(blobs[i]) + '\0' + blobs[i])
    .digest('hex'),
}));
const internal = { type: 'blob', mode: '100644', path: 'lib/internal.js', sha: '9'.repeat(40), size: 100 };
function provider(options: { wrongHead?: boolean; truncated?: boolean; actor?: number } = {}) {
  return async () => ({
    name: 'acme/fixture',
    owner: '77',
    read: async (path: string) => {
      if (path.startsWith('/branches/')) return { commit: { sha: base } };
      if (path.startsWith('/pulls/'))
        return {
          state: 'open',
          base: { repo: { id: 90 }, ref: 'staging', sha: base },
          head: { sha: options.wrongHead ? base : head },
          user: { id: options.actor ?? 8 },
        };
      if (path.startsWith('/collaborators/')) return { user: { id: 8 }, role_name: 'read' };
      if (path.startsWith('/git/commits/')) return { sha: path.slice(-40), tree: { sha: 'f'.repeat(40) } };
      if (path.startsWith('/git/trees/'))
        return { sha: 'f'.repeat(40), truncated: options.truncated ?? false, tree: [...files, internal] };
      const i = files.findIndex((f) => path.endsWith(f.sha));
      if (i < 0) throw Error('Unexpected blob read.');
      return {
        sha: files[i].sha,
        size: files[i].size,
        encoding: 'base64',
        content: Buffer.from(blobs[i]).toString('base64'),
      };
    },
  });
}
it('resolves an exact base and reads only dependency blobs; internal approvals pin the Git object identity', async () => {
  const p = await repositoryProof(authority, '.', undefined, provider());
  expect(p.base).toBe(base);
  expect(p.inventory.issues).toEqual([]);
  expect(p.modules?.['lib/internal.js']).toBe(
    createHash('sha256')
      .update(canonicalJson(['90', internal.path, internal.sha]))
      .digest('hex'),
  );
  expect(
    (await repositoryProof(authority, '.', { pull_request: 1, head_oid: head }, provider())).changes?.status,
  ).toBe('complete');
});
it('rejects a changed head, an unrelated actor and truncated provider trees', async () => {
  const b = { pull_request: 1, head_oid: head };
  await expect(repositoryProof(authority, '.', b, provider({ wrongHead: true }))).rejects.toThrow(
    'HEAD_CHANGED',
  );
  await expect(repositoryProof(authority, '.', b, provider({ actor: 9 }))).rejects.toThrow(
    'MAINTAINER_REQUIRED',
  );
  await expect(repositoryProof(authority, '.', b, provider({ truncated: true }))).rejects.toThrow(
    'INCOMPLETE_TREE',
  );
});
