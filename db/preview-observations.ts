import { z } from 'zod';
import { dependencyArtifact } from '../packages/decision-contracts/src/decision';
import { canonicalJson, id, timestamp, digest } from '../packages/decision-contracts/src/shared';
import { enrollment, observedFacts } from './repository-preview';
import { activePolicy } from './policy';
import { getDatabase } from './client';
import { hash } from '../lib/decision-catalog';
import { reject, staged } from '../lib/staged-api';
import { installationFixture } from '../lib/staging-fixture.mjs';
const report = z.strictObject({
  schema: z.literal('artifact.observation.v1'),
  tenant: id,
  repository: id,
  installation: id,
  generation: z.int().positive(),
  target: z.string().min(1).max(255),
  policy_digest: digest,
  artifact: dependencyArtifact,
  facts: observedFacts,
  source_reference: id,
  observed_at: timestamp,
  expires_at: timestamp,
});
export async function importObservation(input: unknown, expectedDigest: string) {
  staged('GITHUB_APP');
  staged('PREVIEW');
  const v = report.parse(input);
  if (hash(canonicalJson(v)) !== expectedDigest) reject(422, 'OBSERVATION_DIGEST_MISMATCH');
  const issued = Date.parse(v.observed_at),
    expires = Date.parse(v.expires_at);
  if (issued > Date.now() || expires <= Date.now() || expires <= issued || expires - issued > 14 * 86400000)
    reject(422, 'OBSERVATION_EXPIRED');
  return getDatabase().transaction(async (tx) => {
    const e = await enrollment(tx, v.tenant, v.repository),
      fixture = installationFixture();
    if (
      e.generation !== v.generation ||
      e.installation !== v.installation ||
      e.target !== v.target ||
      e.app !== process.env.TOKPOP_APP_ID ||
      (fixture && (v.tenant !== fixture.organization || v.repository !== fixture.repository))
    )
      reject(409, 'INSTALLATION_CHANGED');
    await tx.query('SELECT 1 FROM organizations WHERE tenant_id=$1 FOR UPDATE', [v.tenant]);
    const p = await activePolicy(tx, v.tenant, v.repository);
    if (!p.effectiveRevision || p.digest !== v.policy_digest) reject(409, 'POLICY_CHANGED');
    const artifact = hash(canonicalJson(v.artifact)),
      values = [
        v.tenant,
        v.repository,
        artifact,
        v.facts,
        v.source_reference,
        v.expires_at,
        v.generation,
        v.policy_digest,
        v.observed_at,
      ];
    const result = await tx.query(
      `INSERT INTO artifact_observations(tenant_id,repository,artifact_digest,facts,source_reference,expires_at,generation,policy_digest,observed_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant_id,repository,artifact_digest) DO UPDATE SET facts=excluded.facts,source_reference=excluded.source_reference,
      expires_at=excluded.expires_at,generation=excluded.generation,policy_digest=excluded.policy_digest,observed_at=excluded.observed_at
      WHERE artifact_observations.observed_at IS NULL OR artifact_observations.observed_at<excluded.observed_at`,
      values,
    );
    if (!result.rowCount) {
      const same = await tx.query(
        `SELECT 1 FROM artifact_observations WHERE tenant_id=$1 AND repository=$2 AND artifact_digest=$3 AND facts=$4 AND source_reference=$5
        AND expires_at=$6 AND generation=$7 AND policy_digest=$8 AND observed_at=$9`,
        values,
      );
      if (!same.rowCount) reject(409, 'OBSERVATION_CONFLICT');
    } else {
      await tx.query(
        'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND ($2::text IS NULL OR repository=$2) AND active',
        [v.tenant, v.repository],
      );
      await tx.query(
        "UPDATE policy_evaluations SET stale_at=now() WHERE tenant_id=$1 AND repository=$2 AND state='open'",
        [v.tenant, v.repository],
      );
      await tx.query(
        'INSERT INTO artifact_observation_history(tenant_id,repository,digest,report) VALUES($1,$2,$3,$4)',
        [v.tenant, v.repository, expectedDigest, v],
      );
    }
    return { artifact, source_reference: v.source_reference, imported: !!result.rowCount };
  });
}
