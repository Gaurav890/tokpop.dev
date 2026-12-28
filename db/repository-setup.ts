import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { repositoryAccess } from './decision-links';
import { enrollment } from './repository-preview';
import { audit } from './tenant-authority';
import { freshSession, type GitHubSession } from '../lib/auth';
import { decisionRepository, providerId } from '../lib/staging-github';
import { effectiveRule, ruleFresh } from '../lib/repository-rules';
import { pinnedTree } from '../lib/decision-proof';
import { canonicalJson, gitOid } from '../packages/decision-contracts/src/shared';
import { dependencyInventory } from '../packages/dependency-diff/src';
import { hash } from '../lib/decision-catalog';
import { reject, ServiceError } from '../lib/staged-api';
export async function member(
  tx: PoolClient,
  u: GitHubSession,
  tenant: string,
  repository: string,
  write = false,
) {
  if (!u.generation || u.exp * 1000 <= Date.now() || (write && !freshSession(u)))
    reject(401, 'REAUTHENTICATE');
  return repositoryAccess(tx, providerId(tenant), providerId(repository), u.userId, u.generation, write);
}
export const classification = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  items: z
    .record(z.string().regex(/^[0-9a-f]{64}$/), z.enum(['existing', 'needs_review']))
    .refine((r) => Object.keys(r).length <= 512),
});
export async function getSetup(user: GitHubSession, tenant: string, repository: string) {
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository);
    const stored = await tx.query(
      'SELECT base_oid,inventory_digest,observation,classification,checked_at FROM repository_setup WHERE tenant_id=$1 AND repository=$2 AND generation=$3',
      [tenant, repository, m.generation],
    );
    const preview = await tx.query(
      `SELECT p.id,p.pr,p.head_oid,p.base_oid,p.outcome,p.created_at,v.state FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id)
        WHERE p.tenant_id=$1 AND p.repository=$2 AND p.generation=$3 AND p.created_at>=now()-interval '14 days'
        ORDER BY p.created_at DESC LIMIT 100`,
      [tenant, repository, m.generation],
    );
    const setup = stored.rows[0];
    return {
      target: m.target,
      installation: m.installation,
      generation: m.generation,
      role: m.role,
      setup: setup ? { ...setup, fresh: ruleFresh(setup.checked_at) } : null,
      previews: preview.rows,
      mode: 'preview' as const,
      proofEnabled: process.env.TOKPOP_RUN_PROOF === '1',
      receiptsEnabled:process.env.TOKPOP_RUN_RECEIPTS==='1',
      admissionEnabled: process.env.TOKPOP_ADMISSION === '1',
      reconciliationEnabled: process.env.TOKPOP_RECONCILE === '1',
    };
  });
}
export async function scanSetup(
  user: GitHubSession,
  tenant: string,
  repository: string,
  connect = decisionRepository,
) {
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository, true);
    if (m.role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const e = await enrollment(tx, tenant, repository),
      repo = await connect(e.installation, repository);
    if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
    const branch = '/branches/' + encodeURIComponent(e.target);
    const base = gitOid.parse((await repo.read(branch)).commit.sha);
    let inventory: ReturnType<typeof dependencyInventory>;
    try {
      inventory = dependencyInventory((await pinnedTree(repo, base, [], repository)).tree);
    } catch (err) {
      if (err instanceof ServiceError && err.status === 503) throw err;
      inventory = { manager: null, issues: ['INCOMPLETE_TREE'], importers: [], items: [] };
    }
    const rules = await effectiveRule(repo, e.target, e.app);
    if ((await repo.read(branch)).commit.sha !== base) reject(409, 'BASE_CHANGED');
    const items = inventory.items.map((v) => ({
      id: hash(canonicalJson(v)),
      importer: v.importer,
      name: v.name,
      source: v.artifact.source,
      version: v.artifact.source === 'registry' ? v.artifact.version : null,
    }));
    const digest = hash(canonicalJson([e.generation, e.target, base, items, inventory.issues]));
    const observed = {
      name: repo.name,
      default_branch: repo.defaultBranch ?? null,
      rules,
      manager: inventory.manager,
      importers: inventory.importers,
      issues: inventory.issues,
      items,
    };
    await tx.query(
      `INSERT INTO repository_setup(tenant_id,repository,generation,base_oid,inventory_digest,observation)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,repository) DO UPDATE SET
      classification=CASE WHEN repository_setup.inventory_digest=excluded.inventory_digest THEN repository_setup.classification END,
      generation=excluded.generation,base_oid=excluded.base_oid,inventory_digest=excluded.inventory_digest,observation=excluded.observation,checked_at=now()`,
      [tenant, repository, e.generation, base, digest, observed],
    );
    await audit(tx, user, tenant, 'repository.inspected', repository);
    return { digest, observed };
  });
}
export async function classifySetup(
  user: GitHubSession,
  tenant: string,
  repository: string,
  raw: unknown,
  connect = decisionRepository,
) {
  const parsed = classification.safeParse(raw);
  if (!parsed.success) reject(422, 'INVALID_CLASSIFICATION');
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository, true);
    if (m.role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const setup = (
      await tx.query(
        'SELECT * FROM repository_setup WHERE tenant_id=$1 AND repository=$2 AND generation=$3 FOR UPDATE',
        [tenant, repository, m.generation],
      )
    ).rows[0];
    if (!setup || setup.inventory_digest !== parsed.data.digest || setup.observation.issues.length)
      reject(409, 'INVENTORY_CHANGED');
    const ids = setup.observation.items.map((v: { id: string }) => v.id).sort();
    if (canonicalJson(ids) !== canonicalJson(Object.keys(parsed.data.items).sort()))
      reject(422, 'INCOMPLETE_CLASSIFICATION');
    const repo = await connect(m.installation, repository);
    if (
      repo.owner !== tenant ||
      (await repo.read('/branches/' + encodeURIComponent(m.target))).commit.sha !== setup.base_oid
    )
      reject(409, 'BASE_CHANGED');
    await tx.query('UPDATE repository_setup SET classification=$3 WHERE tenant_id=$1 AND repository=$2', [
      tenant,
      repository,
      parsed.data.items,
    ]);
    await audit(tx, user, tenant, 'inventory.classified', repository);
    return { classified: ids.length };
  });
}
