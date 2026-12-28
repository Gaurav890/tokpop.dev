'use client';
import { useEffect, useState } from 'react';
import type { organizationCoverage } from '../../db/coverage';
import Link from './native-link';
type Report = Awaited<ReturnType<typeof organizationCoverage>>;
const labels = {
  early: 'Chosen before PR',
  review: 'Caught at review',
  exception: 'Approved exceptions',
  unmatched: 'Unmatched',
  timing_unknown: 'Admitted with unknown timing',
  remove: 'Removals',
  revert: 'Reverts',
  transitive: 'Transitive-only updates',
  noop: 'No-op integrations',
};
const pct = (value: number | null) => (value === null ? 'Insufficient data' : value + '%');
const duration = (v: number | null) => (v == null ? 'Insufficient data' : Math.round(v * 100) / 100 + ' min');
export function CoveragePanel({ tenant }: { tenant: string }) {
  const [query, setQuery] = useState(''),
    [report, setReport] = useState<Report | null>(null),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [version, setVersion] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    fetch('/api/v2/coverage/' + tenant + '?' + query, { cache: 'no-store', signal: c.signal })
      .then(async (r) => {
        if (!r.ok)
          throw Error(
            r.status === 401
              ? 'Sign in to open organization coverage.'
              : r.status === 422
                ? 'Check the date range and filters.'
                : 'Coverage is unavailable for this selection.',
          );
        const data = await r.json();
        if (!c.signal.aborted) {
          setError('');
          setReport(data);
        }
      })
      .catch((e) => {
        if (!c.signal.aborted) {
          setReport(null);
          setError(e.message);
        }
      });
    return () => c.abort();
  }, [tenant, query, version]);
  const changePage = (n: number) => {
    const params = new URLSearchParams(query);
    params.set('page', String(n));
    if (query !== params.toString()) {
      setError('');
      setReport(null);
      setQuery(params.toString());
    }
  };
  async function save(body: Record<string, unknown>) {
    try {
      const r = await fetch('/api/v2/coverage/' + tenant, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw Error();
      setNotice('Review measurement saved.');
      setVersion((v) => v + 1);
    } catch {
      setNotice('Unable to save the measurement. A fresh owner sign-in is required.');
    }
  }
  return (
    <>
      <form
        className="dec-form"
        onSubmit={(e) => {
          e.preventDefault();
          const params = new URLSearchParams();
          for (const [k, v] of new FormData(e.currentTarget)) if (v) params.set(k, String(v));
          if (query !== params.toString()) {
            setError('');
            setReport(null);
            setQuery(params.toString());
          }
        }}
      >
        <label>
          From (UTC)
          <input type="date" name="from" />
        </label>
        <label>
          Through (UTC)
          <input type="date" name="to" />
        </label>
        <label>
          Repository ID
          <input name="repository" inputMode="numeric" pattern="[1-9][0-9]*" />
        </label>
        <label>
          Target branch
          <input name="target" />
        </label>
        <label>
          Task
          <input name="task" placeholder="All tasks" />
        </label>
        <label>
          Client source
          <select name="source">
            <option value="">All sources</option>
            <option value="linked-client">Linked client</option>
            <option value="unknown">Unknown</option>
          </select>
        </label>
        <label>
          Change category
          <select name="category">
            <option value="">All changes</option>
            {Object.entries(labels).map(([key, label]) => (
              <option value={key} key={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button>Apply filters</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!report && !error && <p role="status">Loading coverage…</p>}
      {report && (
        <>
          <p>
            {report.from} through {report.to} · {report.total} landed choices
          </p>
          <a href="#coverage-gaps">Show gaps ({report.gaps.length})</a>
          <section id="coverage-gaps">
            <h2>History gaps</h2>
            {report.gaps.length ? (
              <>
                <p>Complete coverage percentages are withheld for this selection.</p>
                <ul>
                  {report.gaps.map((g, i) => (
                    <li key={i}>
                      Repository {g.repository} · {g.target} · {g.reason}{' '}
                      {g.created_at && new Date(g.created_at).toISOString().slice(0, 10)}{' '}
                      {g.head_oid && <code>{g.head_oid.slice(0, 10)}</code>}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p>No history gaps in the selected interval.</p>
            )}
          </section>
          <section>
            <h2>Dependency choices</h2>
            <dl>
              {Object.entries(labels).map(([key, label]) => (
                <div key={key}>
                  <dt>{label}</dt>
                  <dd>{report.counts[key as keyof typeof labels]}</dd>
                </div>
              ))}
            </dl>
            <p>
              Chosen early · {report.counts.early} of {report.total} · {pct(report.earlyPercent)}
            </p>
            <p>
              Admitted · {report.admitted} of {report.total} · {pct(report.admissionPercent)}
            </p>
            <p>
              Required rule verified · {report.required} of {report.total} · {pct(report.requiredPercent)}
            </p>
            <p>
              Unknown rule evidence on {report.unknownRule} admitted choices. Unknown decision timing on{' '}
              {report.unknownTiming}. Verified reuse on {report.reuse}.
            </p>
            {!report.total && (
              <p>
                Example fixture · 60 early choices, 20 at review, 5 exceptions and 15 unmatched give 85
                admitted out of 100.
              </p>
            )}
          </section>
          <section>
            <h2>Review time</h2>
            <p>
              Median elapsed time to correction · {duration(report.times.fix_minutes)} (
              {report.times.fix_samples} observations)
            </p>
            <p>
              Median customer-measured review · {duration(report.times.review_minutes)} (
              {report.times.review_samples} measurements)
            </p>
          </section>
          <section>
            <h2>Repository timeline</h2>
            {report.targets.map((t) => (
              <article key={t.repository}>
                <h3>
                  <Link href={'/org/' + tenant + '/repositories/' + t.repository}>
                    Repository {t.repository}
                  </Link>{' '}
                  · {t.target}
                </h3>
                <p>
                  Last observed commit · <code>{t.lastCommit ?? 'Pending'}</code>
                </p>
                <p>
                  Owner · {t.owner ?? 'Unrecorded'} · Rule · {t.rule?.reason ?? 'Unobserved'}{' '}
                  {t.checked && new Date(t.checked).toISOString()} {t.checked && !t.fresh && '· stale'} ·
                  Bypass visibility · {t.rule?.bypass ?? 'unknown'}
                </p>
                <p>
                  Customer review baseline · {duration(t.baselineMinutes)} ({t.sampleCount ?? 0} samples) ·
                  Measured median · {duration(t.measured)} ({t.measuredCount} samples)
                </p>
                {report.rules
                  .filter((r) => r.repository === t.repository)
                  .map((r) => (
                    <p key={r.id}>
                      {new Date(r.observed_at).toISOString()} ·{' '}
                      {r.checked_at ? (r.rule?.reason ?? 'Rule unobserved') : 'Rule verification invalidated'}
                    </p>
                  ))}
                {t.role === 'owner' && (
                  <details>
                    <summary>Record baseline</summary>
                    <form
                      className="dec-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        void save({
                          op: 'baseline',
                          repository: t.repository,
                          minutes: Number(f.get('minutes')),
                          samples: Number(f.get('samples')),
                        });
                      }}
                    >
                      <label>
                        Review minutes
                        <input required type="number" min="0" max="10080" name="minutes" />
                      </label>
                      <label>
                        Sample count
                        <input required type="number" min="1" name="samples" />
                      </label>
                      <button>Save baseline</button>
                    </form>
                  </details>
                )}
              </article>
            ))}
          </section>
          <section>
            <h2>Landed changes</h2>
            {report.changes.map((c) => (
              <article key={[c.repository, c.epoch, c.landed_oid, c.importer, c.name].join('/')}>
                <h3>
                  {c.name ?? 'No direct change'} · {labels[c.category as keyof typeof labels]}
                </h3>
                <p>
                  {new Date(c.event_at).toISOString()} · Repository {c.repository} · {c.target} ·{' '}
                  <code>{c.landed_oid.slice(0, 12)}</code> · {c.importer}{' '}
                  {c.pulls?.map((p: { number: number }) => '#' + p.number).join(', ')}
                </p>
                <p>
                  {c.task} · {c.source} · {c.reason ?? 'Matching admission'} · Review time{' '}
                  {duration(c.review_minutes)}
                </p>
                {c.name &&
                  report.targets.some((t) => t.repository === c.repository && t.role === 'owner') && (
                    <details>
                      <summary>Record review time</summary>
                      <form
                        className="dec-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void save({
                            op: 'review',
                            repository: c.repository,
                            epoch: c.epoch,
                            oid: c.landed_oid,
                            importer: c.importer,
                            name: c.name,
                            minutes: Number(new FormData(e.currentTarget).get('minutes')),
                          });
                        }}
                      >
                        <label>
                          Measured minutes
                          <input required type="number" min="0" max="10080" name="minutes" />
                        </label>
                        <button>Save measurement</button>
                      </form>
                    </details>
                  )}
              </article>
            ))}
            <p>Page {report.page}</p>
            <button disabled={report.page === 1} onClick={() => changePage(report.page - 1)}>
              Previous
            </button>{' '}
            <button
              disabled={report.page * 50 >= Object.values(report.counts).reduce((a, b) => a + b, 0)}
              onClick={() => changePage(report.page + 1)}
            >
              Next
            </button>
          </section>
        </>
      )}
    </>
  );
}
