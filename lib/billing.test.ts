import { afterEach, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { billingState, day, type Account } from './billing';
import { verifiedBillingEvent, verifiedInvoice } from './stripe-test';
afterEach(() => vi.unstubAllEnvs());
it('uses the effective billing date for recovery, protection and service expiry', () => {
  const now = Date.UTC(2026, 5, 1),
    a = { state: 'past_due', unpaid_since: new Date(now), ended_at: null } as Account;
  expect(billingState(a, now + 14 * day - 1)).toBe('past_due');
  expect(billingState(a, now + 14 * day)).toBe('safety');
  expect(billingState(a, now + 44 * day)).toBe('service_ended');
  expect(billingState({ ...a, state: 'canceling', period_end: new Date(now) }, now + 30 * day - 1)).toBe(
    'safety',
  );
  expect(billingState({ ...a, state: 'active', period_end: new Date(now) }, now + 44 * day)).toBe(
    'service_ended',
  );
});
it('verifies exact test-mode Stripe bytes and rejects live events and old signatures offline', () => {
  vi.stubEnv('TOKPOP_BILLING_TEST', '1');
  vi.stubEnv('TOKPOP_STRIPE_TEST_KEY', 'sk_test_fixture');
  const secret = 'whsec_fixture';
  vi.stubEnv('TOKPOP_STRIPE_TEST_WEBHOOK_SECRET', secret);
  const sdk = new Stripe('sk_test_fixture');
  const raw = JSON.stringify({
    id: 'evt_fixture',
    type: 'invoice.paid',
    livemode: false,
    data: { object: { customer: 'cus_fixture' } },
  });
  const sign = (payload: string, timestamp = Math.floor(Date.now() / 1000)) =>
    sdk.webhooks.generateTestHeaderString({ payload, secret, timestamp });
  expect(verifiedBillingEvent(raw, sign(raw))).toMatchObject({ customer: 'cus_fixture' });
  expect(() => verifiedBillingEvent(raw + ' ', sign(raw))).toThrow('INVALID_BILLING_SIGNATURE');
  expect(() => verifiedBillingEvent(raw, sign(raw, 1))).toThrow('INVALID_BILLING_SIGNATURE');
  const live = raw.replace('false', 'true');
  expect(() => verifiedBillingEvent(live, sign(live))).toThrow('INVALID_BILLING_ENVIRONMENT');
});

it('withholds entitlement for an invoice with an unverified out-of-band amount', async () => {
  const stripe = {
    invoicePayments: {
      list: async function* () {
        yield* [];
      },
    },
    paymentIntents: {},
    charges: {},
  } as unknown as Pick<Stripe, 'invoicePayments' | 'paymentIntents' | 'charges'>;
  const invoice = {
    id: 'in_fixture',
    livemode: false,
    currency: 'usd',
    status: 'paid',
    amount_paid: 12000,
    created: 1790000000,
  } as Stripe.Invoice;
  await expect(verifiedInvoice(stripe, invoice)).rejects.toThrow('PAYMENT_UNVERIFIED');
  expect(await verifiedInvoice(stripe, { ...invoice, amount_paid: 0 })).toMatchObject({
    paid: 0,
    refunded: 0,
  });
});
