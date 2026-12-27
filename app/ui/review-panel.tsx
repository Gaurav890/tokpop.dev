'use client';
import { useEffect, useState } from 'react';
import type { Rules } from '../../packages/decision-contracts/src/policy';
import Link from './native-link';
type Item = { artifact: { name: string; version?: string }; importer: string; reasons: string[] };
type Review = {
  id: string;
  pr: number;
  item: Item;
  head_oid: string;
  policy_digest: string;
  expires_at: string;
  reason: string;
  requested_by: string;
  reviewed_by: string | null;
  state: string;
  redacted_note: string | null;
};
type Model = {
  role: string;
  user: string;
  cases: Review[];
  eligible: { evaluation: string; pr: number; head: string; index: number; item: Item }[];
  rules: Rules;
  effective: Rules;
  revision: number;
  etag: string;
  drafts: { id: string; rules: Rules; actor: string }[];
  events: { action: string; actor_id: string; resource_id: string; created_at: string }[];
};
type Sim = { draft: string; counts: Record<string, number>; coverage: string; sampled: number };
async function request(path: string, body?: unknown, etag?: string) {
  const r = await fetch(path, {
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(etag && { 'If-Match': '"' + etag + '"' }) },
          body: JSON.stringify(body),
        }),
  });
  const response = await r.json().catch(() => ({}));
  if (!r.ok)
    throw Error(
      r.status === 409
        ? 'This case or policy changed. Refresh to see its current state.'
        : String(response.error ?? 'This workspace is unavailable.')
            .replaceAll('_', ' ')
            .toLowerCase(),
    );
  return response;
}
export function ReviewPanel({
  tenant,
  repository,
  section,
}: {
  tenant: string;
  repository: string;
  section: 'reviews' | 'policies' | 'audit';
}) {
  const path = '/api/v2/repositories/' + tenant + '/' + repository + '/' + section,
    policy = '/api/v2/policies/' + tenant + '/';
  const [data, setData] = useState<Model | null>(null),
    [message, setMessage] = useState('Loading…'),
    [busy, setBusy] = useState(false);
  const [epoch, setEpoch] = useState(0),
    [edit, setEdit] = useState(''),
    [sim, setSim] = useState<Sim | null>(null);
  useEffect(() => {
    let active = true;
    request(path)
      .then((v) => {
        if (active) {
          setSim(null);
          setData(v);
          setEdit(JSON.stringify(v.rules, null, 2) ?? '');
          setMessage('');
        }
      })
      .catch((e) => {
        if (active) setMessage(e.message);
      });
    return () => {
      active = false;
    };
  }, [path, epoch]);
  async function act(job: () => Promise<unknown>, reload = true) {
    setBusy(true);
    setMessage('');
    try {
      await job();
      if (reload) {
        setData(null);
        setSim(null);
        setEpoch((i) => i + 1);
      }
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const root = '/org/' + tenant + '/repositories/' + repository;
  return (
    <>
      <nav className="dec-actions">
        <Link href={root}>Repository</Link>
        <Link href={root + '/reviews'}>Reviews</Link>
        <Link href={root + '/policies'}>Policy</Link>
        <Link href={root + '/audit'}>Audit</Link>
      </nav>
      <p role="status">{message}</p>
      {data && section === 'reviews' && (
        <>
          <section>
            <h2>Changes eligible for review</h2>
            {!data.eligible.length && <p>No reviewable dependency changes.</p>}
            {data.eligible.map((c) => (
              <form
                key={c.evaluation + c.index}
                className="dec-card"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  const note = String(form.get('note') ?? '').trim();
                  void act(() =>
                    request(path, {
                      op: 'request',
                      evaluation: c.evaluation,
                      item: c.index,
                      hours: Number(form.get('hours')),
                      reason: 'UNMAPPED_TASK',
                      ...(note && { note }),
                    }),
                  );
                }}
              >
                <h3>
                  PR #{c.pr} · {c.item.artifact.name} {c.item.artifact.version}
                </h3>
                <p>
                  {c.item.importer} · Unmapped task · <code>{c.head.slice(0, 12)}</code>
                </p>
                <label>
                  Expiry in hours
                  <input required type="number" name="hours" min="1" max="24" defaultValue="4" />
                </label>
                <label>
                  Optional redacted note
                  <input name="note" maxLength={240} />
                </label>
                <button disabled={busy || data.role === 'viewer'}>Request independent review</button>
              </form>
            ))}
          </section>
          <section>
            <h2>Cases</h2>
            {!data.cases.length && <p>No cases for this repository.</p>}
            {data.cases.map((c) => (
              <article key={c.id} className="dec-card">
                <h3>
                  {c.item.artifact.name} {c.item.artifact.version} · {c.state}
                </h3>
                <p>
                  PR #{c.pr} · {c.item.importer} · {c.reason}
                </p>
                <p>
                  Requested by {c.requested_by}. Expires {c.expires_at}.{' '}
                  {c.reviewed_by && 'Reviewed by ' + c.reviewed_by + '.'}
                </p>
                <p>
                  Head <code>{c.head_oid.slice(0, 12)}</code> · Policy{' '}
                  <code>{c.policy_digest.slice(0, 12)}</code>
                </p>
                {c.redacted_note && <p>{c.redacted_note}</p>}
                {c.state === 'pending' &&
                  (['owner', 'reviewer'].includes(data.role) && data.user !== c.requested_by ? (
                    <div className="dec-actions">
                      <button
                        disabled={busy}
                        onClick={() =>
                          act(() => request(path, { op: 'approve', case: c.id, reason: 'BOUNDED_EXCEPTION' }))
                        }
                      >
                        Approve once
                      </button>
                      <button
                        disabled={busy}
                        onClick={() =>
                          act(() => request(path, { op: 'reject', case: c.id, reason: 'CORRECT_DEPENDENCY' }))
                        }
                      >
                        Reject and request correction
                      </button>
                    </div>
                  ) : (
                    <p>An independent owner or reviewer with write access must act.</p>
                  ))}
              </article>
            ))}
          </section>
        </>
      )}
      {data && section === 'policies' && (
        <>
          <p>Published repository revision {data.revision}.</p>
          <details>
            <summary>Effective policy including parent rules</summary>
            <pre>{JSON.stringify(data.effective, null, 2)}</pre>
          </details>
          {['owner', 'editor'].includes(data.role) && (
            <section>
              <h2>Draft rules</h2>
              <form
                className="dec-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(() => request(policy + 'draft', { repository, rules: JSON.parse(edit) }));
                }}
              >
                <label>
                  Repository policy JSON
                  <textarea rows={13} cols={70} value={edit} onChange={(e) => setEdit(e.target.value)} />
                </label>
                <button disabled={busy}>Create draft</button>
              </form>
              {data.drafts.map((d) => (
                <article key={d.id} className="dec-card">
                  <h3>Draft by {d.actor}</h3>
                  <details>
                    <summary>Inspect draft rules</summary>
                    <pre>{JSON.stringify(d.rules, null, 2)}</pre>
                  </details>
                  <button
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        const v = await request(policy + 'simulate', { repository, draft: d.id });
                        setSim({ ...v, draft: d.id });
                      }, false)
                    }
                  >
                    Simulate on retained changes
                  </button>
                  {sim?.draft === d.id && (
                    <>
                      <p>
                        Last 30 days · {sim.sampled} observations · {sim.coverage} coverage
                      </p>
                      <dl>
                        {Object.entries(sim.counts).map(([key, n]) => (
                          <div key={key}>
                            <dt>{key.replaceAll('_', ' ')}</dt>
                            <dd>{n}</dd>
                          </div>
                        ))}
                      </dl>
                      <button
                        disabled={busy}
                        onClick={() =>
                          act(() =>
                            request(
                              policy + 'publish',
                              { repository, draft: d.id, expected_revision: data.revision },
                              data.etag,
                            ),
                          )
                        }
                      >
                        Publish reviewed revision
                      </button>
                    </>
                  )}
                </article>
              ))}
            </section>
          )}
        </>
      )}
      {data && section === 'audit' && (
        <section>
          {!data.events.length ? (
            <p>No retained repository audit events.</p>
          ) : (
            <ol>
              {data.events.map((v, i) => (
                <li key={i}>
                  {v.created_at} · {v.actor_id} · {v.action} · {v.resource_id}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      <button disabled={busy} onClick={() => setEpoch((i) => i + 1)}>
        Refresh
      </button>
    </>
  );
}
