import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { repositoryAccess, tenantPolicy } from './tenant-schema';
import { installedRepositories } from './installation-schema';
import { effortRuns } from './run-schema';

const tenant = () => text('tenant_id').notNull();
const repository = () => text('repository').notNull();
const time = (name: string) => timestamp(name, { withTimezone: true }).notNull();
export const receiptGrants = pgTable(
  'receipt_cost_grants',
  {
    tenant: tenant(),
    repository: repository(),
    user: text('user_id').notNull(),
    account: uuid('account_generation').notNull(),
    membership: uuid('membership_epoch').notNull(),
    installation: text('installation').notNull(),
    epoch: integer('repository_epoch').notNull(),
    expires: time('expires_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.user] }),
    foreignKey({
      columns: [t.tenant, t.user, t.account, t.repository],
      foreignColumns: [
        repositoryAccess.tenant,
        repositoryAccess.user,
        repositoryAccess.generation,
        repositoryAccess.repository,
      ],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
export const costCohorts = pgTable(
  'cost_cohorts',
  {
    tenant: tenant(),
    id: uuid('id').notNull().defaultRandom(),
    repository: repository(),
    epoch: integer('repository_epoch').notNull(),
    definition: jsonb('definition').notNull(),
    digest: text('digest').notNull(),
    starts: time('starts_at'),
    ends: time('ends_at'),
    registered: time('registered_at').defaultNow(),
    enrolled: integer('enrolled').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    unique().on(t.tenant, t.repository, t.digest),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }).onDelete('cascade'),
    index('cost_cohort_start_window').on(t.tenant, t.repository, t.starts, t.ends),
    tenantPolicy(),
  ],
);
export const cohortStarts = pgTable(
  'cohort_starts',
  {
    tenant: tenant(),
    cohort: uuid('cohort_id').notNull(),
    run: uuid('run_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.cohort, t.run] }),
    foreignKey({
      columns: [t.tenant, t.cohort],
      foreignColumns: [costCohorts.tenant, costCohorts.id],
    }).onDelete('cascade'),
    foreignKey({ columns: [t.tenant, t.run], foreignColumns: [effortRuns.tenant, effortRuns.run] }).onDelete(
      'cascade',
    ),
    tenantPolicy(),
  ],
);
