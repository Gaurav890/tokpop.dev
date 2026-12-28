'use client';
import { useState } from 'react';
import { usePrivateRead } from './private-read';
import type { readBilling } from '@/db/billing';
type Data = Awaited<ReturnType<typeof readBilling>>;
const money = (amount: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount / 100);
export function BillingPanel({ tenant }: { tenant: string }) {
  const { data, message: status, refresh } = usePrivateRead<Data>('/api/v2/billing/' + tenant);
  const [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  if (!data) return <p role="status">{status}</p>;
  if (!data.invoices) return <p>Billing contact · {data.owners.join(', ')}</p>;
  async function send(body: Record<string, unknown>) {
    setBusy(true);
    setMessage('');
    try {
      const res = await fetch('/api/v2/billing/' + tenant, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error ?? 'REQUEST_FAILED');
      if (result.url && new URL(result.url).origin === 'https://checkout.stripe.com')
        window.location.assign(result.url);
      else {
        setMessage(result.state ?? 'Slot released');
        refresh();
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <p>
        {data.plan} · {data.state} · {data.occupied} of {data.capacity} protected slots occupied
      </p>
      {data.periodEnd && (
        <p>
          Current term ends {new Date(data.periodEnd).toISOString().slice(0, 10)}. Plan price{' '}
          {money(data.priceMinor)} per {data.interval}. Applicable tax appears at checkout.
        </p>
      )}
      {data.checkoutEnabled &&
        ['free', 'pending', 'ended', 'safety', 'service_ended'].includes(data.state) && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void send({ op: 'checkout', plan: f.get('plan'), interval: f.get('interval') });
            }}
          >
            <label>
              Plan{' '}
              <select name="plan">
                <option value="pro">Pro · $12 monthly or $120 annually · 1 protected slot</option>
                <option value="team">Team · $149 monthly or $1,490 annually · 10 protected slots</option>
              </select>
            </label>
            <label>
              Term{' '}
              <select name="interval">
                <option value="month">Monthly</option>
                <option value="year">Annually</option>
              </select>
            </label>
            <p>
              A repository administrator must configure the required check. At the end of service, protection
              continues for 30 days, then reports failure until the rule is removed or service resumes.
            </p>
            <button disabled={busy}>Open test checkout</button>
          </form>
        )}
      <h2>Invoices</h2>
      {data.invoices.length ? (
        <ul>
          {data.invoices.map((r) => (
            <li key={r.invoice_id}>
              {new Date(r.issued_at).toISOString().slice(0, 10)} · {r.status} · {money(r.paid_minor)} paid ·{' '}
              {money(r.refunded_minor)} refunded{r.disputed && ' · disputed'}
            </li>
          ))}
        </ul>
      ) : (
        <p>No invoices yet.</p>
      )}
      {data.slots?.map((s) => (
        <p key={s.repository}>
          Repository {s.repository} · {s.target}{' '}
          <button disabled={busy} onClick={() => void send({ op: 'release', repository: s.repository })}>
            Verify rule removal and release slot
          </button>
        </p>
      ))}
      {data.notices.map((n) => (
        <p key={n.kind}>{n.kind.replaceAll('_', ' ')}</p>
      ))}
      {['active', 'past_due', 'renewal_pending'].includes(data.state) &&
        (data.occupied === 0 || data.role === 'owner') && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send({ op: 'cancel', retained: data.slots?.map((s) => s.repository) ?? [] });
            }}
          >
            <p>
              Remove the required check in GitHub before releasing a protected slot. Retained targets enter
              the 30-day safety transition after the paid term.
            </p>
            <label>
              <input type="checkbox" required /> I confirm the retained targets and cancellation at term end.
            </label>
            <button disabled={busy}>Schedule cancellation</button>
          </form>
        )}
      <p role="status">{message}</p>
    </section>
  );
}
