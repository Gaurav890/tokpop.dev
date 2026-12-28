import { boolean, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { organizations, tenantPolicy } from './tenant-schema';

const tenant = () =>
  text('tenant_id')
    .notNull()
    .references(() => organizations.id);
const time = (name: string) => timestamp(name, { withTimezone: true });

export const billingAccounts = pgTable(
  'billing_accounts',
  {
    tenant: tenant().primaryKey(),
    customer: text('customer_id').unique(),
    subscription: text('subscription_id').unique(),
    checkout: uuid('reservation').notNull().defaultRandom(),
    session: text('session_id').unique(),
    plan: text('plan').notNull(),
    interval: text('interval').notNull(),
    price: text('price_id').notNull(),
    state: text('state').notNull().default('pending'),
    periodEnd: time('period_end'),
    unpaid: time('unpaid_since'),
    ended: time('ended_at'),
    reconciled: time('reconciled_at'),
    revision: integer('revision').notNull().default(0),
  },
  () => [tenantPolicy()],
);

export const billingReceipts = pgTable(
  'billing_receipts',
  {
    tenant: tenant(),
    invoice: text('invoice_id').notNull().unique(),
    currency: text('currency').notNull(),
    paid: integer('paid_minor').notNull(),
    refunded: integer('refunded_minor').notNull(),
    disputed: boolean('disputed').notNull(),
    status: text('status').notNull(),
    issued: time('issued_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.invoice] }), tenantPolicy()],
);

export const protectedSlots = pgTable(
  'protected_slots',
  {
    tenant: tenant(),
    repository: text('repository').notNull(),
    installation: text('installation').notNull(),
    target: text('target').notNull(),
    generation: integer('generation').notNull(),
    opened: time('opened_at').defaultNow().notNull(),
    released: time('released_at'),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.repository] }), tenantPolicy()],
);

// The billing worker routes opaque provider IDs. No webhook payload is retained.
export const billingEvents = pgTable('billing_events', {
  event: text('event_id').primaryKey(),
  type: text('kind').notNull(),
  customer: text('customer_id'),
  charge: text('charge_id'),
  received: time('received_at').defaultNow().notNull(),
  done: time('processed_at'),
  attempts: integer('attempts').notNull().default(0),
  retryAt: time('retry_at'),
});
export const billingRoutes = pgTable('billing_routes', {
  customer: text('customer_id').primaryKey(),
  tenant: tenant().unique(),
});
export const billingNotices = pgTable(
  'billing_notices',
  {
    tenant: tenant(),
    key: text('notice_key').notNull(),
    kind: text('kind').notNull(),
    due: time('due_at').notNull(),
    dismissed: time('dismissed_at'),
  },
  (t) => [primaryKey({ columns: [t.tenant, t.key] }), tenantPolicy()],
);
