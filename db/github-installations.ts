import { getDatabase } from './client';
import { audit, context } from './tenant-authority';
import { freshSession, type GitHubSession } from '../lib/auth';
import { randomToken, sha256 } from '../lib/crypto';
import { appSettings, providerId, verifyInstallation } from '../lib/staging-github';
import { reject } from '../lib/staged-api';
import { installationFixture } from '../lib/staging-fixture.mjs';
import type { PoolClient } from 'pg';

const installState = /^([1-9]\d{0,15})\.[A-Za-z0-9_-]{43}(?:\.([1-9]\d{0,15})\.([1-9]\d{0,9}))?$/;

async function activeEnrollment(tx: PoolClient, tenant: string, repository: string, app: string) {
  const { rows } = await tx.query<{ installation: string; epoch: number }>(
    `SELECT i.installation, coalesce(r.enrollment_epoch, r.generation) AS epoch
     FROM installed_repositories r JOIN app_installations i USING (tenant_id, installation, generation)
     WHERE r.tenant_id=$1 AND r.repository=$2 AND i.app=$3 AND i.state='active'`,
    [tenant, repository, app],
  );
  return rows[0];
}

async function owner(tx: PoolClient, tenant: string, user: GitHubSession) {
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  await context(tx, tenant);
  const { rows } = await tx.query(
    `SELECT u.github_id FROM memberships m JOIN users u ON u.id=m.user_id AND u.account_generation=m.account_generation
    WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.account_generation=$3 AND m.role='owner' FOR SHARE OF u,m`,
    [tenant, user.userId, user.generation],
  );
  if (!rows.length) reject(404, 'UNAVAILABLE');
  const fixture = installationFixture();
  if (fixture && (fixture.organization !== tenant || fixture.owner !== rows[0].github_id))
    reject(404, 'UNAVAILABLE');
  return rows[0].github_id;
}
export async function startInstall(user: GitHubSession, tenant: string, repository: string, target: string) {
  providerId(tenant);
  providerId(repository);
  const fixture = installationFixture();
  if (fixture && fixture.repository !== repository) reject(404, 'UNAVAILABLE');
  if (
    typeof target !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(target) ||
    target.includes('..')
  )
    reject(422, 'INVALID_TARGET');
  const { appId, origin, slug } = appSettings();
  return getDatabase().transaction(async (tx) => {
    await owner(tx, tenant, user);
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,18))', [
      JSON.stringify([tenant, user.userId, repository]),
    ]);
    const enrolled = await activeEnrollment(tx, tenant, repository, appId);
    let state = tenant + '.' + randomToken();
    let url = new URL('https://github.com/apps/' + slug + '/installations/new');
    if (enrolled) {
      // GitHub redirects existing installs to settings. User authorization returns a code and state.
      const clientId = process.env.TOKPOP_APP_CLIENT_ID;
      if (!clientId) reject(503, 'APP_CONFIGURATION');
      url = new URL('https://github.com/login/oauth/authorize');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', origin + '/api/v2/installations/callback');
      state += '.' + enrolled.installation + '.' + enrolled.epoch;
    }
    await tx.query(
      'DELETE FROM install_states WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 AND repository=$4',
      [tenant, user.userId, user.generation, repository],
    );
    await tx.query(
      `INSERT INTO install_states(tenant_id,state_hash,user_id,account_generation,repository,target,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')`,
      [tenant, await sha256(state), user.userId, user.generation, repository, target],
    );
    url.searchParams.set('state', state);
    return url.href;
  });
}
export async function finishInstall(
  user: GitHubSession,
  state: string,
  callbackInstallation: string,
  code: string,
  verify = verifyInstallation,
) {
  const match = installState.exec(state);
  if (!match || !code || code.length > 512) reject(403, 'INVALID_CALLBACK');
  const [, tenant, expectedInstallation, expectedEpoch] = match;
  if (expectedInstallation && callbackInstallation && callbackInstallation !== expectedInstallation)
    reject(403, 'INVALID_CALLBACK');
  const installation = providerId(expectedInstallation ?? callbackInstallation);
  const { appId } = appSettings();
  // Consume state before contacting the provider. A failed verification requires a fresh attempt.
  const pending = await getDatabase().transaction(async (tx) => {
    await owner(tx, tenant, user);
    const { rows } = await tx.query(
      `DELETE FROM install_states WHERE tenant_id=$1 AND state_hash=$2 AND user_id=$3
      AND account_generation=$4 AND expires_at>now() RETURNING repository,target`,
      [tenant, await sha256(state), user.userId, user.generation],
    );
    if (!rows.length) reject(403, 'INVALID_CALLBACK');
    const fixture = installationFixture();
    if (fixture && rows[0].repository !== fixture.repository) reject(403, 'INVALID_CALLBACK');
    return rows[0];
  });
  return getDatabase().transaction(async (tx) => {
    const github = await owner(tx, tenant, user);
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,15))', [installation]);
    if (expectedInstallation) {
      const current = await activeEnrollment(tx, tenant, pending.repository, appId);
      if (current?.installation !== expectedInstallation || String(current.epoch) !== expectedEpoch)
        reject(409, 'INSTALLATION_CHANGED');
    }
    const proof = await verify(code, installation, pending.repository);
    if (
      proof.app !== appId ||
      proof.githubUser !== github ||
      proof.installation !== installation ||
      proof.repository !== pending.repository ||
      proof.owner !== tenant
    )
      reject(403, 'INSTALLATION_UNVERIFIED');
    if(process.env.TOKPOP_BILLING_TEST==='1'){
      await tx.query('SELECT tenant_id FROM organizations WHERE tenant_id=$1 FOR UPDATE',[tenant]);
      const {currentPlan}=await import('./billing-protection');
      if(await currentPlan(tx,tenant)==='free' && (await tx.query(`SELECT 1 FROM installed_repositories r JOIN app_installations i USING(tenant_id,installation,generation)
        WHERE r.tenant_id=$1 AND r.repository<>$2 AND i.state='active' LIMIT 1`,[tenant,pending.repository])).rowCount) reject(409,'PREVIEW_CAPACITY');
    }
    await tx.query('INSERT INTO installation_routes VALUES($1,$2) ON CONFLICT DO NOTHING', [
      installation,
      tenant,
    ]);
    const route = await tx.query('SELECT tenant_id FROM installation_routes WHERE installation=$1', [
      installation,
    ]);
    if (route.rows[0]?.tenant_id !== tenant) reject(404, 'UNAVAILABLE');
    const { rows } = await tx.query(
      `INSERT INTO app_installations(tenant_id,installation,app,generation,state) VALUES($1,$2,$3,1,'active')
      ON CONFLICT(tenant_id,installation) DO UPDATE SET state='active',verified_at=CASE WHEN app_installations.state='active' THEN app_installations.verified_at ELSE now() END
      WHERE app_installations.app=excluded.app AND app_installations.state<>'deleted' RETURNING generation`,
      [tenant, installation, appId],
    );
    if (!rows.length) reject(403, 'INSTALLATION_UNVERIFIED');
    const generation = rows[0].generation;
    const bound = await tx.query(
      `INSERT INTO installed_repositories VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,repository)
      DO UPDATE SET installation=excluded.installation,generation=excluded.generation,target=excluded.target
      WHERE installed_repositories.installation=excluded.installation OR EXISTS (SELECT 1 FROM app_installations old
        WHERE old.tenant_id=installed_repositories.tenant_id AND old.installation=installed_repositories.installation AND old.state='deleted')`,
      [tenant, pending.repository, installation, generation, pending.target],
    );
    if (!bound.rowCount) reject(409, 'REPOSITORY_BOUND');
    await tx.query(
      `INSERT INTO repository_access VALUES($1,$2,$3,$4,$5,'write',now()+interval '15 minutes')
      ON CONFLICT(tenant_id,user_id,account_generation,repository) DO UPDATE SET installation_generation=excluded.installation_generation,
      access_level=excluded.access_level,expires_at=excluded.expires_at`,
      [tenant, user.userId, user.generation, pending.repository, generation],
    );
    await audit(tx, user, tenant, 'installation.verified', installation);
    return { repository: pending.repository, generation };
  });
}

export async function abandonInstall(user: GitHubSession, state: string) {
  const match = installState.exec(state);
  if (!match) return;
  const [, tenant] = match;
  await getDatabase().transaction(async (tx) => {
    await owner(tx, tenant, user);
    await tx.query(
      'DELETE FROM install_states WHERE tenant_id=$1 AND state_hash=$2 AND user_id=$3 AND account_generation=$4',
      [tenant, await sha256(state), user.userId, user.generation],
    );
  });
}
