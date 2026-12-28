import Stripe from 'stripe';
import { plans, type BillingProvider, type BillingSnapshot, type InvoiceReceipt } from './billing';
import { reject, staged } from './staged-api';

const objectId = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : (value?.id ?? null);
function sandbox() {
  staged('BILLING_TEST');
  const key = process.env.TOKPOP_STRIPE_TEST_KEY;
  if (!key?.startsWith('sk_test_')) reject(503, 'TEST_PROVIDER_UNCONFIGURED');
  return new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
}
export function verifiedBillingEvent(raw: string, signature: string | null) {
  const signing = process.env.TOKPOP_STRIPE_TEST_WEBHOOK_SECRET;
  if (!signing || !signature) reject(400, 'INVALID_BILLING_SIGNATURE');
  let event: Stripe.Event;
  try {
    event = sandbox().webhooks.constructEvent(raw, signature, signing, 300);
  } catch {
    return reject(400, 'INVALID_BILLING_SIGNATURE');
  }
  if (event.livemode !== false || event.account) reject(400, 'INVALID_BILLING_ENVIRONMENT');
  const obj = event.data.object as { customer?: string; charge?: string };
  return { id: event.id, kind: event.type, customer: objectId(obj.customer), charge: objectId(obj.charge) };
}
export async function verifiedInvoice(
  stripe: Pick<Stripe, 'invoicePayments' | 'paymentIntents' | 'charges'>,
  invoice: Stripe.Invoice,
): Promise<InvoiceReceipt> {
  if (invoice.livemode || invoice.currency !== 'usd' || !invoice.status) reject(409, 'INVOICE_UNVERIFIED');
  let refunded = 0,
    captured = 0,
    disputed = false;
  const charges = new Set<string>();
  for await (const entry of stripe.invoicePayments.list({
    invoice: invoice.id,
    status: 'paid',
    limit: 100,
  })) {
    const pay = entry.payment;
    let id = objectId(pay.charge);
    if (!id && pay.payment_intent)
      id = objectId((await stripe.paymentIntents.retrieve(objectId(pay.payment_intent)!)).latest_charge);
    if (!id || charges.has(id) || charges.size >= 100) reject(409, 'PAYMENT_UNVERIFIED');
    const charge = await stripe.charges.retrieve(id);
    if (
      charge.livemode ||
      charge.currency !== invoice.currency ||
      objectId(charge.customer) !== objectId(invoice.customer) ||
      entry.amount_paid !== charge.amount_captured
    )
      reject(409, 'PAYMENT_UNVERIFIED');
    charges.add(id);
    captured += entry.amount_paid;
    refunded += charge.amount_refunded;
    disputed ||= charge.disputed;
  }
  if (captured !== invoice.amount_paid) reject(409, 'PAYMENT_UNVERIFIED');
  return {
    id: invoice.id,
    currency: 'usd',
    status: invoice.status as InvoiceReceipt['status'],
    paid: invoice.amount_paid,
    refunded,
    disputed,
    issued: invoice.created,
  };
}
export function stripeTestProvider(): BillingProvider {
  const stripe = sandbox();
  return {
    async customer(a) {
      const c = await stripe.customers.create(
        { metadata: { tenant: a.tenant_id } },
        { idempotencyKey: 'customer/' + a.reservation },
      );
      if (c.livemode) reject(409, 'INVALID_BILLING_ENVIRONMENT');
      return c.id;
    },
    async checkout(a) {
      if (a.session_id) return stripe.checkout.sessions.retrieve(a.session_id);
      const price = await stripe.prices.retrieve(a.price_id);
      if (
        price.livemode ||
        !price.active ||
        price.unit_amount !== plans[a.plan][a.interval] ||
        price.currency !== 'usd' ||
        price.recurring?.interval !== a.interval ||
        price.recurring.interval_count !== 1
      )
        reject(409, 'PRICE_UNVERIFIED');
      const success = new URL('/org/' + a.tenant_id + '/billing', process.env.PUBLIC_APP_URL);
      const cancel = success.href;
      success.searchParams.set('return', a.reservation);
      return stripe.checkout.sessions.create(
        {
          mode: 'subscription',
          automatic_tax: { enabled: true },
          customer: a.customer_id!,
          line_items: [{ price: a.price_id, quantity: 1 }],
          client_reference_id: a.reservation,
          subscription_data: { metadata: { reservation: a.reservation } },
          success_url: success.href,
          cancel_url: cancel,
        },
        { idempotencyKey: 'checkout/' + a.reservation },
      );
    },
    async current(a) {
      if (!a.customer_id || !a.session_id) return null;
      const session = await stripe.checkout.sessions.retrieve(a.session_id);
      if (
        session.livemode ||
        session.mode !== 'subscription' ||
        objectId(session.customer) !== a.customer_id ||
        session.client_reference_id !== a.reservation
      )
        reject(409, 'CHECKOUT_UNVERIFIED');
      const id = objectId(session.subscription);
      if (!id || session.status !== 'complete') return null;
      const sub = await stripe.subscriptions.retrieve(id);
      if (sub.livemode || sub.items.has_more || sub.items.data.length !== 1)
        reject(409, 'SUBSCRIPTION_UNVERIFIED');
      const item = sub.items.data[0],
        receipts: InvoiceReceipt[] = [];
      for await (const invoice of stripe.invoices.list({
        subscription: id,
        customer: a.customer_id,
        limit: 100,
      })) {
        if (receipts.length >= 1000) reject(409, 'INVOICE_HISTORY_INCOMPLETE');
        receipts.push(await verifiedInvoice(stripe, invoice));
      }
      const result: BillingSnapshot = {
        subscription: id,
        customer: objectId(sub.customer)!,
        reservation: sub.metadata.reservation,
        price: item.price.id,
        currency: item.price.currency,
        unit: item.price.unit_amount,
        interval: item.price.recurring?.interval,
        quantity: item.quantity ?? 0,
        status: sub.status,
        periodEnd: item.current_period_end,
        cancelAt: sub.cancel_at ?? (sub.cancel_at_period_end ? item.current_period_end : null),
        ended: sub.ended_at,
        latest: objectId(sub.latest_invoice),
        receipts,
      };
      return result;
    },
    async cancel(a) {
      if (!a.subscription_id) reject(409, 'NO_SUBSCRIPTION');
      await stripe.subscriptions.update(
        a.subscription_id,
        { cancel_at_period_end: true },
        { idempotencyKey: 'cancel/' + a.reservation + '/' + a.revision },
      );
    },
    async chargeCustomer(id) {
      const charge = await stripe.charges.retrieve(id);
      return charge.livemode ? null : objectId(charge.customer);
    },
  };
}
