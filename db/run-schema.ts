import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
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
import { installedRepositories } from './installation-schema';
const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);
const time = (name: string) => timestamp(name, { withTimezone: true });
const run = () => uuid('run_id').notNull(),
  stream = () => uuid('stream_id').notNull();
export const meterDevices = pgTable(
  'meter_devices',
  {
    tenant: tenant(),
    id: uuid('device_id').notNull().defaultRandom(),
    user: text('user_id').notNull(),
    generation: uuid('account_generation').notNull(),
    tokenHash: text('token_hash').notNull(),
    revoked: time('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.id] }),
    unique().on(t.tenant, t.id, t.user, t.generation),
    unique().on(t.tokenHash),
    foreignKey({
      columns: [t.tenant, t.user, t.generation],
      foreignColumns: [memberships.tenant, memberships.user, memberships.generation],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
export const runChoices = pgTable(
  'meter_choices',
  {
    tenant: tenant(),
    decision: text('decision').notNull(),
    repo: text('repository').notNull(),
    receipt: jsonb('receipt').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.decision] }),
    foreignKey({
      columns: [t.tenant, t.repo],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
export const effortRuns = pgTable(
  'effort_runs',
  {
    tenant: tenant(),
    run: run(),
    owner: text('owner').notNull(),
    account: uuid('account_generation').notNull(),
    device: uuid('device_id').notNull(),
    repo: text('repository').notNull(),
    installation: text('installation').notNull(),
    generation: integer('installation_generation').notNull(),
    decision: text('decision').notNull(),
    state: text('state').notNull(),
    created: time('started_at').defaultNow().notNull(),
    expires: time('expires_at').notNull(),
    tombstone: time('deleted_at'),
    request: text('request_key').notNull(),
    requestHash: text('request_hash').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run] }),
    unique().on(t.tenant, t.owner, t.device, t.request),
    foreignKey({
      columns: [t.tenant, t.device, t.owner, t.account],
      foreignColumns: [meterDevices.tenant, meterDevices.id, meterDevices.user, meterDevices.generation],
    }).onDelete('cascade'),
    foreignKey({ columns: [t.tenant, t.decision], foreignColumns: [runChoices.tenant, runChoices.decision] }),
    foreignKey({
      columns: [t.tenant, t.repo],
      foreignColumns: [installedRepositories.tenant, installedRepositories.repo],
    }),
    tenantPolicy(),
  ],
);
export const runSegments = pgTable(
  'run_segments',
  {
    tenant: tenant(),
    run: run(),
    segment: integer('segment').notNull(),
    attempt: integer('attempt').notNull(),
    artifact: text('artifact').notNull(),
    identity: jsonb('identity').notNull(),
    decision: text('decision').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.segment, t.attempt] }),
    foreignKey({ columns: [t.tenant, t.run], foreignColumns: [effortRuns.tenant, effortRuns.run] }).onDelete(
      'cascade',
    ),
    foreignKey({ columns: [t.tenant, t.decision], foreignColumns: [runChoices.tenant, runChoices.decision] }),
    tenantPolicy(),
  ],
);
export const meterGrants = pgTable(
  'meter_grants',
  {
    tenant: tenant(),
    run: run(),
    revision: integer('revision').notNull().default(1),
    hash: text('token_hash').notNull(),
    audience: text('audience').notNull(),
    expires: time('expires_at').notNull(),
    revoked: time('revoked_at'),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run] }),
    unique().on(t.hash),
    check('meter_contribute_only', sql`audience='run:contribute' AND revision>0`),
    foreignKey({ columns: [t.tenant, t.run], foreignColumns: [effortRuns.tenant, effortRuns.run] }).onDelete(
      'cascade',
    ),
    tenantPolicy(),
  ],
);
export const meterCatalog = pgTable(
  'meter_source_catalog',
  {
    source: text('source').notNull(),
    adapter: integer('adapter').notNull(),
    model: text('model').notNull(),
    active: boolean('active').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.source, t.adapter, t.model] })],
);
export const sourceLeases = pgTable(
  'source_leases',
  {
    tenant: tenant(),
    run: run(),
    stream: stream(),
    span: uuid('span_id').notNull(),
    attempt: integer('attempt').notNull(),
    segment: integer('segment').notNull(),
    source: text('source').notNull(),
    adapter: integer('adapter').notNull(),
    model: text('model').notNull(),
    basis: text('basis').notNull(),
    fence: integer('fence').notNull(),
    ticket: text('ticket_hash').notNull(),
    expires: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.stream] }),
    unique().on(t.ticket),
    foreignKey({
      columns: [t.tenant, t.run, t.segment, t.attempt],
      foreignColumns: [runSegments.tenant, runSegments.run, runSegments.segment, runSegments.attempt],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.source, t.adapter, t.model],
      foreignColumns: [meterCatalog.source, meterCatalog.adapter, meterCatalog.model],
    }),
    tenantPolicy(),
  ],
);
export const usageEvents = pgTable(
  'usage_events',
  {
    tenant: tenant(),
    run: run(),
    stream: stream(),
    event: text('event').notNull(),
    revision: integer('rev').notNull(),
    seq: integer('seq').notNull(),
    digest: text('digest').notNull(),
    units: jsonb('units').notNull(),
    coverage: text('coverage').notNull(),
    gaps: jsonb('gap_codes').notNull(),
    bucket: time('time_bucket').notNull(),
    duration: integer('duration_ms'),
    rate: text('rate_key'),
    expires: time('expires_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.stream, t.event, t.revision] }),
    unique().on(t.tenant, t.run, t.stream, t.seq),
    foreignKey({
      columns: [t.tenant, t.run, t.stream],
      foreignColumns: [sourceLeases.tenant, sourceLeases.run, sourceLeases.stream],
    }).onDelete('cascade'),
    index('usage_events_expiry').on(t.expires),
    tenantPolicy(),
  ],
);
export const meterBatches = pgTable(
  'meter_batches',
  {
    tenant: tenant(),
    run: run(),
    stream: stream(),
    key: text('request_key').notNull(),
    batch: text('batch').notNull(),
    hash: text('body_hash').notNull(),
    ack: jsonb('ack').notNull(),
    created: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.stream, t.key] }),
    unique().on(t.tenant, t.run, t.stream, t.batch),
    foreignKey({
      columns: [t.tenant, t.run, t.stream],
      foreignColumns: [sourceLeases.tenant, sourceLeases.run, sourceLeases.stream],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
export const meterOutbox = pgTable(
  'meter_outbox',
  {
    tenant: tenant(),
    run: run(),
    stream: stream(),
    key: text('work_key').notNull(),
    kind: text('kind').notNull(),
    fence: integer('fence').notNull(),
    at: time('created_at').defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.stream, t.key, t.kind] }),
    foreignKey({
      columns: [t.tenant, t.run, t.stream],
      foreignColumns: [sourceLeases.tenant, sourceLeases.run, sourceLeases.stream],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);
export const runGaps = pgTable(
  'run_gaps',
  {
    tenant: tenant(),
    run: run(),
    stream: stream(),
    code: text('code').notNull(),
    first: integer('first_seq').notNull(),
    last: integer('last_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenant, t.run, t.stream, t.code, t.first] }),
    foreignKey({
      columns: [t.tenant, t.run, t.stream],
      foreignColumns: [sourceLeases.tenant, sourceLeases.run, sourceLeases.stream],
    }).onDelete('cascade'),
    tenantPolicy(),
  ],
);

// The consent receipt pins exactly the normalized spans the member previewed. Source files never enter this table.
export const meterTransfers = pgTable('meter_transfers',{
  tenant:tenant(),id:uuid('id').notNull(),actor:text('actor').notNull(),account:uuid('account_generation').notNull(),
  link:uuid('link').notNull(), repository:text('repository').notNull(),secret:text('secret_hash').notNull(),plan:jsonb('plan').notNull(),
  approved:time('approved_at'),expires:time('expires_at').notNull(),runId:uuid('run_id'),revoked:time('revoked_at'),earliest:time('earliest').notNull(),
},t=>[primaryKey({columns:[t.tenant,t.id]}),foreignKey({columns:[t.tenant,t.actor,t.account],foreignColumns:[memberships.tenant,memberships.user,memberships.generation]}).onDelete('cascade'),
  foreignKey({columns:[t.tenant,t.runId],foreignColumns:[effortRuns.tenant,effortRuns.run]}).onDelete('cascade'),tenantPolicy()]);

export const meterRates = pgTable(
  'meter_rate_catalogs',
  {
    tenant: tenant(),
    revision: text('revision').notNull(),
    digest: text('digest').notNull(),
    catalog: jsonb('catalog').notNull(),
    actor: text('approved_by').notNull(),
    approved: time('approved_at').defaultNow().notNull(),
    retired: time('retired_at'),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.revision] }), tenantPolicy()],
);
