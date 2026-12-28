import type { PoolClient } from 'pg';
import { billingState, plans, type Account } from '../lib/billing';
import type { Enrollment } from '../lib/preview-github';
import { reject, staged } from '../lib/staged-api';
import type { GitHubSession } from '../lib/auth';
import { decisionRepository } from '../lib/staging-github';
import { getDatabase } from './client';
import { member } from './repository-setup';
import { enrollment } from './repository-preview';
import { audit } from './tenant-authority';

export async function currentPlan(tx: PoolClient, tenant: string) {
  const a = (await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR SHARE', [tenant]))
    .rows[0];
  return a && ['active', 'canceling', 'past_due', 'renewal_pending'].includes(billingState(a, Date.now()))
    ? a.plan
    : 'free';
}
export async function historyDays(tx: PoolClient, tenant: string) {
  const plan = await currentPlan(tx, tenant);
  return plan === 'free' ? 14 : plans[plan].historyDays;
}
export async function reserveProtection(tx: PoolClient, e: Enrollment) {
  const a = (
    await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR UPDATE', [e.tenant])
  ).rows[0];
  if (!a && process.env.TOKPOP_BILLING_TEST !== '1') return;
  const old = (
    await tx.query('SELECT * FROM protected_slots WHERE tenant_id=$1 AND repository=$2', [
      e.tenant,
      e.repository,
    ])
  ).rows[0];
  if (old && !old.released_at) {
    if (
      old.generation !== (e.repositoryEpoch ?? e.generation) ||
      old.installation !== e.installation ||
      old.target !== e.target
    )
      reject(409, 'PRIOR_TARGET_REQUIRES_REMOVAL');
    return;
  }
  if (!a || process.env.TOKPOP_BILLING_TEST !== '1' || billingState(a, Date.now()) !== 'active')
    reject(409, 'ACTIVATION_FROZEN');
  const used = (
    await tx.query(
      'SELECT count(*)::int AS n FROM protected_slots WHERE tenant_id=$1 AND released_at IS NULL',
      [e.tenant],
    )
  ).rows[0].n;
  if (used >= plans[a.plan].slots) reject(409, 'REPOSITORY_CAPACITY');
  await tx.query(
    `INSERT INTO protected_slots(tenant_id,repository,installation,target,generation) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(tenant_id,repository) DO UPDATE SET installation=excluded.installation,target=excluded.target,
    generation=excluded.generation,opened_at=now(),released_at=null`,
    [e.tenant, e.repository, e.installation, e.target, e.repositoryEpoch ?? e.generation],
  );
}
export async function serviceEnded(tx: PoolClient, e: Enrollment) {
  const a = (
    await tx.query<Account & { released_at: Date | null; protected_generation: number }>(
      `SELECT a.*,s.released_at,s.generation AS protected_generation FROM billing_accounts a LEFT JOIN protected_slots s
     ON s.tenant_id=a.tenant_id AND s.repository=$2 WHERE a.tenant_id=$1 FOR SHARE OF a`,
      [e.tenant, e.repository],
    )
  ).rows[0];
  return (
    !!a &&
    (a.released_at !== null ||
      a.protected_generation !== (e.repositoryEpoch ?? e.generation) ||
      billingState(a, Date.now()) === 'service_ended')
  );
}
export async function requirePaidPolicy(tx: PoolClient, tenant: string, teamOnly = false) {
  const a = (await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR SHARE', [tenant]))
    .rows[0];
  if (
    (!a && process.env.TOKPOP_BILLING_TEST === '1') ||
    (a &&
      (!['active', 'canceling', 'past_due'].includes(billingState(a, Date.now())) ||
        (teamOnly && a.plan !== 'team')))
  )
    reject(409, 'POLICY_EXPANSION_FROZEN');
}
export async function releaseProtection(
  user: GitHubSession,
  tenant: string,
  repository: string,
  connect = decisionRepository,
) {
  staged('BILLING_TEST');
  return getDatabase().transaction(async (tx) => {
    if ((await member(tx, user, tenant, repository, true)).role !== 'owner') reject(403, 'OWNER_REQUIRED');
    const e = await enrollment(tx, tenant, repository);
    await tx.query('SELECT 1 FROM billing_accounts WHERE tenant_id=$1 FOR UPDATE', [tenant]);
    const slot = (
      await tx.query(
        'SELECT * FROM protected_slots WHERE tenant_id=$1 AND repository=$2 AND released_at IS NULL FOR UPDATE',
        [tenant, repository],
      )
    ).rows[0];
    if (!slot) return { released: true };
    const repo = await connect(e.installation, repository);
    if (repo.owner !== tenant) reject(404, 'INACCESSIBLE');
    const path = encodeURIComponent(slot.target);
    const branch = await repo.read('/branches/' + path);
    if (branch.name !== slot.target || typeof branch.protected !== 'boolean')
      reject(409, 'RULE_REMOVAL_UNVERIFIED');
    if (branch.protected) {
      const classic = await repo.read('/branches/' + path + '/protection');
      const checks = classic.required_status_checks;
      if (
        !classic.url ||
        (checks &&
          (!Array.isArray(checks.contexts) ||
            !Array.isArray(checks.checks) ||
            checks.contexts.includes('Tokpop / admission') ||
            checks.checks.some(
              (c: { context?: string }) => !c.context || c.context === 'Tokpop / admission',
            )))
      )
        reject(409, 'RULE_REMOVAL_UNVERIFIED');
    }
    for (let page = 1; page <= 5; page++) {
      const rules = await repo.read('/rules/branches/' + path + '?per_page=100&page=' + page);
      if (
        !Array.isArray(rules) ||
        rules.some(
          (r) =>
            !r?.type ||
            (r.type === 'required_status_checks' &&
              (!Array.isArray(r.parameters?.required_status_checks) ||
                r.parameters.required_status_checks.some(
                  (c: { context?: string }) => !c.context || c.context === 'Tokpop / admission',
                ))),
        )
      )
        reject(409, 'RULE_REMOVAL_UNVERIFIED');
      if (rules.length < 100) break;
      if (page === 5) reject(409, 'RULE_REMOVAL_UNVERIFIED');
    }
    await tx.query('UPDATE protected_slots SET released_at=now() WHERE tenant_id=$1 AND repository=$2', [
      tenant,
      repository,
    ]);
    await audit(tx, user, tenant, 'billing.slot_released', repository);
    return { released: true };
  });
}
