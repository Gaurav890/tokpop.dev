import { getDatabase } from './client';
import { context, audit } from './tenant-authority';
import { freshSession, type GitHubSession } from '../lib/auth';
import { reject } from '../lib/staged-api';
import { rateCatalog, catalogDigest } from '../packages/usage-core/src/rates';
import { id } from '../packages/decision-contracts/src/shared';
import { z } from 'zod';
const update = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('approve'), catalog: rateCatalog }),
  z.strictObject({ op: z.literal('retire'), revision: id }),
]);
export async function workspaceRates(user: GitHubSession, tenant: string, command?: unknown) {
  if (!user.generation || user.exp * 1000 <= Date.now() || (command !== undefined && !freshSession(user)))
    reject(401, 'REAUTHENTICATE');
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    const m = await tx.query(
      'SELECT role FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 FOR SHARE',
      [tenant, user.userId, user.generation],
    );
    if (!m.rowCount) reject(404, 'INACCESSIBLE');
    if (!['owner', 'billing'].includes(m.rows[0].role)) reject(403, 'RATE_ACCESS_REQUIRED');
    if (command === undefined)
      return {
        catalogs: (
          await tx.query(
            'SELECT revision,digest,catalog,approved_at,retired_at FROM meter_rate_catalogs WHERE tenant_id=$1 ORDER BY approved_at DESC LIMIT 100',
            [tenant],
          )
        ).rows,
      };
    const parsed = update.safeParse(command);
    if (!parsed.success) reject(422, 'INVALID_RATE_CATALOG');
    const value = parsed.data;
    if (value.op === 'retire') {
      const row = await tx.query(
        'UPDATE meter_rate_catalogs SET retired_at=COALESCE(retired_at,now()) WHERE tenant_id=$1 AND revision=$2 AND retired_at IS NULL RETURNING revision',
        [tenant, value.revision],
      );
      if (row.rowCount) await audit(tx, user, tenant, 'rate.retired', value.revision);
      else if (
        !(
          await tx.query('SELECT 1 FROM meter_rate_catalogs WHERE tenant_id=$1 AND revision=$2', [
            tenant,
            value.revision,
          ])
        ).rowCount
      )
        reject(404, 'INACCESSIBLE');
      return { revision: value.revision, retired: true };
    }
    const c = value.catalog;
    if (c.tenant !== tenant || c.basis !== 'customer_estimate') reject(403, 'RATE_SCOPE_MISMATCH');
    const digest = catalogDigest(c);
    const row = await tx.query(
      'INSERT INTO meter_rate_catalogs(tenant_id,revision,digest,catalog,approved_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [tenant, c.revision, digest, c, user.userId],
    );
    if (row.rowCount) await audit(tx, user, tenant, 'rate.approved', c.revision);
    else {
      const existing = (
        await tx.query(
          'SELECT digest,retired_at FROM meter_rate_catalogs WHERE tenant_id=$1 AND revision=$2',
          [tenant, c.revision],
        )
      ).rows[0];
      if (existing.digest !== digest || existing.retired_at) reject(409, 'RATE_REVISION_CONFLICT');
    }
    return { revision: c.revision, digest };
  });
}
