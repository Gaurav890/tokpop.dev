import { createHash } from 'node:crypto';
import { diffDependencies } from '../packages/dependency-diff/src';
import { gitOid } from '../packages/decision-contracts/src/shared';
import { pinnedTree } from './decision-proof';
import { type previewRepository, providerId } from './staging-github';
import { reject, ServiceError } from './staged-api';

export type PreviewRepo = Omit<Awaited<ReturnType<typeof previewRepository>>, 'defaultBranch'> & {
  defaultBranch?: string;
};
export type Enrollment = {
  tenant: string;
  repository: string;
  installation: string;
  generation: number;
  repositoryEpoch?: number;
  reboundAt?: Date | null;
  target: string;
  app: string;
};
export type Pull = { number: number; head: string; base: string; actor: string; fork: boolean };
export type Diff = ReturnType<typeof diffDependencies>;
export const previewName = 'Tokpop / preview';

export async function currentPull(
  repo: Pick<PreviewRepo, 'owner' | 'read'>,
  enroll: Enrollment,
  number: number,
): Promise<Pull | null> {
  if (repo.owner !== enroll.tenant || !Number.isSafeInteger(number) || number <= 0)
    reject(403, 'INVALID_SCOPE');
  const pr = await repo.read('/pulls/' + number);
  if (!pr || pr.number !== number || providerId(pr.base?.repo?.id) !== enroll.repository)
    reject(409, 'INVALID_SCOPE');
  if (pr.state !== 'open' || pr.base.ref !== enroll.target) return null;
  const target = await repo.read('/branches/' + encodeURIComponent(enroll.target));
  const base = gitOid.parse(target.commit?.sha);
  if (pr.base.sha !== base) reject(409, 'BASE_CHANGED');
  return {
    number,
    base,
    head: gitOid.parse(pr.head.sha),
    actor: 'github:' + providerId(pr.user.id),
    fork: !pr.head.repo || providerId(pr.head.repo.id) !== enroll.repository,
  };
}

export async function previewDiff(repo: PreviewRepo, scope: Enrollment, pr: Pull): Promise<Diff> {
  try {
    // The base installation is the only source, including for fork objects.
    const [before, after] = await Promise.all(
      [pr.base, pr.head].map((oid) => pinnedTree(repo, oid, [], scope.repository)),
    );
    return diffDependencies(before.tree, after.tree);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 503) throw e;
    return {
      status: 'incomplete',
      changes: [],
      issues: [e instanceof ServiceError && e.code === 'TREE_LIMIT' ? 'TREE_LIMIT' : 'INCOMPLETE_TREE'],
    };
  }
}

export async function publishNeutral(repo: PreviewRepo, scope: Enrollment, pr: Pull, prediction: string) {
  const external =
    'preview-' +
    createHash('sha256')
      .update(JSON.stringify([scope.app, scope.installation, scope.generation, scope.repository, pr.head]))
      .digest('hex');
  const list = await repo.read(
    '/commits/' +
      pr.head +
      '/check-runs?check_name=Tokpop%20%2F%20preview&filter=all&per_page=100&app_id=' +
      scope.app,
  );
  if (
    !Array.isArray(list.check_runs) ||
    list.total_count !== list.check_runs.length ||
    list.total_count > 100
  )
    reject(503, 'CHECK_INVENTORY_INCOMPLETE');
  const same = list.check_runs.filter(
    (v: { external_id: string; app: { id: number }; head_sha: string; name: string }) =>
      v.external_id === external &&
      String(v.app?.id) === scope.app &&
      v.head_sha === pr.head &&
      v.name === previewName,
  );
  if (same.length > 1) reject(409, 'CHECK_AMBIGUOUS');
  const current = await currentPull(repo, scope, pr.number);
  if (!current || JSON.stringify(current) !== JSON.stringify(pr)) reject(409, 'HEAD_CHANGED');
  const title = 'Dependency preview';
  const summary = pr.fork
    ? 'Preview evaluated. Open the private workspace for details.'
    : 'Predicted outcome: ' +
      ({
        allow: 'allow',
        deny: 'deny',
        review: 'review',
        incomplete: 'incomplete',
        verified_noop: 'no direct change',
      }[prediction] ?? 'incomplete') +
      '. This check is advisory.';
  // A timed-out creation is looked up by source, SHA and external ID before another write.
  if (
    same[0]?.status === 'completed' &&
    same[0].conclusion === 'neutral' &&
    same[0].output?.summary === summary
  )
    return providerId(same[0].id);
  const id = same[0] ? providerId(same[0].id) : null;
  const response = await repo.writeCheck(id, {
    name: previewName,
    ...(id ? {} : { head_sha: pr.head }),
    external_id: external,
    status: 'completed',
    conclusion: 'neutral',
    output: { title, summary },
  });
  if (
    response.head_sha !== pr.head ||
    String(response.app?.id) !== scope.app ||
    response.name !== previewName ||
    response.external_id !== external ||
    response.conclusion !== 'neutral'
  )
    reject(503, 'CHECK_UNCONFIRMED');
  return providerId(response.id);
}
