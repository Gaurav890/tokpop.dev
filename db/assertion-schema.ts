import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenantPolicy } from './tenant-schema';
import { installedRepositories } from './installation-schema';
import { effortRuns } from './run-schema';
const time = (name: string) => timestamp(name, { withTimezone: true });
export const assertionRegistrations = pgTable(
  'assertion_registrations',
  {
    tenant: text('tenant_id').notNull(),
    repository: text('repository').notNull(),
    generation: integer('generation').notNull(),
    target: text('target').notNull(),
    task: text('task').notNull(),
    baseline: text('base_oid').notNull(),
    config: jsonb('config').notNull(),
    actor: text('actor').notNull(),
    at: time('registered_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'assertion_registration_pk',
      columns: [t.tenant, t.repository, t.generation, t.target, t.task],
    }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
export const runAssertions = pgTable(
  'run_assertions',
  {
    tenant: text('tenant_id').notNull(),
    run: uuid('run_id').notNull(),
    repository: text('repository').notNull(),
    epoch: integer('repository_epoch').notNull(),
    target: text('target').notNull(),
    contract: jsonb('snapshot').notNull(),
    proofVersion: integer('proof_version').notNull().default(1),
    anchor: time('anchor_at').notNull(),
    state: text('outcome').notNull().default('pending'),
    reason: text('reason').notNull().default('AWAITING_PROOF'),
    delivery: jsonb('delivery'),
    durability: text('durability').notNull().default('unknown'),
    checked: time('checked_at'),
    due: time('due_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run] }),
    foreignKey({ columns: [t.tenant, t.run], foreignColumns: [effortRuns.tenant, effortRuns.run] }).onDelete(
      'cascade',
    ),
    index('assertion_due').on(t.tenant, t.repository, t.due),
    tenantPolicy(),
  ],
);
export const assertionChecks = pgTable(
  'assertion_checks',
  {
    tenant: text('tenant_id').notNull(),
    run: uuid('run_id').notNull(),
    id: text('provider_id').notNull(),
    head: text('tested_oid').notNull(),
    at: time('concluded_at').notNull(),
    conclusion: text('conclusion').notNull(),
    suite: text('suite').notNull(),
    workflow: text('workflow_run'),
    workflowAttempt: integer('workflow_attempt'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.id] }),
    foreignKey({
      columns: [t.tenant, t.run],
      foreignColumns: [runAssertions.tenant, runAssertions.run],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
