import { sql } from 'drizzle-orm';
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
import { memberships, organizations, tenantPolicy } from './tenant-schema';
const time = (key: string) => timestamp(key, { withTimezone: true });
const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);

// Before browser consent a challenge has no tenant authority. Only hashes of its secrets are retained.
export const decisionChallenges = pgTable(
  'decision_challenges',
  {
    id: uuid('id').primaryKey(),
    repoName: text('repo_name').notNull(),
    deviceHash: text('device_hash').notNull(),
    codeHash: text('code_hash').notNull(),
    expires: time('expires_at').notNull(),
    tenant: text('confirmed_tenant'),
    exchanged: boolean('exchanged').default(false).notNull(),
  },
  (t) => [index('decision_challenge_expiry').on(t.expires)],
);
export const decisionLinks = pgTable(
  'decision_links',
  {
    tenant: tenant(),
    id: uuid('id').notNull(),
    user: text('user_id').notNull(),
    account: uuid('account_generation').notNull(),
    repo: text('repository').notNull(),
    generation: integer('generation').notNull(),
    tokenHash: text('token_hash').notNull(),
    writable: boolean('writable').notNull(),
    access: text('access_mode').notNull().default('read'),
    expires: time('expires_at').notNull(),
    revoked: time('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({
      columns: [t.tenant, t.user, t.account],
      foreignColumns: [memberships.tenant, memberships.user, memberships.generation],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
export const decisions = pgTable(
  'decision_records',
  {
    tenant: tenant(),
    decision: text('decision').notNull(),
    repository: text('repository').notNull(),
    actor: text('actor').notNull(),
    source: text('client_source'),
    input: jsonb('input').notNull(),
    result: jsonb('result').notNull(),
    created: time('created_at').defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.decision] }), tenantPolicy()],
);
export const decisionBindings = pgTable(
  'decision_bindings',
  {
    tenant: tenant(),
    id: uuid('id').defaultRandom().notNull(),
    decision: text('decision').notNull(),
    repository: text('repository').notNull(),
    pr: integer('pr').notNull(),
    head: text('head_oid').notNull(),
    importer: text('importer').notNull(),
    task: text('task').notNull(),
    state: text('state').notNull(),
    recheck: time('recheck_at').notNull(),
    created: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({ columns: [t.tenant, t.decision], foreignColumns: [decisions.tenant, decisions.decision] }),
    index('decision_binding_queue').on(t.state, t.recheck),
    tenantPolicy(),
  ],
);
export const decisionRequests = pgTable(
  'decision_requests',
  {
    tenant: tenant(),
    actor: text('actor').notNull(),
    route: text('route').notNull(),
    key: text('key').notNull(),
    digest: text('digest').notNull(),
    response: jsonb('response').notNull(),
    expires: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.actor, t.route, t.key] }),
    index('decision_request_expiry').on(t.expires),
    tenantPolicy(),
  ],
);
export const decisionRate = pgTable(
  'decision_rate_windows',
  {
    key: text('key').primaryKey(),
    minute: integer('minute').notNull(),
    used: integer('used')
      .notNull()
      .default(sql`1`),
  },
  (t) => [index('decision_rate_expiry').on(t.minute)],
);
