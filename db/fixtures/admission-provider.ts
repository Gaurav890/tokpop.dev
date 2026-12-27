import { createHash } from 'node:crypto';
import type { PreviewRepo } from '../../lib/preview-github';
import { ServiceError } from '../../lib/staged-api';
export const oid = (n: number) => n.toString(16).padStart(40, '0');
export function admissionFixture() {
  const commits = new Map<string, { parents: string[]; names: string[] }>(),
    trees = new Map<string, unknown[]>(),
    blobs = new Map<string, Buffer>();
  type PR = {
    number: number;
    state: string;
    merged: boolean;
    merged_at: string | null;
    merge_commit_sha: string | null;
    user: { id: number };
    base: { ref: string; repo: { id: number } };
    head: { sha: string; repo: { id: number } };
  };
  const pulls = new Map<number, PR>(),
    associated = new Map<string, number[]>(),
    refs = new Map<string, string>();
  const checks = new Map<string, Record<string, unknown>>();
  const state = {
    tip: oid(1),
    app: 8,
    strict: true,
    queue: false,
    ruleVisible: true,
    loseAck: false,
    hidden: '',
    openVisible: true,
    queueRows: [] as {
      baseCommit: { oid: string };
      headCommit: { oid: string };
      pullRequest: { number: number; headRefOid: string; baseRefName: string };
    }[],
    writes: [] as Record<string, unknown>[],
    reads: [] as string[],
  };
  function commit(n: number, parents: string[], names: string[]) {
    const id = oid(n);
    commits.set(id, { parents, names });
    const dependencies = Object.fromEntries(names.map((x) => [x, '1.0.0']));
    const manifest = { name: 'fixture', version: '1.0.0', dependencies };
    const packages = Object.fromEntries(
      names.map((x) => [
        'node_modules/' + x,
        {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/' + x + '/-/' + x + '-1.0.0.tgz',
          integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64'),
        },
      ]),
    );
    trees.set(
      id,
      [
        ['package.json', manifest],
        ['package-lock.json', { lockfileVersion: 3, packages: { '': manifest, ...packages } }],
      ].map(([path, value]) => {
        const b = Buffer.from(JSON.stringify(value));
        const sha = createHash('sha1')
          .update('blob ' + b.length + '\0')
          .update(b)
          .digest('hex');
        blobs.set(sha, b);
        return { path, type: 'blob', mode: '100644', size: b.length, sha };
      }),
    );
    return id;
  }
  commit(1, [], []);
  function pull(number: number, head: string, branch = 'staging') {
    const p: PR = {
      number,
      state: 'open',
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
      user: { id: number + 10 },
      base: { ref: branch, repo: { id: 90 } },
      head: { sha: head, repo: { id: 90 } },
    };
    pulls.set(number, p);
    return p;
  }
  function contains(head: string, base: string, seen = new Set<string>()): boolean {
    if (head === base) return true;
    if (seen.has(head)) return false;
    seen.add(head);
    return (commits.get(head)?.parents ?? []).some((p) => contains(p, base, seen));
  }
  const repo: PreviewRepo = {
    name: 'fixture/team',
    owner: '77',
    defaultBranch: 'staging',
    async queueEntries() {
      return state.queueRows;
    },
    async read(path) {
      state.reads.push(path);
      if (path === '/branches/staging') return { commit: { sha: state.tip } };
      if (path.startsWith('/rules/branches/')) {
        if (!state.ruleVisible) throw new ServiceError(403, 'INSTALLATION_UNVERIFIED');
        return [
          { type: 'pull_request' },
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: state.strict,
              required_status_checks: [{ context: 'Tokpop / admission', integration_id: state.app }],
            },
          },
          ...(state.queue ? [{ type: 'merge_queue' }] : []),
        ];
      }
      if (path.startsWith('/git/ref/')) {
        const ref = 'refs/' + path.slice(9);
        return { ref, object: { type: 'commit', sha: refs.get(ref) } };
      }
      if (path.startsWith('/compare/')) {
        const [base, head] = path.slice(9).split('?')[0].split('...');
        return {
          base_commit: { sha: base },
          merge_base_commit: { sha: contains(head, base) ? base : oid(999) },
          status: base === head ? 'identical' : contains(head, base) ? 'ahead' : 'diverged',
        };
      }
      if (path.startsWith('/pulls?') && !state.openVisible)
        throw new ServiceError(403, 'INSTALLATION_UNVERIFIED');
      if (path.startsWith('/pulls?'))
        return [...pulls.values()]
          .filter((p) => p.state === 'open' && p.base.ref === 'staging')
          .map((p) => ({ ...p, base: { ...p.base, sha: state.tip } }));
      if (path.startsWith('/pulls/')) {
        const p = pulls.get(Number(path.slice(7)));
        return p ? { ...p, base: { ...p.base, sha: state.tip } } : null;
      }
      const id = path.split('/')[3];
      if (path.startsWith('/git/commits/')) {
        const c = commits.get(id);
        if (!c || id === state.hidden) throw new ServiceError(403, 'INSTALLATION_UNVERIFIED');
        return { sha: id, parents: c.parents.map((sha) => ({ sha })), tree: { sha: id } };
      }
      if (path.startsWith('/git/trees/'))
        return { sha: id.split('?')[0], truncated: false, tree: trees.get(id.split('?')[0]) };
      if (path.startsWith('/git/blobs/')) {
        const b = blobs.get(id)!;
        return { sha: id, size: b.length, encoding: 'base64', content: b.toString('base64') };
      }
      if (path.includes('/pulls?per_page=')) {
        const sha = path.split('/')[2];
        return [...pulls.values()].filter(
          (p) => p.head.sha === sha || associated.get(sha)?.includes(p.number),
        );
      }
      if (path.includes('/check-runs?')) {
        const runs = [...checks.values()].filter((v) => v.head_sha === path.split('/')[2]);
        return { total_count: runs.length, check_runs: runs };
      }
      throw new Error('Unexpected fixture read ' + path);
    },
    async writeCheck(id, body) {
      state.writes.push(body);
      const prev = id ? checks.get(id) : null,
        ref = id ?? String(checks.size + 100);
      const saved = { ...prev, ...body, id: Number(ref), app: { id: 8 } };
      checks.set(ref, saved);
      if (state.loseAck) {
        state.loseAck = false;
        throw new ServiceError(503, 'PROVIDER_UNAVAILABLE');
      }
      return saved;
    },
  };
  return { state, repo, connect: async () => repo, commit, pull, pulls, associated, refs, checks, commits };
}
