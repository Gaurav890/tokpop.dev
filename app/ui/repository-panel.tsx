'use client';
import { useEffect, useState } from 'react';
import Link from './native-link';
import { AdmissionPanel } from './admission-panel';
import { BranchHistory } from './branch-history';
type Inventory = { id: string; name: string; importer: string; version: string | null; source: string };
import { AssertionPanel } from './assertion-panel';
type Data = {
  proofEnabled: boolean;
  receiptsEnabled?:boolean;
  admissionEnabled: boolean;
  reconciliationEnabled: boolean;
  target: string;
  role: string;
  setup: null | {
    inventory_digest: string;
    base_oid: string;
    fresh: boolean;
    classification: null | Record<string, string>;
    checked_at: string;
    observation: {
      name: string;
      default_branch: string | null;
      manager: string | null;
      items: Inventory[];
      issues: string[];
      rules: { status: string; bypass: string; reason: string };
    };
  };
  previews: { id: string; pr: number; head_oid: string; outcome: { result: string }; state: string }[];
};
export function RepositoryPanel({ tenant, repository }: { tenant: string; repository: string }) {
  const endpoint = '/api/v2/repositories/' + tenant + '/' + repository;
  const [data, setData] = useState<Data | null>(null),
    [message, setMessage] = useState('Loading repository…'),
    [change, setChange] = useState(0),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    fetch(endpoint, { cache: 'no-store', signal: c.signal })
      .then(async (r) => {
        if (!r.ok) throw Error('Repository unavailable. Check your sign-in and App access.');
        const v = await r.json();
        if (!c.signal.aborted) {
          setData(v);
          setMessage('');
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) setMessage(e.message);
      });
    return () => c.abort();
  }, [endpoint, change]);
  async function send(body: unknown) {
    setBusy(true);
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok)
        throw Error(
          r.status === 409
            ? 'The inventory changed. Inspect the current base again.'
            : 'Inspection unavailable. Check owner access, the target branch and installation permissions.',
        );
      setData(null);
      setMessage('Loading repository…');
      setChange((v) => v + 1);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const s = data?.setup,
    root = '/org/' + tenant + '/repositories/' + repository;
  return (
    <>
      {message && <p role="status">{message}</p>}
      {data && (
        <>
          <p>
            Target <strong>{data.target}</strong>
          </p>
          <div className="dec-actions">
            {data.role === 'owner' && (
              <button disabled={busy} onClick={() => send({ op: 'scan' })}>
                Inspect inventory and verify rule
              </button>
            )}
            <Link href={root + '/reviews'}>Reviews</Link>
            <Link href={root + '/policies'}>Policy</Link>
            <Link href={root + '/audit'}>Audit</Link>
          </div>
          {data.proofEnabled && (
            <AssertionPanel endpoint={endpoint + '/assertions'} owner={data.role === 'owner'} receiptRoot={data.receiptsEnabled?'/org/'+tenant+'/integrations/':undefined}/>
          )}
          {data.reconciliationEnabled && <BranchHistory endpoint={endpoint + '/reconciliation'} />}
          {data.admissionEnabled && (
            <AdmissionPanel endpoint={endpoint + '/admission'} owner={data.role === 'owner'} />
          )}
          {s && (
            <>
              <section className="dec-card">
                <h2>Branch rule</h2>
                <p>
                  {s.fresh ? 'Rule ' + s.observation.rules.status : 'Verification stale'} · Bypass visibility{' '}
                  {s.observation.rules.bypass}
                </p>
                <p>{s.observation.rules.reason}</p>
                <p>
                  Default branch {s.observation.default_branch ?? 'unknown'}. Last checked{' '}
                  <time>{s.checked_at}</time>. Admission canaries and owner activation are separate gates.
                </p>
                <a href={'https://github.com/' + s.observation.name + '/settings/rules'}>Open GitHub rules</a>
              </section>
              <section>
                <h2>Initial inventory</h2>
                <p>
                  {s.observation.manager ?? 'Unsupported manager'} · Base <code>{s.base_oid}</code>
                </p>
                {s.observation.issues.length > 0 && (
                  <p>
                    Resolve the lockfile or workspace issue and inspect again.{' '}
                    {s.observation.issues.join(', ')}
                  </p>
                )}
                <form
                  className="dec-card"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send({
                      op: 'classify',
                      classification: {
                        digest: s.inventory_digest,
                        items: Object.fromEntries(new FormData(e.currentTarget)),
                      },
                    });
                  }}
                >
                  {s.observation.items.map((i) => (
                    <label key={i.id}>
                      {i.importer} · {i.name} {i.version ?? i.source}
                      <select
                        required
                        name={i.id}
                        defaultValue={s.classification?.[i.id] ?? ''}
                        disabled={data.role !== 'owner'}
                      >
                        <option disabled value="">
                          Classify this dependency
                        </option>
                        <option value="existing">Existing inventory</option>
                        <option value="needs_review">Needs review</option>
                      </select>
                    </label>
                  ))}
                  {data.role === 'owner' && !s.observation.issues.length && (
                    <button disabled={busy}>Save inventory classification</button>
                  )}
                </form>
              </section>
            </>
          )}
          <section>
            <h2>Last 14 days of preview</h2>
            {data.previews.length ? (
              <ul>
                {data.previews.map((p) => (
                  <li key={p.id}>
                    PR #{p.pr} · <code>{p.head_oid.slice(0, 12)}</code> · {p.outcome.result} · {p.state}
                  </li>
                ))}
              </ul>
            ) : (
              <p>
                No pull requests evaluated yet. Use a test branch to compare a valid locked change and a
                change with a missing lockfile.
              </p>
            )}
          </section>
        </>
      )}
    </>
  );
}
