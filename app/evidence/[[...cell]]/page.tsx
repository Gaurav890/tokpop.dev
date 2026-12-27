import { notFound } from 'next/navigation';
import { evidenceDetail, sampleEntries, releasedCells } from '../../../lib/public-decision-view';
import { DecisionLayout } from '../../ui/decision-layout';
import Link from '../../ui/native-link';
export const dynamic = 'force-dynamic';
type Props = { params: Promise<{ cell?: string[] }> };
export default function Evidence(props: Props) {
  if (process.env.TOKPOP_DECISIONS !== '1') notFound();
  return evidenceView(props);
}
async function evidenceView(props: Props) {
  const parts = (await props.params).cell ?? [];
  if (!parts.length) {
    const cells = await releasedCells().catch(() => null);
    return (
      <DecisionLayout>
        <h1>Dependency evidence</h1>
        <p>Browse the frozen example or compare currently reviewed releases.</p>
        <section>
          <h2>Reviewed releases</h2>
          {cells?.length ? (
            <ul>
              {cells.map((c) => (
                <li key={c.release + c.cell}>
                  <Link href={'/evidence/' + c.release + '/' + c.cell}>
                    {c.name} · {c.profile}
                  </Link>{' '}
                  · {c.state}
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {cells === null
                ? 'Evidence service unavailable.'
                : 'No independently reviewed releases available.'}
            </p>
          )}
        </section>
        <div className="dec-grid">
          {sampleEntries.map((c) => (
            <article className="dec-card" key={c.artifact_id}>
              <small>Worked example</small>
              <h2>{c.artifact.name}</h2>
              <Link href={'/evidence/example-r18/' + c.cells[0].evidence.cell}>
                Inspect required behavior
              </Link>
            </article>
          ))}
        </div>
        <p>
          <Link href="/resolve?mode=reviewed">Compare reviewed releases</Link>
        </p>
      </DecisionLayout>
    );
  }
  if (parts.length !== 2) notFound();
  const item = await evidenceDetail(parts[0], parts[1]);
  if (!item) notFound();
  const e = item.evidence;
  return (
    <DecisionLayout>
      <small>{item.state === 'sample' ? 'Frozen fictional example' : item.state + ' release'}</small>
      <h1>
        {item.name} {item.version}
      </h1>
      <h2>
        {e.keep_ids === 'fail'
          ? 'Required behavior failed'
          : e.keep_ids === 'pass'
            ? 'Leading zeros preserved'
            : 'Required behavior unverified'}
      </h2>
      <p>
        Expected <code>{'"00123"'}</code>.{' '}
        {e.keep_ids === 'fail'
          ? 'The parser changed the account identifier.'
          : e.keep_ids === 'pass'
            ? 'The identifier retained its string type and leading zeros.'
            : 'No verified result is available.'}
      </p>
      <dl className="dec-card">
        <dt>Parent cases</dt>
        <dd>
          {e.passed} passed out of {e.parents}, with {e.repetitions} repetitions
        </dd>
        <dt>Tested environment</dt>
        <dd>{e.profile}</dd>
        <dt>Adapter and configuration</dt>
        <dd>
          {e.adapter} · coerce = {String(e.options.coerce)}
        </dd>
        <dt>Observed</dt>
        <dd>{e.observed_at}</dd>
        <dt>Evidence expires</dt>
        <dd>{e.expires_at}</dd>
      </dl>
      <Link href={item.state === 'sample' ? '/resolve' : '/resolve?mode=reviewed'}>
        Re-evaluate this task
      </Link>
    </DecisionLayout>
  );
}
