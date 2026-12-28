import { createHash } from 'node:crypto';
import { z } from 'zod';
import { safePath } from '../packages/dependency-diff/src/common';
import { canonicalJson, gitOid, task } from '../packages/decision-contracts/src/shared';
import { hash } from './decision-catalog';
import { reject } from './staged-api';
import type { assertionRepository } from './staging-github';
export type ProofRepo = Awaited<ReturnType<typeof assertionRepository>>;
const numeric = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .refine((s) => Number.isSafeInteger(Number(s)));
const label = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => Array.from(v).every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127));
const path = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => safePath(s) && s !== '.' && !/[?#]/.test(s));
const common = {
  schema: z.literal('assertion.v1'),
  task,
  revision: label,
  test: path,
  inputs: z.array(path).max(16).default([]),
  app: numeric,
  check: label,
};
export const declaration = z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('issuer') }),
  z.strictObject({
    ...common,
    kind: z.literal('workflow'),
    workflow_id: numeric,
    workflow_path: z.string().regex(/^\.github\/workflows\/[\w.-]+\.ya?ml$/),
    step: label,
  }),
]);
export type Declaration = z.infer<typeof declaration>;
export type Registered = {
  definition: Declaration;
  digest: string;
  files: Record<string, string>;
  path: string;
};
export type RunContract = Registered & {
  decision: string;
  importer: string;
  identity: string;
  installation: string;
  generation: number;
  base: string;
  protected_tip: string;
  registered_base: string;
  releases: string[];
};
export type Check = {
  id: string;
  head: string;
  suite: string;
  workflow: string | null;
  attempt: number | null;
  at: string;
  conclusion: 'pass' | 'fail' | 'unknown';
};
type Entry = { type: string; mode: string; path: string; sha: string; size?: number };
export async function proofTree(repo: ProofRepo, head: string) {
  const commit = await repo.read('/git/commits/' + gitOid.parse(head));
  if (commit.sha !== head) reject(422, 'COMMIT_UNVERIFIED');
  const oid = gitOid.parse(commit.tree?.sha);
  const tree = await repo.read('/git/trees/' + oid + '?recursive=1');
  if (tree.sha !== oid || tree.truncated !== false || !Array.isArray(tree.tree) || tree.tree.length > 50000)
    reject(422, 'TREE_UNVERIFIED');
  const entries = new Map<string, Entry>();
  for (const e of tree.tree as Entry[]) {
    if (!e || typeof e.path !== 'string' || !safePath(e.path) || entries.has(e.path))
      reject(422, 'TREE_UNVERIFIED');
    entries.set(e.path, e);
  }
  return { oid, entries };
}
function regular(entries: Map<string, Entry>, name: string) {
  const e = entries.get(name);
  if (!e || e.type !== 'blob' || !['100644', '100755'].includes(e.mode))
    reject(422, 'ASSERTION_INPUT_UNVERIFIED');
  gitOid.parse(e.sha);
  return e;
}
export async function readRegistration(repo: ProofRepo, head: string, key: string): Promise<Registered> {
  const name = '.tokpop/assertions/' + task.parse(key) + '.json',
    { entries } = await proofTree(repo, head),
    e = regular(entries, name);
  if (!Number.isSafeInteger(e.size) || e.size! < 1 || e.size! > 16384) reject(422, 'INVALID_ASSERTION');
  const blob = await repo.read('/git/blobs/' + e.sha);
  if (
    blob.sha !== e.sha ||
    blob.encoding !== 'base64' ||
    blob.size !== e.size ||
    typeof blob.content !== 'string' ||
    blob.content.length > 32768
  )
    reject(422, 'INVALID_ASSERTION');
  const bytes = Buffer.from(blob.content, 'base64');
  if (
    bytes.length !== e.size ||
    createHash(e.sha.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex') !== e.sha
  )
    reject(422, 'INVALID_ASSERTION');
  let def: Declaration;
  try {
    def = declaration.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return reject(422, 'INVALID_ASSERTION');
  }
  if (def.task !== key || def.app === process.env.TOKPOP_APP_ID)
    reject(422, 'INDEPENDENT_ASSERTION_REQUIRED');
  const paths = [name, def.test, ...def.inputs, ...(def.kind === 'workflow' ? [def.workflow_path] : [])];
  const files = Object.fromEntries(paths.map((p) => [p, regular(entries, p).sha]));
  return { definition: def, path: name, files, digest: hash(canonicalJson([def, files])) };
}
export function sameInputs(entries: Map<string, Entry>, config: Registered) {
  return Object.entries(config.files).every(([p, sha]) => {
    const e = entries.get(p);
    return e?.type === 'blob' && ['100644', '100755'].includes(e.mode) && e.sha === sha;
  });
}
export function issuerKey(run: string, tenant: string, repository: string, contract: RunContract) {
  return (
    'tokpop-assertion-v1/' +
    hash(
      canonicalJson([
        tenant,
        repository,
        contract.installation,
        contract.generation,
        run,
        contract.decision,
        contract.importer,
        contract.identity,
        contract.digest,
      ]),
    )
  );
}
const id = (n: unknown) => (numeric.safeParse(String(n)).success ? String(n) : null);
function completeList(rows: unknown, count: unknown): rows is unknown[] {
  return Array.isArray(rows) && Number.isSafeInteger(count) && count === rows.length && rows.length <= 100;
}
export const workflowProofVersion = 2;
type WorkflowJob = { run: string; attempt: number };
async function workflowCheck(
  repo: ProofRepo,
  repository: string,
  head: string,
  c: { id: number; check_suite: { id: number }; conclusion: string; details_url?: string },
  d: Extract<Declaration, { kind: 'workflow' }>,
): Promise<WorkflowJob | 'unattributed' | null> {
  // Treat the link only as a source of numeric IDs. GitHub supplies the job and its backlink independently.
  const prefix = 'https://github.com/' + repo.name + '/actions/runs/';
  const link = c.details_url?.startsWith(prefix)
    ? /^([1-9]\d*)\/job\/([1-9]\d*)\/?(?:\?[^#]*)?$/.exec(c.details_url.slice(prefix.length))
    : null;
  const jobId = id(link?.[2] ?? c.id);
  if (!jobId) return null;
  const job = await repo.read('/actions/jobs/' + jobId);
  const run = id(job.run_id), attempt = id(job.run_attempt);
  if (
    id(job.id) !== jobId ||
    !run ||
    !attempt ||
    Number(attempt) > 2147483647 ||
    (link && link[1] !== run) ||
    job.name !== d.check ||
    job.head_sha !== head ||
    job.check_run_url !== 'https://api.github.com/repos/' + repo.name + '/check-runs/' + c.id
  )
    return null;

  const w = await repo.read('/actions/runs/' + run + '/attempts/' + attempt);
  if (
    id(w.id) !== run ||
    id(w.run_attempt) !== attempt ||
    w.head_sha !== head ||
    id(w.repository?.id) !== repository ||
    id(w.check_suite_id) !== id(c.check_suite.id)
  )
    return null;
  if (id(w.workflow_id) !== d.workflow_id || w.path !== d.workflow_path) return 'unattributed';
  // A pull_request job reports the PR head even when its checkout is a temporary merge tree.
  if (!['push', 'merge_group'].includes(w.event)) return 'unattributed';
  if (w.status !== 'completed' || job.status !== 'completed' || !Array.isArray(job.steps)) return null;
  const steps = job.steps.filter((step: { name: string }) => step.name === d.step);
  if (
    steps.length !== 1 ||
    steps[0].status !== 'completed' ||
    steps[0].conclusion !== job.conclusion ||
    job.conclusion !== c.conclusion
  )
    return null;
  return { run, attempt: Number(attempt) };
}
export async function trustedChecks(
  repo: ProofRepo,
  repository: string,
  head: string,
  config: Registered,
  external: string,
) {
  const d = config.definition,
    result = await repo.read('/commits/' + head + '/check-runs?filter=all&app_id=' + d.app + '&per_page=100');
  if (!completeList(result.check_runs, result.total_count)) reject(422, 'CHECK_HISTORY_INCOMPLETE');
  const checks: Check[] = [];
  let incomplete = false;
  for (const ref of result.check_runs) {
    if (ref.name !== d.check || id(ref.app?.id) !== d.app || !id(ref.id)) continue;
    const c = await repo.read('/check-runs/' + ref.id);
    if (
      id(c.id) !== id(ref.id) ||
      c.head_sha !== head ||
      id(c.app?.id) !== d.app ||
      c.name !== d.check ||
      !id(c.check_suite?.id)
    )
      continue;
    if (d.kind === 'issuer' && c.external_id !== external) continue;
    const suite = await repo.read('/check-suites/' + c.check_suite.id);
    if (
      id(suite.id) !== id(c.check_suite.id) ||
      suite.head_sha !== head ||
      id(suite.app?.id) !== d.app ||
      id(suite.repository?.id) !== repository
    )
      continue;
    const workflow = d.kind === 'workflow' ? await workflowCheck(repo, repository, head, c, d) : null;
    if (workflow === 'unattributed') continue;
    if (
      (d.kind === 'workflow' && !workflow) ||
      c.status !== 'completed' ||
      !Number.isFinite(Date.parse(c.completed_at)) ||
      Date.parse(c.completed_at) > Date.now() + 1000
    ) {
      incomplete = true;
      continue;
    }
    const conclusion = c.conclusion === 'success' ? 'pass' : c.conclusion === 'failure' ? 'fail' : 'unknown';
    checks.push({
      id: String(c.id),
      suite: String(suite.id),
      workflow: workflow?.run ?? null,
      attempt: workflow?.attempt ?? null,
      head,
      at: new Date(c.completed_at).toISOString(),
      conclusion,
    });
  }
  return { checks, incomplete };
}
