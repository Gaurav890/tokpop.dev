import { createHash } from 'node:crypto';
import { canonicalJson, type DependencyChange } from '../packages/decision-contracts/src/decision';
import { type Enrollment, type Pull } from './preview-github';
import type { ObjectReader } from './decision-proof';
export type PreviewItem = {
  result: string;
  reasons: string[];
  kind: DependencyChange['kind'];
  importer: string;
  artifact: NonNullable<DependencyChange['after']>['artifact'];
};
export const reviewable = (v: PreviewItem) =>
  v.kind !== 'remove' &&
  v.artifact.source === 'registry' &&
  v.result === 'review' &&
  v.reasons.length === 1 &&
  v.reasons[0] === 'UNMAPPED_TASK';
export function reviewScope(e: Enrollment, p: Pull, policy: string, witness: string, item: PreviewItem) {
  return createHash('sha256')
    .update(
      canonicalJson([
        e.tenant,
        e.repository,
        e.installation,
        e.generation,
        e.target,
        p.number,
        p.head,
        p.base,
        p.actor,
        policy,
        witness,
        item.kind,
        item.importer,
        item.artifact,
      ]),
    )
    .digest('hex');
}
export async function uniqueHead(repo: ObjectReader, e: Enrollment, p: Pull) {
  const pulls = await repo.read('/commits/' + p.head + '/pulls?per_page=100');
  if (!Array.isArray(pulls) || pulls.length >= 100) return false;
  const open = pulls.filter(
    (v) => v?.state === 'open' && String(v.base?.repo?.id) === e.repository && v.head?.sha === p.head,
  );
  return open.length === 1 && open[0].number === p.number && open[0].base.ref === e.target;
}
