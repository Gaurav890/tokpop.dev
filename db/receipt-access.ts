import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { member } from './repository-setup';
import { context, audit } from './tenant-authority';
import { billingState, type Account } from '../lib/billing';
import { type GitHubSession } from '../lib/auth';
import { reject, staged } from '../lib/staged-api';

export async function receiptMember(tx: PoolClient, u: GitHubSession, tenant: string) {
  if (!u.generation || u.exp * 1000 <= Date.now()) reject(401, 'REAUTHENTICATE');
  if (!/^[1-9]\d{0,15}$/.test(tenant)) reject(404, 'INACCESSIBLE');
  await context(tx, tenant);
  const row = (
    await tx.query(
      'SELECT role,membership_epoch FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 FOR SHARE',
      [tenant, u.userId, u.generation],
    )
  ).rows[0];
  if (!row) reject(404, 'INACCESSIBLE');
  return row;
}
export async function teamFinance(tx: PoolClient, tenant: string) {
  const account = (
    await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR SHARE', [tenant])
  ).rows[0];
  return (
    !!account &&
    account.plan === 'team' &&
    ['active', 'canceling'].includes(billingState(account, Date.now()))
  );
}
export async function costAccess(tx: PoolClient, tenant: string, repository: string, u: GitHubSession) {
  const row = await tx.query(
    `SELECT 1 FROM receipt_cost_grants g JOIN memberships m USING(tenant_id,user_id,account_generation,membership_epoch)
    JOIN installed_repositories r USING(tenant_id,repository,installation)
    JOIN app_installations i USING(tenant_id,installation,generation)
    JOIN repository_access a USING(tenant_id,repository,user_id,account_generation)
    WHERE g.tenant_id=$1 AND g.repository=$2 AND g.user_id=$3 AND g.account_generation=$4 AND i.state='active'
    AND coalesce(r.enrollment_epoch,r.generation)=g.repository_epoch AND a.installation_generation=r.generation
    AND least(g.expires_at,a.expires_at)>clock_timestamp() FOR SHARE OF g,m,r,i,a`,
    [tenant, repository, u.userId, u.generation],
  );
  return !!row.rowCount;
}
export const costPermission = z.strictObject({
  op: z.enum(['grant', 'revoke']),
  repository: z.string().regex(/^[1-9]\d{0,15}$/),
  user: z.string().min(1).max(180),
});
export async function changeCostAccess(
  u: GitHubSession,
  tenant: string,
  cmd: z.infer<typeof costPermission>,
) {
  staged('RUN_RECEIPTS');
  return getDatabase().transaction(async (tx) => {
    const actor = await member(tx, u, tenant, cmd.repository, true);
    if (actor.role !== 'owner') reject(403, 'OWNER_REQUIRED');
    if (cmd.op === 'revoke')
      await tx.query('DELETE FROM receipt_cost_grants WHERE tenant_id=$1 AND repository=$2 AND user_id=$3', [
        tenant,
        cmd.repository,
        cmd.user,
      ]);
    else {
      const row = await tx.query(
        `INSERT INTO receipt_cost_grants(tenant_id,repository,user_id,account_generation,membership_epoch,installation,repository_epoch,expires_at)
        SELECT a.tenant_id,a.repository,a.user_id,a.account_generation,m.membership_epoch,$4,$5,least(a.expires_at,now()+interval '30 days') FROM repository_access a JOIN memberships m USING(tenant_id,user_id,account_generation)
        WHERE a.tenant_id=$1 AND a.repository=$2 AND a.user_id=$3 AND a.installation_generation=$6 AND a.expires_at>now() AND m.role<>'billing'
        ON CONFLICT(tenant_id,repository,user_id) DO UPDATE SET account_generation=excluded.account_generation,membership_epoch=excluded.membership_epoch,installation=excluded.installation,repository_epoch=excluded.repository_epoch,expires_at=excluded.expires_at`,
        [tenant, cmd.repository, cmd.user, actor.installation, actor.repository_epoch, actor.generation],
      );
      if (!row.rowCount) reject(404, 'INACCESSIBLE');
    }
    await audit(tx, u, tenant, 'receipt.cost_' + cmd.op, cmd.repository + '/' + cmd.user);
    return { state: cmd.op === 'grant' ? 'granted' : 'revoked' };
  });
}
