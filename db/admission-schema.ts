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
  uuid,
} from 'drizzle-orm/pg-core';
import { tenantPolicy } from './tenant-schema';
import { installedRepositories } from './installation-schema';

const time = (name: string) => timestamp(name, { withTimezone: true });
const identity = () => ({
  tenant: text('tenant_id').notNull(),
  repository: text('repository').notNull(),
  generation: integer('generation').notNull(),
});

export const admissionTargets = pgTable(
  'admission_targets',
  {
    ...identity(),
    target: text('target').notNull(),
    start: text('start_oid').notNull(),
    owner: text('staged_by').notNull(),
    created: time('staged_at').notNull().defaultNow(),
    rule: jsonb('rule_report'),
    checked: time('rule_checked_at'),
    canaries: jsonb('canary_proof'),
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

export const admissionSubjects = pgTable(
  'admission_subjects',
  {
    ...identity(),
    key: text('subject_key').notNull(),
    subject: jsonb('subject').notNull(),
    lastEvaluated: time('last_evaluated_at'),
    active: boolean('active').notNull().default(true),
    due: time('due_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repository, t.generation, t.key] }),
    foreignKey({
      columns: [t.tenant, t.repository, t.generation],
      foreignColumns: [admissionTargets.tenant, admissionTargets.repository, admissionTargets.generation],
    }),
    index('admission_subject_due').on(t.tenant, t.repository, t.active, t.due),
    tenantPolicy(),
  ],
);

export const admissionRuns = pgTable(
  'admission_runs',
  {
    ...identity(),
    id: uuid('id').notNull().defaultRandom(),
    head: text('head_oid').notNull(),
    base: text('base_oid').notNull(),
    subject: jsonb('subject').notNull(),
    app: text('app').notNull(),
    provider: text('provider_id').notNull(),
    external: text('external_id').notNull(),
    conclusion: text('conclusion').notNull(),
    digest: text('digest').notNull(),
    proof: jsonb('proof').notNull(),
    evaluated: time('evaluated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({
      columns: [t.tenant, t.repository, t.generation],
      foreignColumns: [admissionTargets.tenant, admissionTargets.repository, admissionTargets.generation],
    }),
    index('admission_run_head').on(t.tenant, t.repository, t.generation, t.head, t.evaluated),
    tenantPolicy(),
  ],
);
