import { z } from 'zod';
import { reject } from './staged-api';

export const plans = {
  pro: { slots: 1, historyDays: 90, month: 1200, year: 12000 },
  team: { slots: 10, historyDays: 365, month: 14900, year: 149000 },
} as const;
export type Plan = keyof typeof plans;
export type Interval = 'month' | 'year';
export const purchase = z.strictObject({
  plan: z.enum(['pro', 'team']),
  interval: z.enum(['month', 'year']),
});
export const day = 86_400_000;
export type Account = {
  tenant_id: string;
  reservation: string;
  session_id: string | null;
  customer_id: string | null;
  subscription_id: string | null;
  plan: Plan;
  interval: Interval;
  price_id: string;
  state: 'pending' | 'active' | 'past_due' | 'canceling' | 'ended';
  period_end: Date | null;
  unpaid_since: Date | null;
  ended_at: Date | null;
  revision: number;
};
export function billingState(account: Account, now: number) {
  let end = account.ended_at?.getTime();
  if (account.state === 'past_due' && account.unpaid_since) end = account.unpaid_since.getTime() + 14 * day;
  if (account.state === 'canceling') end = account.period_end?.getTime();
  if (account.state === 'active' && account.period_end) end = account.period_end.getTime() + 14 * day;
  if (end !== undefined && now >= end) return now < end + 30 * day ? 'safety' : 'service_ended';
  if (account.state === 'active' && (!account.period_end || now >= account.period_end.getTime()))
    return 'renewal_pending';
  return account.state;
}
export function priceId(plan: Plan, interval: Interval) {
  const id = process.env['TOKPOP_STRIPE_' + plan.toUpperCase() + '_' + interval.toUpperCase()];
  if (!id || !/^price_[a-zA-Z0-9_]+$/.test(id)) reject(503, 'TEST_PRICE_UNCONFIGURED');
  return id;
}
export const invoiceReceipt = z
  .strictObject({
    id: z.string().regex(/^in_[\w]+$/),
    currency: z.literal('usd'),
    status: z.enum(['draft', 'open', 'paid', 'uncollectible', 'void']),
    paid: z.number().int().min(0).max(2147483647),
    refunded: z.number().int().min(0).max(2147483647),
    disputed: z.boolean(),
    issued: z.number().int().positive(),
  })
  .refine((row) => row.refunded <= row.paid);
export type InvoiceReceipt = z.infer<typeof invoiceReceipt>;
export type BillingSnapshot = {
  subscription: string;
  customer: string;
  reservation: string;
  price: string;
  currency: string;
  quantity: number;
  unit: number | null;
  interval: string | undefined;
  periodEnd: number;
  status: string;
  cancelAt: number | null;
  ended: number | null;
  latest: string | null;
  receipts: InvoiceReceipt[];
};
export interface BillingProvider {
  customer(account: Account): Promise<string>;
  checkout(account: Account): Promise<{ id: string; url: string | null; status: string | null }>;
  current(account: Account): Promise<BillingSnapshot | null>;
  cancel(account: Account): Promise<void>;
  chargeCustomer(id: string): Promise<string | null>;
}
