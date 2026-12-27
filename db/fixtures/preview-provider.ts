import { createHash } from 'node:crypto';
import { ServiceError } from '../../lib/staged-api';
import type { PreviewRepo } from '../../lib/preview-github';
export const enrollmentFixture = {
  tenant: '77',
  repository: '90',
  installation: '42',
  target: 'staging',
  generation: 1,
  app: '8',
};
export function previewProvider() {
  const state = {
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    fork: false,
    truncated: false,
    hidden: false,
    close: false,
    corrupt: false,
    moveAfterTree: false,
    change: false,
    reads: [] as string[],
    writes: [] as Record<string, unknown>[],
    ambiguous: false,
    shared: false,
  };
  const blobs = new Map<string, string>();
  const files = (head: boolean) => {
    const add = head && state.change;
    const manifest = {
      name: 'demo',
      version: '1.0.0',
      ...(add && { dependencies: { 'demo-parser': '1.0.0' } }),
    };
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': manifest,
        ...(add && {
          'node_modules/demo-parser': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/demo-parser/-/demo-parser-1.0.0.tgz',
            integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64'),
          },
        }),
      },
    };
    return Object.entries({ 'package.json': manifest, 'package-lock.json': lock }).map(([path, obj]) => {
      const content = JSON.stringify(obj),
        size = Buffer.byteLength(content);
      const sha = createHash('sha1')
        .update('blob ' + size + '\0' + content)
        .digest('hex');
      blobs.set(sha, content);
      return { path, size, mode: '100644', type: 'blob', sha };
    });
  };
  let run: Record<string, unknown> | null = null;
  const repo: PreviewRepo = {
    name: 'fixtures/demo',
    owner: '77',
    async read(path) {
      state.reads.push(path);
      if (path === '/branches/staging') return { commit: { sha: state.base } };
      if (path === '/pulls/7')
        return {
          number: 7,
          state: state.close ? 'closed' : 'open',
          user: { id: 17 },
          base: { sha: state.base, ref: 'staging', repo: { id: 90 } },
          head: { sha: state.head, repo: { id: state.fork ? 123 : 90 } },
        };
      if (path.startsWith('/git/commits/')) {
        const sha = path.slice(-40);
        if (state.hidden && sha !== state.base) throw new ServiceError(403, 'INSTALLATION_UNVERIFIED');
        return { sha, tree: { sha: (sha === state.base ? '1' : '2').repeat(40) } };
      }
      if (path.startsWith('/git/trees/')) {
        if (state.moveAfterTree) state.head = 'c'.repeat(40);
        return {
          sha: path.slice(11, 51),
          truncated: state.truncated,
          tree: files(path.includes('2'.repeat(40))),
        };
      }
      if (path.startsWith('/git/blobs/')) {
        const sha = path.slice(-40),
          text = blobs.get(sha)!;
        return {
          sha,
          size: Buffer.byteLength(text),
          encoding: 'base64',
          content: Buffer.from(state.corrupt ? 'x'.repeat(text.length) : text).toString('base64'),
        };
      }
      if (path.includes('/pulls?per_page=')) {
        const pr = {
          number: 7,
          state: 'open',
          base: { ref: 'staging', repo: { id: 90 } },
          head: { sha: state.head },
        };
        return state.shared ? [pr, { ...pr, number: 8 }] : [pr];
      }
      if (path.includes('/check-runs?')) return { total_count: run ? 1 : 0, check_runs: run ? [run] : [] };
      throw Error('Unexpected provider read');
    },
    async writeCheck(id, body) {
      state.writes.push(body);
      run = { ...run, ...body, id: Number(id ?? 22), app: { id: 8 } };
      if (state.ambiguous) {
        state.ambiguous = false;
        throw new ServiceError(503, 'TIMEOUT');
      }
      return run;
    },
  };
  return { state, repo, connect: async () => repo };
}
