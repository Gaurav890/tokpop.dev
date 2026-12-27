import { z } from 'zod';
import { canonicalJson, gitOid } from '../packages/decision-contracts/src/shared';
import { hash } from './decision-catalog';
import { currentPull, type Enrollment, type PreviewRepo, type Pull } from './preview-github';
import { providerId } from './staging-github';
import { reject } from './staged-api';

export const admissionName = 'Tokpop / admission';
const prNumber = z.int().positive().max(2147483647);
const queueRef = z
  .string()
  .startsWith('refs/heads/gh-readonly-queue/')
  .max(500)
  .refine(
    (ref) =>
      !/[\s\\~^:?*\[\p{Cc}]/u.test(ref) &&
      !ref.includes('..') &&
      !ref.includes('@{') &&
      ref
        .split('/')
        .every((part) => part && !part.startsWith('.') && !part.endsWith('.lock') && !part.endsWith('.')),
  );
export const subjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pull'), number: prNumber }),
  z.strictObject({ kind: z.literal('group'), base: gitOid, head: gitOid, ref: queueRef }),
]);
export type Subject = z.infer<typeof subjectSchema>;
export type Group = Extract<Subject, { kind: 'group' }>;
export const subjectKey = (s: Subject) => (s.kind === 'pull' ? 'pr/' + s.number : 'group/' + s.head);

export async function baseIncluded(repo: PreviewRepo, base: string, head: string) {
  const comparison = await repo.read(
    '/compare/' + gitOid.parse(base) + '...' + gitOid.parse(head) + '?per_page=1',
  );
  return (
    comparison.base_commit?.sha === base &&
    comparison.merge_base_commit?.sha === base &&
    (comparison.status === 'ahead' || (base === head && comparison.status === 'identical'))
  );
}

export async function pullContexts(repo: PreviewRepo, e: Enrollment, p: Pull) {
  const rows = await repo.read('/commits/' + p.head + '/pulls?per_page=100');
  if (!Array.isArray(rows) || rows.length >= 100) reject(422, 'SHARED_HEAD_UNVERIFIED');
  const associated = rows.filter((r) => r.state === 'open' && r.head?.sha === p.head);
  if (
    !associated.some((r) => r.number === p.number) ||
    associated.length > 12 ||
    associated.some((r) => String(r.base?.repo?.id) !== e.repository || r.base.ref !== e.target)
  )
    reject(422, 'SHARED_HEAD_CONFLICT');
  const pulls: Pull[] = [];
  for (const row of associated.sort((a, b) => a.number - b.number)) {
    const current = row.number === p.number ? p : await currentPull(repo, e, prNumber.parse(row.number));
    if (!current || current.head !== p.head || current.base !== p.base) reject(409, 'HEAD_CHANGED');
    pulls.push(current);
  }
  return pulls;
}

export async function groupCurrent(repo: PreviewRepo, e: Enrollment, s: Group) {
  if (!s.ref.startsWith('refs/heads/gh-readonly-queue/' + e.target + '/')) return false;
  const ref = await repo.read('/git/ref/' + s.ref.slice(5).split('/').map(encodeURIComponent).join('/'));
  return (
    ref.ref === s.ref &&
    ref.object?.type === 'commit' &&
    ref.object.sha === s.head &&
    (await repo.read('/branches/' + encodeURIComponent(e.target))).commit?.sha === s.base
  );
}

const queueEntry = z.object({
  baseCommit: z.object({ oid: gitOid }),
  headCommit: z.object({ oid: gitOid }),
  pullRequest: z.object({ number: prNumber, headRefOid: gitOid, baseRefName: z.string() }),
});
export async function groupMembers(repo: PreviewRepo, e: Enrollment, s: Group) {
  if (!repo.queueEntries) reject(422, 'GROUP_MEMBERS_UNVERIFIED');
  const parsed = z
    .array(queueEntry)
    .max(100)
    .safeParse(await repo.queueEntries(e.target));
  if (!parsed.success || !(await baseIncluded(repo, s.base, s.head))) reject(422, 'GROUP_MEMBERS_UNVERIFIED');
  const members: Pull[] = [],
    path: string[] = [];
  let tip = s.head;
  while (tip !== s.base) {
    const step = parsed.data.filter((r) => r.headCommit.oid === tip);
    if (step.length !== 1 || members.length >= 12) reject(422, 'GROUP_MEMBERS_UNVERIFIED');
    const row = step[0],
      q = row.pullRequest;
    if (q.baseRefName !== e.target || members.some((p) => p.number === q.number))
      reject(422, 'GROUP_MEMBERS_UNVERIFIED');
    const p = await currentPull(repo, e, q.number);
    if (
      !p ||
      p.head !== q.headRefOid ||
      p.base !== s.base ||
      !(await baseIncluded(repo, p.head, tip)) ||
      !(await baseIncluded(repo, row.baseCommit.oid, tip))
    )
      reject(422, 'GROUP_MEMBERS_UNVERIFIED');
    members.unshift(p);
    path.unshift(tip);
    tip = row.baseCommit.oid;
  }
  if (!members.length) reject(422, 'GROUP_MEMBERS_UNVERIFIED');
  return { members, path };
}

export type Publication = {
  id: string;
  external: string;
  status: string;
  conclusion: string | null;
  summary: string | null;
};
export async function admissionCheck(
  repo: PreviewRepo,
  e: Enrollment,
  head: string,
): Promise<Publication | null> {
  const external = externalId(e, head);
  const list = await repo.read(
    '/commits/' +
      gitOid.parse(head) +
      '/check-runs?check_name=Tokpop%20%2F%20admission&filter=all&per_page=100&app_id=' +
      e.app,
  );
  if (
    !Array.isArray(list.check_runs) ||
    list.total_count !== list.check_runs.length ||
    list.total_count > 100
  )
    reject(503, 'CHECK_INVENTORY_INCOMPLETE');
  const owned = list.check_runs.filter(
    (v: { name: string; app: { id: number }; head_sha: string }) =>
      v.name === admissionName && String(v.app?.id) === e.app && v.head_sha === head,
  );
  if (owned.length > 1 || owned.some((v: { external_id: string }) => v.external_id !== external))
    reject(409, 'CHECK_AMBIGUOUS');
  const v = owned[0];
  return v
    ? {
        id: providerId(v.id),
        external,
        status: v.status,
        conclusion: v.conclusion ?? null,
        summary: v.output?.summary ?? null,
      }
    : null;
}
const externalId = (e: Enrollment, head: string) =>
  'admission-' +
  hash(
    canonicalJson([
      e.app,
      e.installation,
      e.generation,
      e.repository,
      e.target,
      head,
      ...(e.repositoryEpoch !== undefined && e.repositoryEpoch !== e.generation ? [e.repositoryEpoch] : []),
    ]),
  );
export async function writeAdmission(
  repo: PreviewRepo,
  e: Enrollment,
  head: string,
  previous: Publication | null,
  conclusion: 'failure' | 'success' | null,
  summary: string,
): Promise<Publication> {
  const status = conclusion ? 'completed' : 'in_progress',
    external = externalId(e, head);
  if (
    previous &&
    previous.status === status &&
    previous.conclusion === conclusion &&
    previous.summary === summary
  )
    return previous;
  const result = await repo.writeCheck(previous?.id ?? null, {
    name: admissionName,
    external_id: external,
    ...(!previous && { head_sha: head }),
    status,
    ...(conclusion && { conclusion }),
    output: { title: 'Dependency admission', summary },
  });
  if (
    result.name !== admissionName ||
    result.head_sha !== head ||
    String(result.app?.id) !== e.app ||
    result.external_id !== external ||
    result.status !== status ||
    (result.conclusion ?? null) !== conclusion ||
    (previous && String(result.id) !== previous.id)
  )
    reject(503, 'CHECK_UNCONFIRMED');
  return { id: providerId(result.id), external, status, conclusion, summary };
}
