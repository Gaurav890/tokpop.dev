'use client';
import { useEffect, useState } from 'react';
type Run = {
  id: string;
  head_oid: string;
  conclusion: string;
  result: string;
  issue: string | null;
  reasons: string[];
  items: { result: string; reasons: string[] }[];
  dependencies: string[];
};
type Status = {
  staged: boolean;
  pending: number;
  coverage: string;
  rule: { bypass: string; reason: string } | null;
  checked_at: string | null;
  runs: Run[];
};
export function AdmissionPanel({ endpoint, owner }: { endpoint: string; owner: boolean }) {
  const [data, setData] = useState<Status | null>(null),
    [message, setMessage] = useState(''),
    [version, setVersion] = useState(0),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    fetch(endpoint, { signal: ac.signal, cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) throw Error('Admission status unavailable.');
        const v = await r.json();
        if (!ac.signal.aborted) setData(v);
      })
      .catch((e) => {
        if (!ac.signal.aborted) setMessage(e.message);
      });
    return () => ac.abort();
  }, [endpoint, version]);
  async function update(body: object) {
    setBusy(true);
    setMessage('');
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok)
        throw Error(
          String((await r.json()).error ?? 'REQUEST_FAILED')
            .replaceAll('_', ' ')
            .toLowerCase(),
        );
      setVersion((v) => v + 1);
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h2>Admission checks</h2>
      {message && <p role="status">{message}</p>}
      {data && (
        <>
          <p>
            {data.staged ? 'Staged' : 'Preview only'} · Required coverage {data.coverage} · Bypass visibility{' '}
            {data.rule?.bypass ?? 'unknown'}
          </p>
          {data.pending > 0 && (
            <p role="status">{data.pending} pending admission rechecks. Earlier verdicts may change.</p>
          )}
          {data.rule && (
            <p>
              {data.rule.reason} · Last checked {data.checked_at ?? 'pending'}
            </p>
          )}
          {owner && !data.staged && (
            <>
              <p>
                The App will write a check on open pull requests for this target. Your repository
                administrator controls the required branch rule.
              </p>
              <button disabled={busy} onClick={() => update({ op: 'stage_admission' })}>
                Stage admission checks
              </button>
            </>
          )}
          {data.runs.length > 0 && (
            <ul>
              {data.runs.map((r) => (
                <li key={r.id}>
                  <details>
                    <summary>
                      <code>{r.head_oid.slice(0, 12)}</code> · {r.conclusion} · {r.issue ?? r.result}
                    </summary>
                    {r.reasons?.length > 0 && (
                      <p>{r.reasons.map((reason) => reason.replaceAll('_', ' ').toLowerCase()).join(', ')}</p>
                    )}
                    {r.items?.length > 0 && (
                      <ul>
                        {r.items.map((item, i) => (
                          <li key={i}>
                            {r.dependencies[i]} · {item.result} ·{' '}
                            {item.reasons
                              .map((reason) => reason.replaceAll('_', ' ').toLowerCase())
                              .join(', ')}
                          </li>
                        ))}
                      </ul>
                    )}
                  </details>
                </li>
              ))}
            </ul>
          )}
          {owner &&
            data.runs.some((r) => r.conclusion === 'failure') &&
            data.runs.some((r) => r.conclusion === 'success') && (
              <form
                className="dec-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const f = new FormData(event.currentTarget);
                  void update({
                    op: 'verify_admission',
                    failure: f.get('failure'),
                    success: f.get('success'),
                    blocked: true,
                  });
                }}
              >
                {(['failure', 'success'] as const).map((key) => (
                  <label key={key}>
                    {key === 'failure' ? 'Failing canary' : 'Passing correction'}
                    <select name={key} required>
                      {data.runs
                        .filter((r) => r.conclusion === key)
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.head_oid.slice(0, 12)} · {r.result}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
                <label>
                  <input type="checkbox" required />I observed the failing check prevent a merge.
                </label>
                <button disabled={busy}>Verify rule and canaries</button>
              </form>
            )}
        </>
      )}
    </section>
  );
}
