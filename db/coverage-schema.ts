import {
  bigint,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { installedRepositories } from './installation-schema';
import { landedChanges } from './reconciliation-schema';
import { tenantPolicy } from './tenant-schema';
const scope = () => ({
  tenant: text('tenant_id').notNull(),
  repository: text('repository').notNull(),
  generation: integer('generation').notNull(),
});
const time = (name: string) => timestamp(name, { withTimezone: true });
export const coverageProposals = pgTable(
  'coverage_proposals',
  {
    ...scope(),
    pr: integer('pr').notNull(),
    importer: text('importer').notNull(),
    name: text('name').notNull(),
    first: time('first_seen_at').notNull(),
    failed: time('failed_at'),
    fixed: time('fixed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.pr, t.importer, t.name] }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
export const coverageRules = pgTable(
  'coverage_rules',
  {
    ...scope(),
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    at: time('observed_at').notNull(),
    checked: time('checked_at'),
    rule: jsonb('rule'),
    canaries: jsonb('canaries'),
  },
  (t) => [
    index('coverage_rule_time').on(t.tenant, t.repository, t.generation, t.at),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
export const coverageBaselines = pgTable(
  'coverage_baselines',
  {
    ...scope(),
    minutes: integer('minutes').notNull(),
    count: integer('sample_count').notNull(),
    actor: text('actor').notNull(),
    at: time('recorded_at').defaultNow().notNull(),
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
export const coverageReviews = pgTable(
  'coverage_reviews',
  {
    ...scope(),
    epoch: integer('epoch').notNull(),
    oid: text('landed_oid').notNull(),
    importer: text('importer').notNull(),
    name: text('name').notNull(),
    minutes: integer('minutes').notNull(),
    actor: text('actor').notNull(),
    at: time('recorded_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({
      name: 'coverage_review_pk',
      columns: [t.tenant, t.repository, t.generation, t.epoch, t.oid, t.importer, t.name],
    }),
    foreignKey({
      columns: [t.tenant, t.repository, t.generation, t.epoch, t.oid],
      foreignColumns: [
        landedChanges.tenant,
        landedChanges.repository,
        landedChanges.generation,
        landedChanges.epoch,
        landedChanges.oid,
      ],
    }),
    tenantPolicy(),
  ],
);
