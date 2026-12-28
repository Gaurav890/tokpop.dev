import {
  boolean,
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { organizations, tenantPolicy } from './tenant-schema';
import { effortRuns } from './run-schema';
const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);
const time = (n: string) => timestamp(n, { withTimezone: true }).notNull();
export const chargeWindows = pgTable(
  'charge_windows',
  {
    tenant: tenant(),
    id: text('window_id').notNull(),
    revision: integer('revision').notNull(),
    account: text('account_scope').notNull(),
    provider: text('provider').notNull(),
    currency: text('currency').notNull(),
    basis: text('basis').notNull(),
    start: time('starts_at'),
    end: time('ends_at'),
    digest: text('digest').notNull(),
    settled: boolean('settled').notNull(),
    sealed: text('sealed').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.id, t.revision] }), tenantPolicy()],
);
export const chargeAdjustments = pgTable(
  'charge_adjustments',
  {
    tenant: tenant(),
    window: text('credit_window').notNull(),
    revision: integer('revision').notNull(),
    source: text('source_window').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.window, t.revision, t.source] }), tenantPolicy()],
);
export const chargeSources = pgTable(
  'charge_line_sources',
  {
    tenant: tenant(),
    id: text('source_line').notNull(),
    window: text('window_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.id] }), tenantPolicy()],
);
// Keep the non-content claim when a run is erased so an ambiguous scope cannot become exclusive.
export const chargeScopeClaims = pgTable(
  'charge_scope_claims',
  {
    tenant: tenant(),
    digest: text('digest').notNull(),
    account: text('account_scope').notNull(),
    scope: text('scope_hash').notNull(),
    kind: text('kind').notNull(),
    start: time('starts_at'),
    end: time('ends_at'),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.digest] }), tenantPolicy()],
);
export const chargeBindings = pgTable(
  'charge_bindings',
  {
    tenant: tenant(),
    digest: text('digest').notNull(),
    account: text('account_scope').notNull(),
    scope: text('scope_hash').notNull(),
    start: time('starts_at'),
    end: time('ends_at'),
    run: uuid('run_id').notNull(),
    attempt: integer('attempt'),
    component: text('component').notNull(),
    complete: boolean('entire_component').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.digest] }),
    foreignKey({ columns: [t.tenant, t.run], foreignColumns: [effortRuns.tenant, effortRuns.run] }).onDelete(
      'cascade',
    ),
    tenantPolicy(),
  ],
);
