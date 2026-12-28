import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './schema';

const tenant = sql`tenant_id = nullif(current_setting('tokpop.tenant', true), '')`;
export const tenantPolicy = () => pgPolicy('tenant_context', { using: tenant, withCheck: tenant });
const time = (key: string) => timestamp(key, { withTimezone: true });

export const organizations = pgTable(
  'organizations',
  {
    id: text('tenant_id').primaryKey(),
    createdAt: time('created_at').defaultNow().notNull(),
  },
  () => [tenantPolicy()],
);

export const memberships = pgTable(
  'memberships',
  {
    tenant: text('tenant_id')
      .notNull()
      .references(() => organizations.id),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    role: text('role').notNull(),
    membershipEpoch: uuid('membership_epoch').notNull().defaultRandom(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.user, t.generation] }),
    foreignKey({
      name: 'member_account_generation',
      columns: [t.user, t.generation],
      foreignColumns: [users.id, users.generation],
    }).onDelete('cascade'),
    index('memberships_by_account').on(t.user, t.generation),
    check('membership_role', sql`role in ('owner','editor','reviewer','member','viewer','billing')`),
    tenantPolicy(),
    pgPolicy('own_memberships', { for: 'select', using: sql`user_id = current_setting('tokpop.account', true)` }),
  ],
);

// Filled from verified installation inventory. An account membership alone grants no repository access.
export const repositoryAccess = pgTable(
  'repository_access',
  {
    tenant: text('tenant_id').notNull(),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    repository: text('repository').notNull(),
    installationGeneration: integer('installation_generation').notNull(),
    level: text('access_level').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ name: 'repository_access_pk', columns: [t.tenant, t.user, t.generation, t.repository] }),
    foreignKey({
      name: 'repository_access_member',
      columns: [t.tenant, t.user, t.generation],
      foreignColumns: [memberships.tenant, memberships.user, memberships.generation],
    }).onDelete('cascade'),
    check('repository_access_level', sql`access_level in ('read','write') and installation_generation > 0`),
    tenantPolicy(),
  ],
);

export const grants = pgTable(
  'tenant_grants',
  {
    tenant: text('tenant_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    audience: text('audience').notNull(),
    repository: text('repository').notNull(),
    installationGeneration: integer('installation_generation').notNull(),
    capability: text('capability').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: time('expires_at').notNull(),
    revokedAt: time('revoked_at'),
    revision: integer('revision').default(1).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    foreignKey({
      name: 'grant_member_generation',
      columns: [t.tenant, t.user, t.generation],
      foreignColumns: [memberships.tenant, memberships.user, memberships.generation],
    }).onDelete('cascade'),
    index('tenant_grants_lookup').on(t.tenant, t.tokenHash),
    tenantPolicy(),
    check(
      'decision_grant_scope',
      sql`audience = 'decision-client' and repository <> '' and capability in ('decisions:read','decisions:create','decisions:bind')`,
    ),
  ],
);

export const auditEvents = pgTable(
  'audit_events',
  {
    tenant: text('tenant_id')
      .notNull()
      .references(() => organizations.id),
    id: uuid('id').defaultRandom().notNull(),
    actor: text('actor_id').notNull(),
    generation: uuid('account_generation').notNull(),
    action: text('action').notNull(),
    resource: text('resource_id').notNull(),
    createdAt: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    index('audit_events_tenant_time').on(t.tenant, t.createdAt),
    pgPolicy('read_tenant_events', { for: 'select', using: tenant }),
    pgPolicy('append_tenant_event', { for: 'insert', withCheck: tenant }),
  ],
);

export const personalConsents = pgTable(
  'personal_consents',
  {
    id: text('id').primaryKey(),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    client: text('client_id').notNull(),
    redirect: text('redirect_uri').notNull(),
    state: text('state').notNull(),
    challenge: text('code_challenge').notNull(),
    scopes: text('scopes').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'consent_account_generation',
      columns: [t.user, t.generation],
      foreignColumns: [users.id, users.generation],
    }).onDelete('cascade'),
    index('personal_consents_expiry').on(t.expiresAt),
  ],
);
