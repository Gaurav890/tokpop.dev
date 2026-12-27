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
import { organizations, tenantPolicy } from './tenant-schema';
const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);
const time = (k: string) => timestamp(k, { withTimezone: true });
export const policyDrafts = pgTable(
  'policy_drafts',
  {
    tenant: tenant(),
    id: uuid('id').notNull().defaultRandom(),
    scope: text('scope').notNull(),
    base: text('base_digest').notNull(),
    rules: jsonb('rules').notNull(),
    actor: text('actor').notNull(),
    created: time('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.id] }), tenantPolicy()],
);
export const policyVersions = pgTable(
  'policy_versions',
  {
    tenant: tenant(),
    scope: text('scope').notNull(),
    rev: integer('rev').notNull(),
    rules: jsonb('rules').notNull(),
    digest: text('digest').notNull(),
    parent: text('parent_digest').notNull(),
    actor: text('actor').notNull(),
    effective: time('effective_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.scope, t.rev] }), tenantPolicy()],
);
export const policyHeads = pgTable(
  'policy_heads',
  {
    tenant: tenant(),
    scope: text('scope').notNull(),
    rev: integer('rev').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.scope] }),
    foreignKey({
      columns: [t.tenant, t.scope, t.rev],
      foreignColumns: [policyVersions.tenant, policyVersions.scope, policyVersions.rev],
    }),
    tenantPolicy(),
  ],
);
export const policyEvaluations = pgTable(
  'policy_evaluations',
  {
    tenant: tenant(),
    id: uuid('id').notNull().defaultRandom(),
    repository: text('repository').notNull(),
    state: text('state').notNull(),
    stale: time('stale_at'),
    rechecked: time('rechecked_at'),
    observed: time('observed_at').defaultNow().notNull(),
    simulation: jsonb('simulation_input'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    index('policy_evaluations_scope').on(t.tenant, t.repository, t.state),
    tenantPolicy(),
  ],
);
export const policyRechecks = pgTable(
  'policy_rechecks',
  {
    tenant: tenant(),
    evaluation: uuid('evaluation').notNull(),
    scope: text('scope').notNull(),
    rev: integer('rev').notNull(),
    queued: time('queued_at').notNull().defaultNow(),
    completed: time('completed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.evaluation, t.scope, t.rev] }),
    foreignKey({
      columns: [t.tenant, t.evaluation],
      foreignColumns: [policyEvaluations.tenant, policyEvaluations.id],
    }),
    foreignKey({
      columns: [t.tenant, t.scope, t.rev],
      foreignColumns: [policyVersions.tenant, policyVersions.scope, policyVersions.rev],
    }),
    tenantPolicy(),
  ],
);

export const draftSimulations = pgTable(
  'policy_draft_simulations',
  {
    tenant: tenant(),
    draft: uuid('draft').notNull(),
    actor: text('actor').notNull(),
    account: uuid('account_generation').notNull(),
    base: text('base_digest').notNull(),
    result: jsonb('result').notNull(),
    observed: time('observed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.draft, t.actor, t.account] }),
    foreignKey({ columns: [t.tenant, t.draft], foreignColumns: [policyDrafts.tenant, policyDrafts.id] }),
    tenantPolicy(),
  ],
);
