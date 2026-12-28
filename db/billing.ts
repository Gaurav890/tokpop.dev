import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { audit, context } from './tenant-authority';
import { freshSession, type GitHubSession } from '../lib/auth';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import {
  billingState,
  day,
  invoiceReceipt,
  plans,
  priceId,
  purchase,
  type Account,
  type BillingProvider,
} from '../lib/billing';
import { stripeTestProvider } from '../lib/stripe-test';
import { reject, staged } from '../lib/staged-api';
import { providerId } from '../lib/staging-github';

export async function billingMember(tx: PoolClient, user: GitHubSession, tenant: string, write = false) {
  if (!user.generation || user.exp * 1000 <= Date.now() || (write && !freshSession(user)))
    reject(401, 'REAUTHENTICATE');
  await context(tx, providerId(tenant), 'offboarding');
  const { rows } = await tx.query(
    'SELECT role FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 FOR SHARE',
    [tenant, user.userId, user.generation],
  );
  if (!rows.length) reject(404, 'INACCESSIBLE');
  if (write && !['owner', 'billing'].includes(rows[0].role)) reject(403, 'BILLING_ACCESS_REQUIRED');
  return rows[0].role as string;
}
async function account(tx: PoolClient, tenant: string) {
  return (await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR UPDATE', [tenant]))
    .rows[0];
}
export async function readBilling(user: GitHubSession, tenant: string) {
  staged('BILLING_TEST');
  return getDatabase().transaction(async (tx) => {
    const role = await billingMember(tx, user, tenant);
    const owners = (
      await tx.query(
        "SELECT u.github_login FROM memberships m JOIN users u ON u.id=m.user_id AND u.account_generation=m.account_generation WHERE m.tenant_id=$1 AND role='owner' ORDER BY u.github_login",
        [tenant],
      )
    ).rows.map((r) => r.github_login as string);
    if (!['owner', 'billing'].includes(role)) return { role, owners };
    const a = (await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1', [tenant]))
      .rows[0];
    const slots = (
      await tx.query(
        'SELECT repository,target FROM protected_slots WHERE tenant_id=$1 AND released_at IS NULL ORDER BY repository',
        [tenant],
      )
    ).rows;
    const invoices = (
      await tx.query(
        'SELECT invoice_id,currency,paid_minor,refunded_minor,disputed,status,issued_at FROM billing_receipts WHERE tenant_id=$1 ORDER BY issued_at DESC,invoice_id LIMIT 100',
        [tenant],
      )
    ).rows;
    const notices = (
      await tx.query(
        'SELECT kind,due_at FROM billing_notices WHERE tenant_id=$1 AND due_at<=now() AND dismissed_at IS NULL ORDER BY due_at',
        [tenant],
      )
    ).rows;
    return {
      role,
      owners,
      plan: a?.plan ?? 'free',
      state: a ? billingState(a, Date.now()) : 'free',
      periodEnd: a?.period_end,
      interval: a?.interval,
      priceMinor: a ? plans[a.plan][a.interval] : 0,
      currency: 'USD',
      occupied: slots.length,
      capacity: a && ['active', 'canceling'].includes(billingState(a, Date.now())) ? plans[a.plan].slots : 0,
      slots: role === 'owner' ? slots : undefined,
      invoices,
      notices,
      checkoutEnabled:
        process.env.TOKPOP_BILLING_CHECKOUT === '1' && (!a || a.state === 'pending' || a.state === 'ended'),
    };
  });
}
export async function startCheckout(
  user: GitHubSession,
  tenant: string,
  input: unknown,
  provider?: BillingProvider,
) {
  staged('BILLING_TEST');
  staged('BILLING_CHECKOUT');
  const choice = purchase.safeParse(input);
  if (!choice.success) reject(422, 'INVALID_PURCHASE');
  const { plan, interval } = choice.data,
    price = priceId(plan, interval);
  // Commit the reservation before a provider call so a retry reuses the same idempotency key.
  await getDatabase().transaction(async (tx) => {
    await billingMember(tx, user, tenant, true);
    if ((await tx.query('SELECT 1 FROM tenant_closures WHERE tenant_id=$1', [tenant])).rowCount)
      reject(409, 'WORKSPACE_CLOSED');
    const added = await tx.query(
      'INSERT INTO billing_accounts(tenant_id,plan,interval,price_id) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id) DO NOTHING',
      [tenant, plan, interval, price],
    );
    const a = await account(tx, tenant);
    if (a.state === 'ended') {
      const slots = await tx.query(
        'SELECT 1 FROM protected_slots WHERE tenant_id=$1 AND released_at IS NULL',
        [tenant],
      );
      if (slots.rows.length > plans[plan].slots) reject(409, 'RELEASE_EXCESS_TARGETS');
    }
    if (a.state === 'ended')
      await tx.query(
        "UPDATE billing_accounts SET reservation=gen_random_uuid(),session_id=null,subscription_id=null,plan=$2,interval=$3,price_id=$4,state='pending' WHERE tenant_id=$1",
        [tenant, plan, interval, price],
      );
    if (added.rowCount || a.state === 'ended')
      await audit(tx, user, tenant, 'billing.checkout_reserved', tenant);
  });
  const api = provider ?? stripeTestProvider();
  const attempt = () =>
    getDatabase().transaction(async (tx) => {
      await billingMember(tx, user, tenant, true);
      if ((await tx.query('SELECT 1 FROM tenant_closures WHERE tenant_id=$1', [tenant])).rowCount)
        reject(409, 'WORKSPACE_CLOSED');
      const a = await account(tx, tenant);
      if (a.state !== 'pending' || a.plan !== plan || a.interval !== interval || a.price_id !== price)
        reject(409, 'CHECKOUT_CONFLICT');
      if (!a.customer_id) {
        a.customer_id = await api.customer(a);
        await tx.query('UPDATE billing_accounts SET customer_id=$2 WHERE tenant_id=$1', [
          tenant,
          a.customer_id,
        ]);
        await tx.query('INSERT INTO billing_routes(tenant_id,customer_id) VALUES($1,$2)', [
          tenant,
          a.customer_id,
        ]);
      }
      const session = await api.checkout(a);
      if (session.status === 'expired' && a.session_id) {
        await tx.query(
          'UPDATE billing_accounts SET reservation=gen_random_uuid(),session_id=null WHERE tenant_id=$1',
          [tenant],
        );
        return null;
      }
      if (session.status === 'complete') {
        await tx.query('UPDATE billing_accounts SET session_id=$2 WHERE tenant_id=$1', [tenant, session.id]);
        return { state: 'awaiting_reconciliation' };
      }
      if (
        session.status !== 'open' ||
        !session.url ||
        new URL(session.url).origin !== 'https://checkout.stripe.com'
      )
        reject(409, 'CHECKOUT_UNVERIFIED');
      await tx.query('UPDATE billing_accounts SET session_id=$2 WHERE tenant_id=$1', [tenant, session.id]);
      return { state: 'pending', url: session.url };
    });
  // Commit an expired session's replacement nonce before calling the provider with it.
  return (await attempt()) ?? (await attempt()) ?? reject(409, 'CHECKOUT_EXPIRED');
}
async function refresh(tx: PoolClient, a: Account, api: BillingProvider) {
  const s = await api.current(a);
  if (!s) return;
  if (
    s.customer !== a.customer_id ||
    s.reservation !== a.reservation ||
    (a.subscription_id && a.subscription_id !== s.subscription) ||
    s.price !== a.price_id ||
    s.quantity !== 1 ||
    s.currency !== 'usd' ||
    s.unit !== plans[a.plan][a.interval] ||
    s.interval !== a.interval ||
    !Number.isSafeInteger(s.periodEnd) ||
    s.periodEnd <= 0
  )
    reject(409, 'BILLING_SCOPE_MISMATCH');
  const receipts = z.array(invoiceReceipt).max(1000).parse(s.receipts);
  if (new Set(receipts.map((r) => r.id)).size !== receipts.length) reject(409, 'DUPLICATE_INVOICE');
  for (const r of receipts)
    await tx.query(
      `INSERT INTO billing_receipts(tenant_id,invoice_id,currency,paid_minor,refunded_minor,disputed,status,issued_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8)) ON CONFLICT(tenant_id,invoice_id) DO UPDATE
     SET paid_minor=excluded.paid_minor,refunded_minor=excluded.refunded_minor,disputed=excluded.disputed,status=excluded.status`,
      [a.tenant_id, r.id, r.currency, r.paid, r.refunded, r.disputed, r.status, r.issued],
    );
  const latest = receipts.find((r) => r.id === s.latest);
  const paid = latest?.status === 'paid' && latest.paid > latest.refunded && !latest.disputed;
  const state: Account['state'] = ['canceled', 'incomplete_expired'].includes(s.status)
    ? 'ended'
    : s.status === 'active' && paid
      ? s.cancelAt
        ? 'canceling'
        : 'active'
      : a.subscription_id && a.state !== 'pending'
        ? 'past_due'
        : 'pending';
  const end =
    state === 'ended' ? new Date((s.ended ?? s.periodEnd) * 1000) : state === 'pending' ? a.ended_at : null;
  const period = new Date((s.cancelAt ?? s.periodEnd) * 1000);
  const reversedPayment = latest && (latest.disputed || (latest.paid > 0 && latest.refunded === latest.paid));
  const failureAt = reversedPayment
    ? Date.now()
    : Math.min(Date.now(), (latest?.issued ?? s.periodEnd) * 1000);
  const unpaid = state === 'past_due' ? (a.unpaid_since ?? new Date(failureAt)) : null;
  const changed =
    a.state !== state || Number(a.period_end) !== Number(period) || a.subscription_id !== s.subscription;
  await tx.query(
    `UPDATE billing_accounts SET state=$2,subscription_id=$3,period_end=$4,unpaid_since=$5,ended_at=$6,
    reconciled_at=now(),revision=revision+$7 WHERE tenant_id=$1`,
    [a.tenant_id, state, s.subscription, period, unpaid, end, changed ? 1 : 0],
  );
  if (changed)
    await tx.query(
      "INSERT INTO audit_events(tenant_id,actor_id,account_generation,action,resource_id) VALUES($1,'billing-worker',$2,$3,$4)",
      [a.tenant_id, a.reservation, 'billing.' + state, s.subscription],
    );
  if (unpaid)
    for (const n of [0, 7, 12]) {
      const when = new Date(Number(unpaid) + n * day);
      await tx.query(
        'INSERT INTO billing_notices(tenant_id,notice_key,kind,due_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [a.tenant_id, 'renewal/' + a.reservation + '/' + Number(unpaid) + '/' + n, 'renewal_day_' + n, when],
      );
    }
  if (!unpaid)
    await tx.query(
      "UPDATE billing_notices SET dismissed_at=now() WHERE tenant_id=$1 AND kind LIKE 'renewal_%' AND dismissed_at IS NULL",
      [a.tenant_id],
    );
}
export async function reconcileBilling(tenant: string, provider?: BillingProvider) {
  staged('BILLING_TEST');
  return getDatabase().transaction(async (tx) => {
    await context(tx, providerId(tenant), 'offboarding');
    const a = await account(tx, tenant);
    if (a) await refresh(tx, a, provider ?? stripeTestProvider());
  });
}
export async function cancelBilling(
  user: GitHubSession,
  tenant: string,
  retained: string[],
  provider?: BillingProvider,
) {
  staged('BILLING_TEST');
  return getDatabase().transaction(async (tx) => {
    const role = await billingMember(tx, user, tenant, true),
      a = await account(tx, tenant);
    if (!a?.subscription_id) reject(409, 'NO_SUBSCRIPTION');
    const slots = (
      await tx.query(
        'SELECT repository FROM protected_slots WHERE tenant_id=$1 AND released_at IS NULL ORDER BY repository',
        [tenant],
      )
    ).rows.map((r) => r.repository);
    if ((slots.length && role !== 'owner') || canonicalJson(slots) !== canonicalJson([...retained].sort()))
      reject(409, 'CONFIRM_RETAINED_TARGETS');
    const api = provider ?? stripeTestProvider();
    await api.cancel(a);
    await refresh(tx, a, api);
    await audit(tx, user, tenant, 'billing.cancellation_requested', a.subscription_id);
    return { state: (await account(tx, tenant)).state };
  });
}
export async function enqueueBilling(event: {
  id: string;
  kind: string;
  customer: string | null;
  charge: string | null;
}) {
  staged('BILLING_TEST');
  if (!/^(invoice\.|customer\.subscription\.|checkout\.session\.|charge\.|credit_note\.)/.test(event.kind))
    return;
  await getDatabase().transaction((tx) =>
    tx.query(
      'INSERT INTO billing_events(event_id,kind,customer_id,charge_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [event.id, event.kind, event.customer, event.charge],
    ),
  );
}
export async function workBilling(provider?: BillingProvider) {
  staged('BILLING_TEST');
  const api = provider ?? stripeTestProvider();
  return getDatabase().transaction(async (tx) => {
    const event = (
      await tx.query(
        'SELECT * FROM billing_events WHERE processed_at IS NULL AND (retry_at IS NULL OR retry_at<=now()) ORDER BY received_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED',
      )
    ).rows[0];
    if (!event) return 'idle';
    await tx.query('SAVEPOINT billing_event');
    try {
      const customer =
        event.customer_id ?? (event.charge_id ? await api.chargeCustomer(event.charge_id) : null);
      const route = (await tx.query('SELECT tenant_id FROM billing_routes WHERE customer_id=$1', [customer]))
        .rows[0];
      if (route) {
        await context(tx, route.tenant_id, 'offboarding');
        const a = await account(tx, route.tenant_id);
        if (a?.customer_id !== customer) reject(409, 'CUSTOMER_UNVERIFIED');
        await refresh(tx, a, api);
      }
      await tx.query('UPDATE billing_events SET processed_at=now() WHERE event_id=$1', [event.event_id]);
      return route ? 'reconciled' : 'unassociated';
    } catch {
      // Discard any partially written receipts before scheduling this event again.
      await tx.query('ROLLBACK TO SAVEPOINT billing_event');
      await tx.query(
        `UPDATE billing_events SET attempts=attempts+1,
        retry_at=now()+make_interval(secs=>least(21600,30 * (1 << least(attempts,10)))) WHERE event_id=$1`,
        [event.event_id],
      );
      return 'deferred';
    }
  });
}
