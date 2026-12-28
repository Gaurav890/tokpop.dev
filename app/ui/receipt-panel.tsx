'use client';
import { useState } from 'react';
import type { PrivateReceipt } from '@/db/run-receipts';
import { usePrivateRead } from './private-read';
import Link from './native-link';
export const readable = (s: string) => s.replaceAll('_', ' ').toLowerCase();
export function ReceiptContent({ r }: { r: PrivateReceipt }) {
  return (
    <>
      <section aria-label="Delivery proof">
        <h2>{readable(r.outcome)}</h2>
        <p>{readable(r.reason)}</p>
        {r.checked && (
          <p>
            Last proof check <time dateTime={r.checked}>{r.checked}</time> · {readable(r.durability)}
          </p>
        )}
      </section>
      {r.view === 'receipt' && (
        <>
          <section>
            <h2>Recorded effort</h2>
            <p>
              {readable(r.state)} · {r.coverage} coverage · {r.usage.events} unique events ·{' '}
              {r.usage.revisions} event revisions
            </p>
            {r.gaps.length > 0 && <p>Missing evidence · {r.gaps.map(readable).join(', ')}</p>}
            <dl>
              {Object.entries(r.usage.quantities).map(([key, q]) => (
                <div key={key}>
                  <dt>{key === 'reasoning_subset' ? 'Reasoning included in output' : readable(key)}</dt>
                  <dd>
                    {q.known ?? 'Unknown'}
                    {q.missing > 0 ? ' · missing in ' + q.missing + ' events' : ''}
                  </dd>
                </div>
              ))}
            </dl>
            <p>
              Measured duration ·{' '}
              {r.usage.durationMs === null ? 'Unknown' : Math.round(r.usage.durationMs / 1000) + ' seconds'}
            </p>
          </section>
          <section>
            <h2>Attempts</h2>
            <ol>
              {r.segments.map((s) => (
                <li key={s.segment + '/' + s.attempt}>
                  Attempt {s.attempt} · Segment {s.segment} · {s.artifact}
                  {r.sources
                    .filter((v) => v.attempt === s.attempt && v.segment === s.segment)
                    .map((v, i) => (
                      <p key={i}>
                        {v.source} · {v.model} · Adapter {v.adapter} · {v.basis}
                      </p>
                    ))}
                </li>
              ))}
            </ol>
          </section>
          <section>
            <h2>Costs</h2>
            {r.costs === null ? (
              <p>Repository cost access is required.</p>
            ) : (
              <>
                {!r.costs.matched.length && <p>No uniquely matched net charges are available.</p>}
                {r.costs.matched.map((g) => (
                  <div key={g.currency}>
                    <h3>Matched charges · {g.currency}</h3>
                    <p>
                      Model and dedicated CI ·{' '}
                      {g.modelAndCi.total !== null
                        ? g.modelAndCi.total + ' total'
                        : (g.modelAndCi.known ?? 'No') + ' known · total unavailable'}
                    </p>
                    {!!g.modelAndCi.missing.length && (
                      <p>Incomplete components · {g.modelAndCi.missing.map(readable).join(', ')}</p>
                    )}
                    <details>
                      <summary>Charges by attempt</summary>
                      <ul>
                        {g.attempts.map((a) => (
                          <li key={a.number}>
                            Attempt {a.number} ·{' '}
                            {a.total ?? (a.known === null ? 'Allocation unavailable' : a.known + ' known')}
                          </li>
                        ))}
                      </ul>
                    </details>
                    <ul>
                      {g.components.map((c) => (
                        <li key={c.component}>
                          {readable(c.component)} ·{' '}
                          {c.total !== null
                            ? c.total + ' complete'
                            : c.known !== null
                              ? c.known + ' known · total unavailable'
                              : 'Amount unavailable'}
                          {c.revisions.length > 0 && (
                            <details>
                              <summary>Statement revisions</summary>
                              <ul>
                                {c.revisions.map((v) => (
                                  <li key={v}>
                                    Window {v.split('@')[0].slice(0, 12)} · revision {v.split('@')[1]}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                {r.costs.provisional.map((l, i) => (
                  <p key={i}>
                    {readable(l.component)} · {l.currency} {l.amount} before credits · revision {l.revision}
                  </p>
                ))}
                {r.costs.estimate && (
                  <p>
                    Model estimate · {r.costs.estimate.currency}{' '}
                    {r.costs.estimate.amount ?? r.costs.estimate.known_amount ?? 'unavailable'} ·{' '}
                    {r.costs.estimate.coverage} · rate {r.costs.estimate.revision}
                  </p>
                )}
              </>
            )}
          </section>
        </>
      )}
    </>
  );
}
export function ReceiptPanel({ tenant, run }: { tenant: string; run: string }) {
  const url = '/api/v2/receipts/' + tenant + '/' + run,
    { data, message, refresh } = usePrivateRead<PrivateReceipt>(url);
  const [action, setAction] = useState('');
  return (
    <>
      <p role="status">{message || action}</p>
      {data && (
        <>
          <ReceiptContent r={data} />
          <div className="dec-actions">
            <Link href={url + '?export=json'}>Download JSON</Link>
            <Link href={url + '?export=csv'}>Download CSV</Link>
            <Link href={'/org/' + tenant + '/costs'}>Workspace costs</Link>
          </div>
          {data.view === 'receipt' && data.own && (
            <details>
              <summary>Correct or remove this receipt</summary>
              <p>
                Inspect the source with <code>tokpop run show RUN_ID</code>. Review any correction locally
                before sharing it. <code>tokpop run purge RUN_ID</code> clears the local record.
              </p>
              <button
                onClick={async () => {
                  setAction('');
                  try {
                    const r = await fetch('/api/v2/runs/' + run + '/revoke', {
                      method: 'POST',
                      headers: { 'x-tokpop-tenant': tenant },
                    });
                    if (!r.ok) throw Error();
                    refresh();
                    setAction('Sharing revoked.');
                  } catch {
                    setAction('Could not revoke sharing. Check your sign-in and try again.');
                  }
                }}
              >
                Revoke workspace sharing
              </button>
            </details>
          )}
        </>
      )}
      <button onClick={refresh}>Refresh receipt</button>
    </>
  );
}
