import { randomUUID, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { context, audit } from './tenant-authority';
import { getDatabase } from './client';
import { hash } from '../lib/decision-catalog';
import { freshSession, type GitHubSession } from '../lib/auth';
import { reject } from '../lib/staged-api';
import { decisionRepository } from '../lib/staging-github';
import type { Authority } from '../lib/decision-proof';
export const numericId = z.string().regex(/^[1-9][0-9]{0,15}$/);
export const repoName = z
  .string()
  .max(155)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[\w.-]+$/);
export const linkSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const confirmBody = z.strictObject({
  tenant: numericId,
  repository: numericId,
  code: z.string().regex(/^[A-F0-9]{12}$/),
  access: z.enum(['read', 'create', 'bind', 'write']),
});
export async function budget(tx: PoolClient, key: string, limit: number) {
  const minute = Math.floor(Date.now() / 60000);
  await tx.query('DELETE FROM decision_rate_windows WHERE minute<$1', [minute - 1]);
  const { rows } = await tx.query(
    `INSERT INTO decision_rate_windows(key,minute,used) VALUES($1,$2,1) ON CONFLICT(key) DO UPDATE SET minute=excluded.minute,
    used=CASE WHEN decision_rate_windows.minute=excluded.minute THEN decision_rate_windows.used+1 ELSE 1 END RETURNING used`,
    [hash(key), minute],
  );
  if (rows[0].used > limit) reject(429, 'REQUEST_LIMIT');
}
export async function beginLink(name: string) {
  const id = randomUUID(),
    secret = randomBytes(32).toString('base64url'),
    code = randomBytes(6).toString('hex').toUpperCase();
  await getDatabase().transaction(async (tx) => {
    await tx.query('DELETE FROM decision_challenges WHERE expires_at<now()');
    await tx.query(
      "INSERT INTO decision_challenges(id,repo_name,device_hash,code_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '10 minutes')",
      [id, name, hash(secret), hash(code)],
    );
  });
  return {
    schema: 'link.challenge.v1',
    id,
    device_code: secret,
    user_code: code,
    verification_path: '/api/v2/links/' + id + '/confirm',
    expires_in: 600,
  };
}
const authorityQuery = `SELECT r.repository,r.target,coalesce(r.enrollment_epoch,r.generation) AS repository_epoch,r.rebound_at,i.installation,i.generation,a.access_level,a.expires_at,m.role,u.github_login FROM installed_repositories r
 JOIN app_installations i USING(tenant_id,installation,generation) JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.installation_generation=r.generation
 JOIN memberships m ON m.tenant_id=a.tenant_id AND m.user_id=a.user_id AND m.account_generation=a.account_generation JOIN users u ON u.id=a.user_id AND u.account_generation=a.account_generation
 WHERE r.tenant_id=$1 AND r.repository=$2 AND a.user_id=$3 AND a.account_generation=$4 AND i.state='active' AND a.expires_at>now() FOR SHARE OF r,i,a,m`;
export async function repositoryAccess(
  tx: PoolClient,
  tenant: string,
  repository: string,
  user: string,
  generation: string,
  write: boolean,
) {
  await context(tx, tenant);
  const { rows } = await tx.query(authorityQuery, [tenant, repository, user, generation]);
  const r = rows[0];
  if (!r) reject(404, 'INACCESSIBLE');
  if (
    !['owner', 'editor', 'reviewer', 'member', 'viewer'].includes(r.role) ||
    (write && (r.role === 'viewer' || r.access_level !== 'write'))
  )
    reject(403, 'CAPABILITY_REQUIRED');
  return r;
}
export async function confirmLink(
  id: string,
  user: GitHubSession,
  body: z.infer<typeof confirmBody>,
  connect = decisionRepository,
) {
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  const args = [body.tenant, body.repository, user.userId, user.generation!, body.access !== 'read'] as const;
  const prior = await getDatabase().transaction((tx) => repositoryAccess(tx, ...args));
  const remote = await connect(prior.installation, body.repository);
  return getDatabase().transaction(async (tx) => {
    const r = await repositoryAccess(tx, ...args);
    if (
      remote.owner !== body.tenant ||
      r.generation !== prior.generation ||
      r.installation !== prior.installation
    )
      reject(409, 'INSTALLATION_CHANGED');
    const { rows } = await tx.query(
      `UPDATE decision_challenges SET confirmed_tenant=$2 WHERE id=$1 AND code_hash=$3 AND lower(repo_name)=lower($4)
      AND confirmed_tenant IS NULL AND expires_at>now() RETURNING device_hash`,
      [id, body.tenant, hash(body.code), remote.name],
    );
    if (!rows.length) reject(404, 'INVALID_CHALLENGE');
    await tx.query(
      `INSERT INTO decision_links(tenant_id,id,user_id,account_generation,repository,generation,token_hash,writable,access_mode,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 days')`,
      [
        body.tenant,
        id,
        user.userId,
        user.generation,
        body.repository,
        r.generation,
        'pending',
        body.access !== 'read',
        body.access,
      ],
    );
    await audit(tx, user, body.tenant, 'decision.link_confirmed', id);
    return { confirmed: true };
  });
}
export async function exchangeLink(id: string, secret: string) {
  return getDatabase().transaction(async (tx) => {
    const { rows } = await tx.query(
      'SELECT * FROM decision_challenges WHERE id=$1 AND device_hash=$2 AND expires_at>now() AND NOT exchanged FOR UPDATE',
      [id, hash(secret)],
    );
    if (!rows.length) reject(404, 'INVALID_CHALLENGE');
    if (!rows[0].confirmed_tenant) return { state: 'pending' as const };
    const tenant = rows[0].confirmed_tenant;
    await context(tx, tenant);
    // Rotate the poll secret into a new single-device credential. The poll secret never authorizes a decision.
    const token = randomBytes(32).toString('base64url');
    const link = await tx.query(
      'UPDATE decision_links SET token_hash=$3 WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING repository,access_mode',
      [tenant, id, hash(token)],
    );
    if (!link.rowCount) reject(404, 'INACCESSIBLE');
    await tx.query('UPDATE decision_challenges SET exchanged=true WHERE id=$1', [id]);
    return {
      state: 'linked' as const,
      tenant,
      repository: link.rows[0].repository,
      access: link.rows[0].access_mode,
      token: [tenant, id, token].join('.'),
    };
  });
}
export type LinkToken = { tenant: string; link: string; secret: string };
export function parseToken(header: string | null): LinkToken {
  const value = header?.match(/^Bearer ([1-9]\d{0,15})\.([\da-f-]{36})\.([\w-]{43})$/);
  if (!value || !z.uuid().safeParse(value[2]).success) reject(401, 'UNAUTHENTICATED');
  return { tenant: value[1], link: value[2], secret: value[3] };
}
export type BrowserBinding = { tenant: string; repository: string; user: GitHubSession };
export type Capability = 'read' | 'create' | 'bind';
export async function authorize(
  tx: PoolClient,
  t: LinkToken | BrowserBinding,
  capability: Capability,
): Promise<Authority> {
  if ('user' in t) {
    if (capability !== 'bind') reject(403, 'CAPABILITY_REQUIRED');
    if (!freshSession(t.user)) reject(401, 'REAUTHENTICATE');
    const r = await repositoryAccess(tx, t.tenant, t.repository, t.user.userId, t.user.generation!, true);
    return {
      tenant: t.tenant,
      link: 'browser-' + t.user.generation,
      actor: t.user.userId,
      account: t.user.generation!,
      login: r.github_login,
      repository: r.repository,
      installation: r.installation,
      generation: r.generation,
      target: r.target,
      expiry: new Date(Math.min(+r.expires_at, t.user.exp * 1000)),
    };
  }
  await context(tx, t.tenant);
  const { rows } = await tx.query(
    'SELECT * FROM decision_links WHERE tenant_id=$1 AND id=$2 AND token_hash=$3 AND revoked_at IS NULL AND expires_at>now() FOR SHARE',
    [t.tenant, t.link, hash(t.secret)],
  );
  const l = rows[0];
  if (!l) reject(401, 'UNAUTHENTICATED');
  const write = capability !== 'read';
  if (write && (!l.writable || !['write', capability].includes(l.access_mode)))
    reject(403, 'CAPABILITY_REQUIRED');
  const r = await repositoryAccess(tx, t.tenant, l.repository, l.user_id, l.account_generation, write);
  if (r.generation !== l.generation) reject(409, 'INSTALLATION_CHANGED');
  return {
    tenant: t.tenant,
    link: t.link,
    actor: l.user_id,
    account: l.account_generation,
    login: r.github_login,
    repository: r.repository,
    installation: r.installation,
    generation: r.generation,
    target: r.target,
    expiry: new Date(Math.min(+l.expires_at, +r.expires_at)),
  };
}
export async function revokeLink(tenant: string, id: string, credential: LinkToken | GitHubSession) {
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    if ('secret' in credential) {
      if (credential.tenant !== tenant || credential.link !== id) reject(404, 'INACCESSIBLE');
      const result = await tx.query(
        'UPDATE decision_links SET revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND token_hash=$3',
        [tenant, id, hash(credential.secret)],
      );
      if (!result.rowCount) reject(404, 'INACCESSIBLE');
    } else {
      if (!freshSession(credential)) reject(401, 'REAUTHENTICATE');
      const result = await tx.query(
        `UPDATE decision_links l SET revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND ((user_id=$3 AND account_generation=$4) OR
       EXISTS(SELECT 1 FROM memberships m WHERE m.tenant_id=$1 AND m.user_id=$3 AND m.account_generation=$4 AND m.role='owner'))`,
        [tenant, id, credential.userId, credential.generation],
      );
      if (!result.rowCount) reject(404, 'INACCESSIBLE');
      await audit(tx, credential, tenant, 'decision.link_revoked', id);
    }
    await tx.query(
      'UPDATE meter_transfers SET revoked_at=coalesce(revoked_at,now()) WHERE tenant_id=$1 AND link=$2 AND run_id IS NULL',
      [tenant, id],
    );
    await tx.query('DELETE FROM decision_challenges WHERE id=$1 AND confirmed_tenant=$2', [id, tenant]);
    return { revoked: true };
  });
}
