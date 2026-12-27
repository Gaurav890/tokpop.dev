'use client';
import { useEffect, useState } from 'react';
type History = {
  cursor: null | {
    cursor_oid: string;
    inventory: { items: unknown[]; issues: string[]; last_complete?: { oid: string; items: unknown[] } };
  };
  coverage: string;
  landings: { landed_oid: string; outcome: string; record: { changes: unknown[]; reason: string | null } }[];
  repairs?: { delivery: string; attempts: number }[];
  alerts: { reason: string; head_oid: string }[];
};
export function BranchHistory({ endpoint }: { endpoint: string }) {
  const [history, setHistory] = useState<History | null>(null),
    [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    fetch(endpoint, { cache: 'no-store', signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw Error();
        const v = await r.json();
        if (!abort.signal.aborted) setHistory(v);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [endpoint]);
  return (
    <section>
      <h2>Protected branch history</h2>
      {error && <p role="status">Branch history is unavailable.</p>}
      {history && (
        <>
          <p>
            Coverage {history.coverage}
            {history.cursor && (
              <>
                {' '}
                · Latest inventory <code>{history.cursor.cursor_oid.slice(0, 12)}</code> ·{' '}
                {history.cursor.inventory.issues.length
                  ? 'Inventory incomplete'
                  : history.cursor.inventory.items.length + ' direct dependencies'}
                {history.cursor.inventory.issues.length > 0 && history.cursor.inventory.last_complete && (
                  <>
                    {' '}
                    · Last complete inventory {history.cursor.inventory.last_complete.items.length}{' '}
                    dependencies at {history.cursor.inventory.last_complete.oid.slice(0, 12)}
                  </>
                )}
              </>
            )}
          </p>
          {history.alerts.length > 0 && (
            <>
              <h3>Changes requiring owner review</h3>
              <p>Inspect the final tree and open a corrective pull request if necessary.</p>
              <ul>
                {history.alerts.map((a) => (
                  <li key={a.head_oid + a.reason}>
                    {a.head_oid.slice(0, 12)} · {a.reason.replaceAll('_', ' ').toLowerCase()}
                  </li>
                ))}
              </ul>
            </>
          )}
          {Boolean(history.repairs?.length) && (
            <>
              <h3>Pending webhook redeliveries</h3>
              <ul>
                {history.repairs?.map((r) => (
                  <li key={r.delivery}>
                    {r.delivery} · {r.attempts} of 3 attempts
                    {r.attempts >= 3 ? ' · Inspect the original delivery in the GitHub App settings.' : ''}
                  </li>
                ))}
              </ul>
            </>
          )}
          <ul>
            {history.landings.map((l) => (
              <li key={l.landed_oid}>
                {l.landed_oid.slice(0, 12)} · {l.outcome.replaceAll('_', ' ')} · {l.record.changes.length}{' '}
                dependency changes
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
