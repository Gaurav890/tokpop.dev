import { createHash } from 'node:crypto';
import type { ProofRepo, Declaration } from '../../lib/assertion-proof';
import { ServiceError } from '../../lib/staged-api';

const blobId = (s: Buffer) =>
  createHash('sha1')
    .update('blob ' + s.length + '\0')
    .update(s)
    .digest('hex');
export const assertionDeclaration: Declaration = {
  schema: 'assertion.v1',
  task: 'csv.parse@1',
  revision: '1',
  kind: 'issuer',
  test: 'tests/quoted.fixture',
  app: '24',
  check: 'Quoted record assertion',
  inputs: [],
};
type Receipt = {
  id: number;
  name: string;
  app: { id: number };
  head_sha: string;
  check_suite: { id: number };
  status: string;
  conclusion: string;
  completed_at: string;
  external_id: string;
};
export function assertionFixture(base: ProofRepo) {
  const checks = new Map<number, Receipt>(),
    changedTests = new Set<string>(),
    fileBlobs = new Map<string, Buffer>(),
    aliases = new Map<string, string>();
  const state = {
    definition: { ...assertionDeclaration } as Declaration,
    step: 'Run quoted case',
    workflowPath: '.github/workflows/application.yml',
    workflowHead: '',
    workflowRepo: 90,
    workflowId: 31,
    permission: true,
  };
  const repo: ProofRepo = {
    ...base,
    async read(path) {
      if (!state.permission) throw new ServiceError(403, 'INSTALLATION_UNVERIFIED');
      const parts = path.split('?')[0].split('/'),
        last = parts.at(-1)!;
      if (path.startsWith('/git/commits/')) {
        const value = await base.read(path);
        return { ...value, tree: { sha: aliases.get(last) ?? last } };
      }
      if (path.startsWith('/git/trees/')) {
        const t = await base.read(path);
        const files = Object.entries({
          ['.tokpop/assertions/' + state.definition.task + '.json']: JSON.stringify(state.definition),
          [state.definition.test]: changedTests.has(last) ? 'changed' : 'immutable fixture',
          ...(state.definition.kind === 'workflow' && {
            [state.definition.workflow_path]: 'immutable workflow',
          }),
        }).map(([p, s]) => {
          const b = Buffer.from(s),
            sha = blobId(b);
          fileBlobs.set(sha, b);
          return { type: 'blob', mode: '100644', path: p, size: b.length, sha };
        });
        return { ...t, tree: [...t.tree, ...files] };
      }
      if (path.startsWith('/git/blobs/') && fileBlobs.has(last)) {
        const b = fileBlobs.get(last)!;
        return { sha: last, size: b.length, encoding: 'base64', content: b.toString('base64') };
      }
      if (path.includes('/check-runs?filter=all')) {
        const rows = [...checks.values()].filter((c) => c.head_sha === parts[2]);
        return { check_runs: rows, total_count: rows.length };
      }
      if (path.startsWith('/check-runs/')) return checks.get(Number(last));
      if (path.startsWith('/check-suites/')) {
        const c = [...checks.values()].find((c) => c.check_suite.id === Number(last))!;
        return { id: Number(last), app: c.app, repository: { id: 90 }, head_sha: c.head_sha };
      }
      const check = [...checks.values()].at(-1);
      if (path.includes('/actions/workflows/') && check)
        return { total_count: 1, workflow_runs: [{ id: 88, check_suite_id: check.check_suite.id }] };
      if (path === '/actions/runs/88' && check)
        return {
          id: 88,
          workflow_id: state.workflowId,
          path: state.workflowPath,
          head_sha: state.workflowHead,
          repository: { id: state.workflowRepo },
          check_suite_id: check.check_suite.id,
          event: 'merge_group',
          status: 'completed',
          run_attempt: 1,
        };
      if (path.startsWith('/actions/runs/88/attempts/1/jobs?') && check)
        return {
          total_count: 1,
          jobs: [
            {
              name: check.name,
              check_run_url: 'https://api.github.com/repos/' + base.name + '/check-runs/' + check.id,
              head_sha: check.head_sha,
              run_id: 88,
              status: 'completed',
              conclusion: check.conclusion,
              steps: [{ name: state.step, status: 'completed', conclusion: check.conclusion }],
            },
          ],
        };
      return base.read(path);
    },
  };
  function receipt(
    id: number,
    head: string,
    external: string,
    conclusion = 'success',
    extra: Partial<Receipt> = {},
  ) {
    checks.set(id, {
      id,
      name: state.definition.check,
      app: { id: Number(state.definition.app) },
      head_sha: head,
      check_suite: { id: id + 1000 },
      status: 'completed',
      conclusion,
      completed_at: new Date().toISOString(),
      external_id: external,
      ...extra,
    });
  }
  return { repo, connect: async () => repo, checks, changedTests, aliases, state, receipt };
}
