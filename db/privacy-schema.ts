import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { organizations, tenantPolicy } from './tenant-schema';
const time = (name: string) => timestamp(name, { withTimezone: true });
export const closure = pgTable(
  'tenant_closures',
  {
    tenant: text('tenant_id')
      .primaryKey()
      .references(() => organizations.id),
    closed: time('closed_at').notNull(),
    purged: time('purged_at'),
  },
  () => [tenantPolicy()],
);
export const exportGrants = pgTable(
  'privacy_exports',
  {
    tenant: text('tenant_id')
      .notNull()
      .references(() => organizations.id),
    hash: text('token_hash').notNull(),
    user: text('user_id').notNull(),
    account: uuid('account_generation').notNull(),
    membership: uuid('membership_epoch').notNull(),
    expires: time('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.hash] }), tenantPolicy()],
);
export const transferWithdrawals = pgTable(
  'transfer_withdrawals',
  {
    tenant: text('tenant_id').notNull(),
    id: uuid('id').notNull(),
    link: uuid('link').notNull(),
    secret: text('secret_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.id] }), tenantPolicy()],
);
export const runWithdrawals = pgTable(
  'run_withdrawals',
  {
    tenant: text('tenant_id').notNull(),
    device: uuid('device_id').notNull(),
    request: text('request_key').notNull(),
    run: uuid('run_id').notNull(),
    withdrawn: time('withdrawn_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.device, t.request] }), tenantPolicy()],
);
