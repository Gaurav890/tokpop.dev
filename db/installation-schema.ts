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
import { memberships, organizations, tenantPolicy } from './tenant-schema';
const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);
const time = (k: string) => timestamp(k, { withTimezone: true });
export const installStates = pgTable(
  'install_states',
  {
    tenant: tenant(),
    hash: text('state_hash').notNull(),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    repository: text('repository').notNull(),
    target: text('target').notNull(),
    expires: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.hash] }),
    foreignKey({
      columns: [t.tenant, t.user, t.generation],
      foreignColumns: [memberships.tenant, memberships.user, memberships.generation],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
// A verified webhook carries only the provider installation ID. Route it before setting tenant context.
export const installationRoutes = pgTable(
  'installation_routes',
  {
    installation: text('installation').primaryKey(),
    tenant: tenant(),
  },
  (t) => [unique().on(t.tenant, t.installation)],
);
export const installations = pgTable(
  'app_installations',
  {
    tenant: tenant(),
    installation: text('installation').notNull(),
    app: text('app').notNull(),
    generation: integer('generation').notNull(),
    state: text('state').notNull(),
    verified: time('verified_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.installation] }),
    foreignKey({
      columns: [t.tenant, t.installation],
      foreignColumns: [installationRoutes.tenant, installationRoutes.installation],
    }),
    index('installations_state').on(t.tenant, t.state),
    tenantPolicy(),
  ],
);
export const installedRepositories = pgTable(
  'installed_repositories',
  {
    tenant: tenant(),
    repo: text('repository').notNull(),
    installation: text('installation').notNull(),
    generation: integer('generation').notNull(),
    target: text('target').notNull(),
    epoch: integer('enrollment_epoch'),
    rebound: time('rebound_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.repo] }),
    foreignKey({
      columns: [t.tenant, t.installation],
      foreignColumns: [installations.tenant, installations.installation],
    }),
    tenantPolicy(),
  ],
);
export const githubInbox = pgTable(
  'github_inbox',
  {
    tenant: tenant(),
    delivery: uuid('delivery').notNull(),
    installation: text('installation').notNull(),
    generation: integer('generation').notNull(),
    event: text('event').notNull(),
    normalized: jsonb('normalized').notNull(),
    received: time('received_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.delivery] }),
    unique().on(t.delivery),
    foreignKey({
      columns: [t.tenant, t.installation],
      foreignColumns: [installations.tenant, installations.installation],
    }),
    tenantPolicy(),
  ],
);
export const githubOutbox = pgTable(
  'github_outbox',
  {
    tenant: tenant(),
    delivery: uuid('delivery').notNull(),
    generation: integer('generation').notNull(),
    lane: text('lane').notNull(),
    available: time('available_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.delivery] }),
    foreignKey({
      columns: [t.tenant, t.delivery],
      foreignColumns: [githubInbox.tenant, githubInbox.delivery],
    }),
    index('github_outbox_available').on(t.lane, t.available),
    tenantPolicy(),
  ],
);
