import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenantPolicy } from './tenant-schema';
import { installedRepositories } from './installation-schema';
import { policyEvaluations } from './policy-schema';
const time = (key: string) => timestamp(key, { withTimezone: true });
export const previews = pgTable(
  'repository_previews',
  {
    tenant: text('tenant_id').notNull(),
    id: uuid('id').notNull(),
    repository: text('repository').notNull(),
    generation: integer('generation').notNull(),
    pr: integer('pr').notNull(),
    base: text('base_oid').notNull(),
    head: text('head_oid').notNull(),
    actor: text('actor').notNull(),
    policy: text('policy_digest').notNull(),
    evidence: text('evidence_digest').notNull(),
    outcome: jsonb('outcome').notNull(),
    check: text('provider_check'),
    created: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({
      columns: [t.tenant, t.id],
      foreignColumns: [policyEvaluations.tenant, policyEvaluations.id],
    }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    index('repository_previews_pr').on(t.tenant, t.repository, t.pr, t.created),
    tenantPolicy(),
  ],
);

// An operator imports exact-artifact observations from a trusted verifier, with their evidence and expiry.
export const artifactObservations = pgTable(
  'artifact_observations',
  {
    tenant: text('tenant_id').notNull(),
    repository: text('repository').notNull(),
    artifact: text('artifact_digest').notNull(),
    facts: jsonb('facts').notNull(),
    generation: integer('generation'),
    policy: text('policy_digest'),
    issued: time('observed_at'),
    source: text('source_reference').notNull(),
    expires: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.artifact] }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);

export const repositorySetup = pgTable(
  'repository_setup',
  {
    tenant: text('tenant_id').notNull(),
    repository: text('repository').notNull(),
    generation: integer('generation').notNull(),
    base: text('base_oid').notNull(),
    inventory: text('inventory_digest').notNull(),
    observed: jsonb('observation').notNull(),
    classified: jsonb('classification'),
    checked: time('checked_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository] }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);

export const reviewCases = pgTable(
  'review_cases',
  {
    tenant: text('tenant_id').notNull(),
    id: uuid('id').notNull().defaultRandom(),
    repository: text('repository').notNull(),
    evaluation: uuid('evaluation').notNull(),
    item: integer('item_index').notNull(),
    scope: text('scope_digest').notNull(),
    requester: text('requested_by').notNull(),
    account: uuid('requester_generation').notNull(),
    reason: text('reason').notNull(),
    note: text('redacted_note'),
    state: text('state').notNull(),
    reviewer: text('reviewed_by'),
    reviewerAccount: uuid('reviewer_generation'),
    disposition: text('disposition'),
    created: time('created_at').notNull().defaultNow(),
    expires: time('expires_at').notNull(),
    closed: time('closed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({ columns: [t.tenant, t.evaluation], foreignColumns: [previews.tenant, previews.id] }),
    index('review_case_scope').on(t.tenant, t.repository, t.scope, t.state),
    tenantPolicy(),
  ],
);

export const observationHistory = pgTable(
  'artifact_observation_history',
  {
    tenant: text('tenant_id').notNull(),
    repository: text('repository').notNull(),
    digest: text('digest').notNull(),
    report: jsonb('report').notNull(),
    accepted: time('accepted_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.digest] }),
    foreignKey({
      columns: [t.tenant, t.repository],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    pgPolicy('tenant_context', {
      for: 'select',
      using: sql`tenant_id = nullif(current_setting('tokpop.tenant', true), '')`,
    }),
    pgPolicy('append_observation', {
      for: 'insert',
      withCheck: sql`tenant_id = nullif(current_setting('tokpop.tenant', true), '')`,
    }),
  ],
);
