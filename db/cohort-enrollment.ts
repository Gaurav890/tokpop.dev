import type { PoolClient } from 'pg';
import type { DecisionReceipt } from '../packages/decision-contracts/src/decision';
import { digest } from '../lib/charge-import';
import { cohortDefinition } from '../lib/cost-cohorts';
export async function enrollCohort(
  tx: PoolClient,
  decision: DecisionReceipt,
  run: string,
  epoch: number,
  source: { source: string; adapter: number; model: string; basis: string },
) {
  if (process.env.TOKPOP_COST_COHORTS !== '1') return;
  const s = decision.scope;
  const rows = (
    await tx.query(
      `SELECT id,definition FROM cost_cohorts WHERE tenant_id=$1 AND repository=$2 AND repository_epoch=$3
    AND registered_at<=$4 AND starts_at<=$4 AND ends_at>$4 FOR UPDATE`,
      [s.tenant, s.repository, epoch, decision.issued_at],
    )
  ).rows;
  const candidate = decision.candidates.find((c) => c.artifact_id === decision.selected_id);
  if (!candidate) return;
  for (const row of rows) {
    const d = cohortDefinition.parse(row.definition);
    if (
      d.task !== s.task ||
      d.runtime !== s.profile ||
      d.constraints_digest !== s.constraints_digest ||
      source.source !== d.source ||
      source.adapter !== d.adapter ||
      source.model !== d.model ||
      source.basis !== d.billing_basis ||
      !d.artifacts.includes(digest(candidate.artifact))
    )
      continue;
    const added = await tx.query('INSERT INTO cohort_starts VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
      s.tenant,
      row.id,
      run,
    ]);
    if (added.rowCount)
      await tx.query('UPDATE cost_cohorts SET enrolled=enrolled+1 WHERE tenant_id=$1 AND id=$2', [
        s.tenant,
        row.id,
      ]);
  }
}
