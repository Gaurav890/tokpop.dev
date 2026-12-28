import type { PoolClient } from 'pg';
import { getDatabase } from './client';
import { freshSession, type GitHubSession } from '../lib/auth';
import { recordErasure } from '../lib/erasure-journal';
import { reject } from '../lib/staged-api';
import { randomToken, sha256 } from '../lib/crypto';

type Capability = 'decisions:read' | 'decisions:create' | 'decisions:bind';
type Binding = { tenant: string; repository: string; capability: Capability };
export const unavailable = () => new Error('Resource unavailable.');

export async function context(client: PoolClient, tenant: string, purpose: 'normal' | 'offboarding' = 'normal') {
  if (!tenant) throw unavailable();
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,69))',[tenant]);
  await client.query("SELECT set_config('tokpop.tenant',$1,true),set_config('tokpop.coverage',$2,true)", [tenant, process.env.TOKPOP_COVERAGE === '1' || process.env.TOKPOP_RUN_PROOF === '1' ? '1' : '0']);
  if (purpose==='normal' && (await client.query('SELECT 1 FROM tenant_closures WHERE tenant_id=$1',[tenant])).rowCount)
    reject(404,'INACCESSIBLE');
}
function roleAllows(role: string, capability: Capability) {
  if (['owner', 'editor', 'reviewer', 'member'].includes(role)) return true;
  return role === 'viewer' && capability === 'decisions:read';
}
export async function audit(client: PoolClient, user: GitHubSession, tenant: string, action: string, resource: string) {
  await client.query(
    'INSERT INTO audit_events(tenant_id,actor_id,account_generation,action,resource_id) VALUES($1,$2,$3,$4,$5)',
    [tenant, user.userId, user.generation, action, resource],
  );
}

/** Called only after the installation owner has independently verified repository access. */
export async function issueDecisionGrant(user: GitHubSession, binding: Binding, expiresAt: Date) {
  if (
    !user.generation ||
    user.exp <= Date.now() / 1000 ||
    !binding.repository ||
    !(expiresAt.getTime() > Date.now()) ||
    expiresAt.getTime() > Date.now() + 30 * 86400000
  )
    throw unavailable();
  return getDatabase().transaction(async (client) => {
    await context(client, binding.tenant);
    const member = await client.query(
      `SELECT m.role,r.installation_generation FROM memberships m JOIN repository_access r
      USING(tenant_id,user_id,account_generation) WHERE r.tenant_id=$1 AND r.user_id=$2 AND r.account_generation=$3
      AND r.repository=$4 AND r.expires_at>now() AND (r.access_level='write' OR $5='decisions:read') FOR SHARE OF m,r`,
      [binding.tenant, user.userId, user.generation, binding.repository, binding.capability],
    );
    if (!roleAllows(member.rows[0]?.role, binding.capability)) throw unavailable();
    const token = randomToken();
    const { rows } = await client.query(
      `INSERT INTO tenant_grants(tenant_id,user_id,account_generation,audience,repository,capability,token_hash,expires_at,installation_generation)
      VALUES($1,$2,$3,'decision-client',$4,$5,$6,$7,$8) RETURNING id`,
      [
        binding.tenant,
        user.userId,
        user.generation,
        binding.repository,
        binding.capability,
        await sha256(token),
        expiresAt,
        member.rows[0].installation_generation,
      ],
    );
    await audit(client, user, binding.tenant, 'grant.issued', rows[0].id);
    return { id: rows[0].id as string, token };
  });
}

/** The caller supplies a server-verified binding. Authorization and the action share the transaction. */
export async function withDecisionGrant<T>(
  token: string,
  binding: Binding,
  action: (tx: PoolClient, userId: string) => Promise<T>,
) {
  return getDatabase().transaction(async (client) => {
    await context(client, binding.tenant);
    const { rows } = await client.query(
      `SELECT m.role,g.user_id FROM tenant_grants g JOIN memberships m USING(tenant_id,user_id,account_generation)
      JOIN repository_access r ON r.tenant_id=g.tenant_id AND r.user_id=g.user_id AND r.account_generation=g.account_generation
      AND r.repository=g.repository AND r.installation_generation=g.installation_generation
      WHERE r.expires_at>now() AND (r.access_level='write' OR g.capability='decisions:read') AND g.tenant_id=$1 AND g.token_hash=$2 AND g.audience='decision-client' AND g.repository=$3 AND g.capability=$4
      AND g.revoked_at IS NULL AND g.expires_at>now() FOR SHARE OF g,m,r`,
      [binding.tenant, await sha256(token), binding.repository, binding.capability],
    );
    if (!roleAllows(rows[0]?.role, binding.capability)) throw unavailable();
    return action(client, rows[0].user_id);
  });
}

export async function revokeDecisionGrant(user: GitHubSession, tenant: string, id: string) {
  if (!user.generation || user.exp <= Date.now() / 1000) throw unavailable();
  return getDatabase().transaction(async (client) => {
    await context(client, tenant);
    const { rowCount } = await client.query(
      `UPDATE tenant_grants SET revoked_at=now(),revision=revision+1
      WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND account_generation=$4 AND revoked_at IS NULL`,
      [tenant, id, user.userId, user.generation],
    );
    if (rowCount) await audit(client, user, tenant, 'grant.revoked', id);
    return !!rowCount;
  });
}

/** Provisioning supplies a verified organization ID after checking installer rights. */
export async function createOrganization(user: GitHubSession, verifiedOrganization: string) {
  if (!freshSession(user)) throw unavailable();
  return getDatabase().transaction(async (client) => {
    await context(client, verifiedOrganization);
    await client.query('INSERT INTO organizations(tenant_id) VALUES($1)', [verifiedOrganization]);
    await client.query(
      "INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES($1,$2,$3,'owner')",
      [verifiedOrganization, user.userId, user.generation],
    );
    await audit(client, user, verifiedOrganization, 'organization.created', verifiedOrganization);
  });
}

export async function deletePersonalAccount(user: GitHubSession) {
  if (!freshSession(user)) return 'reauthenticate';
  return getDatabase().transaction(async (client) => {
    const account = await client.query('SELECT id FROM users WHERE id=$1 AND account_generation=$2 FOR UPDATE', [
      user.userId,
      user.generation,
    ]);
    if (!account.rowCount) return 'reauthenticate';
    await client.query("SELECT set_config('tokpop.account',$1,true)", [user.userId]);
    const { rows } = await client.query(
      'SELECT tenant_id,role FROM memberships WHERE user_id=$1 AND account_generation=$2 ORDER BY tenant_id',
      [user.userId, user.generation],
    );
    for (const membership of rows) {
      await context(client, membership.tenant_id,'offboarding');
      await client.query('SELECT tenant_id FROM organizations WHERE tenant_id=$1 FOR UPDATE', [
        membership.tenant_id,
      ]);
      if (membership.role === 'owner') {
        const owners = await client.query(
          "SELECT 1 FROM memberships WHERE tenant_id=$1 AND role='owner' AND user_id<>$2 LIMIT 1",
          [membership.tenant_id, user.userId],
        );
        if (!owners.rowCount) return 'transfer';
      }
    }
    for (const membership of rows) {
      await context(client, membership.tenant_id,'offboarding');
      await client.query('DELETE FROM privacy_exports WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3',[membership.tenant_id,user.userId,user.generation]);
      await audit(client, user, membership.tenant_id, 'membership.removed', user.userId);
    }
    if (process.env.TOKPOP_PRIVACY_OPS==='1') recordErasure({kind:'account',user:user.userId,account:user.generation!});
    await client.query('DELETE FROM users WHERE id=$1 AND account_generation=$2', [user.userId, user.generation]);
    return 'deleted';
  });
}
