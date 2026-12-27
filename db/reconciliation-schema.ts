import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import { installedRepositories } from './installation-schema';
import { tenantPolicy } from './tenant-schema';
const time = (s: string) => timestamp(s, { withTimezone: true });
const scope = () => ({
  tenant: text('tenant_id').notNull(),
  repository: text('repository').notNull(),
  generation: integer('generation').notNull(),
});
export const branchCursors = pgTable(
  'branch_cursors',
  {
    ...scope(),
    target: text('target').notNull(),
    oid: text('cursor_oid').notNull(),
    inventory: jsonb('inventory').notNull(),
    epoch: integer('epoch').notNull().default(1),
    phase: text('phase').notNull().default('idle'),
    tip: text('walk_tip'),
    next: text('walk_next'),
    depth: integer('depth').notNull().default(0),
    pending: jsonb('pending'),
    due: time('due_at').notNull().defaultNow(),
    poll: time('heads_checked_at'),
    deliveryCursor: text('delivery_cursor'),
    deliveriesChecked: time('deliveries_checked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation] }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
const foreign = [branchCursors.tenant, branchCursors.repository, branchCursors.generation] as const;
export const branchPath = pgTable(
  'branch_path',
  {
    ...scope(),
    depth: integer('depth').notNull(),
    oid: text('oid').notNull(),
    parent: text('parent_oid').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.depth] }),
    unique().on(t.tenant, t.repository, t.generation, t.oid),
    foreignKey({ columns: [t.tenant, t.repository, t.generation], foreignColumns: [...foreign] }),
    tenantPolicy(),
  ],
);
export const landedChanges = pgTable(
  'landed_changes',
  {
    ...scope(),
    oid: text('landed_oid').notNull(),
    base: text('before_oid').notNull(),
    epoch: integer('epoch').notNull(),
    observed: time('observed_at').notNull().defaultNow(),
    outcome: text('outcome').notNull(),
    record: jsonb('record').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.epoch, t.oid] }),
    foreignKey({ columns: [t.tenant, t.repository, t.generation], foreignColumns: [...foreign] }),
    tenantPolicy(),
  ],
);
export const branchAlerts = pgTable(
  'branch_alerts',
  {
    ...scope(),
    id: text('id').notNull(),
    reason: text('reason').notNull(),
    base: text('before_oid').notNull(),
    head: text('head_oid').notNull(),
    epoch: integer('epoch').notNull(),
    created: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.id] }),
    foreignKey({ columns: [t.tenant, t.repository, t.generation], foreignColumns: [...foreign] }),
    tenantPolicy(),
  ],
);
export const branchOpenHeads = pgTable(
  'branch_open_heads',
  {
    ...scope(),
    pr: integer('pr').notNull(),
    base: text('base_oid').notNull(),
    head: text('head_oid').notNull(),
    pending: boolean('preview_pending').notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.pr] }),
    foreignKey({ columns: [t.tenant, t.repository, t.generation], foreignColumns: [...foreign] }),
    tenantPolicy(),
  ],
);
export const deliveryRepairs = pgTable(
  'delivery_repairs',
  {
    ...scope(),
    guid: text('delivery').notNull(),
    provider: text('provider_id').notNull(),
    attempts: integer('attempts').notNull(),
    requested: time('requested_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.guid] }),
    foreignKey({ columns: [t.tenant, t.repository, t.generation], foreignColumns: [...foreign] }),
    index('delivery_repair_time').on(t.tenant, t.repository, t.requested),
    tenantPolicy(),
  ],
);
