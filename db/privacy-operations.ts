import { z } from 'zod';
import { getDatabase } from './client';
import { audit, context } from './tenant-authority';
import { applyErasure } from './erasure';
import { recordErasure } from '../lib/erasure-journal';
import { randomToken, sha256 } from '../lib/crypto';
import { freshSession, type GitHubSession } from '../lib/auth';
import { reject, staged } from '../lib/staged-api';
import { providerId } from '../lib/staging-github';
const categories = z.enum(['audit', 'decisions', 'runs', 'invoices']);
const commands = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('export') }),
  z.strictObject({
    op: z.literal('download'),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    category: categories,
    after: z.string().max(180).default(''),
  }),
  z.strictObject({ op: z.literal('remove_member'), user: z.string().min(1).max(180), membership: z.uuid() }),
  z.strictObject({ op: z.literal('close'), confirm: z.literal('close_workspace') }),
]);
export async function privacyOperation(user: GitHubSession, tenant: string, raw: unknown) {
  staged('PRIVACY_OPS');
  providerId(tenant);
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  const parsed = commands.safeParse(raw);
  if (!parsed.success) reject(422, 'INVALID_PRIVACY_COMMAND');
  const cmd = parsed.data;
  return getDatabase().transaction(async (tx) => {
    if (['close', 'remove_member'].includes(cmd.op))
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,69))', [tenant]);
    await context(tx, tenant);
    const m = (
      await tx.query(
        'SELECT role,membership_epoch FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 FOR SHARE',
        [tenant, user.userId, user.generation],
      )
    ).rows[0];
    if (!m) reject(404, 'INACCESSIBLE');
    if (cmd.op === 'export') {
      const token = randomToken();
      const row = (
        await tx.query(
          "INSERT INTO privacy_exports(tenant_id,token_hash,user_id,account_generation,membership_epoch,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '10 minutes') RETURNING expires_at",
          [tenant, await sha256(token), user.userId, user.generation, m.membership_epoch],
        )
      ).rows[0];
      await audit(tx, user, tenant, 'privacy.export_requested', m.membership_epoch);
      return {
        token,
        expiresAt: row.expires_at,
        categories: m.role === 'billing' ? ['invoices'] : m.role === 'owner' ? categories.options : ['runs'],
      };
    }
    if (cmd.op === 'download') {
      if (
        !(
          await tx.query(
            'SELECT 1 FROM privacy_exports WHERE tenant_id=$1 AND token_hash=$2 AND user_id=$3 AND account_generation=$4 AND membership_epoch=$5 AND expires_at>now()',
            [tenant, await sha256(cmd.token), user.userId, user.generation, m.membership_epoch],
          )
        ).rowCount
      )
        reject(404, 'INACCESSIBLE');
      if (
        cmd.category === 'invoices'
          ? !['owner', 'billing'].includes(m.role)
          : m.role === 'billing' || (cmd.category !== 'runs' && m.role !== 'owner')
      )
        reject(403, 'EXPORT_SCOPE');
      const { historyDays } = await import('./billing-protection');
      const days = await historyDays(tx, tenant);
      const select = {
        invoices:
          'SELECT invoice_id AS cursor,currency,paid_minor,refunded_minor,disputed,status,issued_at FROM billing_receipts WHERE tenant_id=$1',
        audit: 'SELECT id::text AS cursor,action,created_at FROM audit_events WHERE tenant_id=$1',
        decisions: `SELECT d.decision AS cursor,d.repository,d.created_at FROM decision_records d WHERE d.tenant_id=$1 AND d.created_at>now()-$5*interval '1 day' AND EXISTS
          (SELECT 1 FROM repository_access r JOIN installed_repositories ir USING(tenant_id,repository) JOIN app_installations i USING(tenant_id,installation,generation)
           WHERE r.tenant_id=d.tenant_id AND r.repository=d.repository AND r.user_id=$3 AND r.account_generation=$4 AND r.expires_at>now() AND r.installation_generation=i.generation AND i.state='active')`,
        runs: `SELECT r.run_id::text AS cursor,r.repository,r.state,r.started_at,r.expires_at FROM effort_runs r JOIN meter_grants g USING(tenant_id,run_id)
          WHERE r.tenant_id=$1 AND r.owner=$3 AND r.account_generation=$4 AND r.deleted_at IS NULL AND r.expires_at>now() AND r.started_at>now()-$5*interval '1 day' AND g.revoked_at IS NULL
          AND EXISTS (SELECT 1 FROM repository_access a JOIN installed_repositories ir USING(tenant_id,repository) JOIN app_installations i USING(tenant_id,installation,generation)
            WHERE a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.user_id=$3 AND a.account_generation=$4 AND a.expires_at>now() AND i.state='active' AND a.installation_generation=i.generation AND i.installation=r.installation AND i.generation=r.installation_generation)`,
      }[cmd.category];
      const args = ['decisions', 'runs'].includes(cmd.category)
        ? [tenant, cmd.after, user.userId, user.generation, days]
        : [tenant, cmd.after];
      const rows = (
        await tx.query('SELECT * FROM (' + select + ') t WHERE cursor>$2 ORDER BY cursor LIMIT 101', args)
      ).rows;
      return {
        category: cmd.category,
        rows: rows.slice(0, 100),
        next: rows.length > 100 ? rows[99].cursor : null,
      };
    }
    if (m.role !== 'owner') reject(403, 'OWNER_REQUIRED');
    if (cmd.op === 'close') {
      await applyErasure(tx, recordErasure({ kind: 'workspace', tenant }));
      await audit(tx, user, tenant, 'privacy.closure_requested', tenant);
      return { state: 'closed', purgeWithinDays: 30 };
    }
    const target = (
      await tx.query(
        'SELECT role,account_generation FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND membership_epoch=$3 FOR UPDATE',
        [tenant, cmd.user, cmd.membership],
      )
    ).rows[0];
    if (!target) reject(404, 'INACCESSIBLE');
    if (
      target.role === 'owner' &&
      !(
        await tx.query("SELECT 1 FROM memberships WHERE tenant_id=$1 AND role='owner' AND user_id<>$2", [
          tenant,
          cmd.user,
        ])
      ).rowCount
    )
      reject(409, 'TRANSFER_OWNERSHIP');
    await applyErasure(
      tx,
      recordErasure({
        kind: 'member',
        tenant,
        user: cmd.user,
        account: target.account_generation,
        membership: cmd.membership,
      }),
    );
    await audit(tx, user, tenant, 'membership.removed', cmd.user);
    return { removed: true };
  });
}
