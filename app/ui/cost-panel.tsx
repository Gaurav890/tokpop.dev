'use client';
import { useState } from 'react';
import type { costOverview, readCohort } from '@/db/cost-views';
import { usePrivateRead } from './private-read';
import { readable } from './receipt-panel';
import Link from './native-link';
type Overview = Awaited<ReturnType<typeof costOverview>>;
type Cohort = Awaited<ReturnType<typeof readCohort>>;
export function CostContent({
  tenant,
  data,
  select,
}: {
  tenant: string;
  data: Overview;
  select: (id: string) => void;
}) {
  return (
    <>
      <section>
        <h2>Your shared runs</h2>
        {data.runs.length ? (
          <ul>
            {data.runs.map((r) => (
              <li key={r.id}>
                <Link href={'/org/' + tenant + '/integrations/' + r.id}>
                  {r.started.slice(0, 16).replace('T', ' ')} UTC · {r.state}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>No shared runs are available to this account.</p>
        )}
      </section>
      <section>
        <h2>Workspace comparisons</h2>
        {!data.team ? (
          <p>Fixed workspace comparisons require a Team plan.</p>
        ) : !data.windows.length ? (
          <p>No fixed windows are available with your current cost access.</p>
        ) : (
          <ul>
            {data.windows.map((w) => (
              <li key={w.id}>
                <button onClick={() => select(w.id)}>
                  {w.from.slice(0, 10)} through {w.until.slice(0, 10)} (end exclusive)
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
function CohortResult({ url }: { url: string }) {
  const { data, message } = usePrivateRead<Cohort>(url);
  if (!data) return <p role="status">{message}</p>;
  const d = data.definition;
  return (
    <section aria-label="Selected cohort">
      <h2>
        {d.task} · {d.currency}
      </h2>
      <p>
        {data.from.slice(0, 10)} to {data.until.slice(0, 10)} (end exclusive) · {d.runtime} · {d.source} /{' '}
        {d.model} · {d.complexity} · {d.components.map(readable).join(', ')} · matched net charges
      </p>
      {data.reason ? (
        <p role="status">{readable(data.reason)}</p>
      ) : (
        data.options.map((s) => (
          <article key={s.artifact} className="dec-card">
            <h3>Artifact {s.artifact.slice(0, 12)}</h3>
            <p>
              {s.starts} starts · {s.successes} original-package successes · {s.deliveries} task deliveries ·{' '}
              {s.unknown} unresolved outcomes
            </p>
            <dl>
              {Object.entries({
                'Original package cost per success':
                  s.originalPerSuccess ?? (s.successes ? 'Unavailable' : 'No verified successes'),
                'Task cost per delivery': s.taskPerDelivery,
                'Known spend': s.known,
                'Failure spend': s.failureSpend,
                'First-pass successes': s.firstPass,
                'Unknown first pass': s.unknownFirstPass,
                Retries: s.retries,
                Switches: s.switches,
                'Median run cost': s.medianRun,
                '90th percentile run cost': s.p90Run,
                'Completely priced original starts': s.pricedOriginal,
                'Completely priced task starts': s.pricedTasks,
                'Median delivery duration (ms)': s.medianDurationMs,
              }).map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v ?? 'Unavailable'}</dd>
                </div>
              ))}
            </dl>
          </article>
        ))
      )}
    </section>
  );
}
export function CostPanel({ tenant }: { tenant: string }) {
  const url = '/api/v2/costs/' + tenant,
    { data, message, refresh } = usePrivateRead<Overview>(url);
  const [id, select] = useState('');
  return (
    <>
      <p role="status">{message}</p>
      {data && <CostContent data={data} tenant={tenant} select={select} />}
      {data?.windows.some((w) => w.id === id) && <CohortResult key={id} url={url + '?cohort=' + id} />}
      <button onClick={refresh}>Refresh costs</button>
    </>
  );
}
