import { comparison, publicLink, type Comparison } from '../../lib/public-decision-view';
import { CopyPublic } from './copy-public';
import { DecisionLayout } from './decision-layout';
import Link from './native-link';
import { lowerBound } from '../../packages/decision-contracts/src/decision';
const reasons: Record<string, string> = {
  ID_COERCION: 'Leading zeros were lost.',
  MANDATORY_PASS: 'All required behavior checks passed.',
  LOW_BOUND: 'Pass-rate confidence is below the required threshold.',
  EVIDENCE_MISSING: 'No reviewed evidence for this configuration.',
  EVIDENCE_STALE: 'The evidence has expired.',
  EVIDENCE_WITHDRAWN: 'The evidence was withdrawn.',
  HARD_DENIAL: 'Excluded by policy.',
};
export async function DecisionResolver({
  runtime,
  mode,
  home = false,
}: {
  runtime: string;
  mode: string;
  home?: boolean;
}) {
  let result: Comparison | null = null,
    unavailable = false;
  try {
    result = await comparison(runtime, mode);
  } catch {
    unavailable = true;
  }
  const sample = mode === 'sample';
  return (
    <DecisionLayout>
      <h1>{home ? 'Choose a dependency you can verify.' : 'Compare dependency versions'}</h1>
      <p>
        Read a CSV account export and keep <code>00123</code> as a string. Compare the same required behavior
        across exact package versions.
      </p>
      <form action="/resolve" className="dec-form">
        <label>
          Task
          <select name="task">
            <option value="csv.parse@1">Read CSV records</option>
          </select>
        </label>
        <label>
          Runtime and platform
          <select name="runtime" defaultValue={runtime}>
            <option value="24">Node 24.12 · ESM · Linux x64</option>
            <option value="22">Node 22.13 · ESM · Linux x64</option>
            <option value="other">Other runtime</option>
          </select>
        </label>
        <label>
          Evidence
          <select name="mode" defaultValue={mode}>
            <option value="sample">Worked example</option>
            <option value="reviewed">Reviewed releases</option>
          </select>
        </label>
        <input type="hidden" name="require" value="keep_ids" />
        <button>Compare versions</button>
      </form>
      <section aria-label="Comparison result">
        <h2>
          {unavailable
            ? 'Evidence temporarily unavailable'
            : !result
              ? 'No current evidence for this runtime'
              : result.action === 'review'
                ? 'Review needed'
                : result.action === 'no_match'
                  ? 'No eligible dependency'
                  : sample
                    ? 'Worked example'
                    : 'Reviewed result'}
        </h2>
        <p>
          {unavailable
            ? 'Retry when the evidence service is available.'
            : sample
              ? ['Fictional packages from a frozen example.', result?.action === 'review' && result.next]
                  .filter(Boolean)
                  .join(' ')
              : (result?.next ?? 'Choose a tested configuration or request manual review in your workspace.')}
        </p>
        {result && (
          <div className="dec-grid">
            {result.candidates.map((c) => {
              const e = c.evidence;
              return (
                <article key={c.artifact_id} className="dec-card">
                  <small>{c.artifact_id === result.selected_id ? 'Selected' : c.status}</small>
                  <h3>
                    {c.artifact.name} {c.artifact.source === 'registry' && c.artifact.version}
                  </h3>
                  <p>{c.reasons.map((r) => reasons[r] ?? r.replaceAll('_', ' ').toLowerCase()).join(' ')}</p>
                  {e && (
                    <>
                      <p>
                        {e.passed} of {e.parents} parent cases passed ·{' '}
                        {(lowerBound(e.passed, e.parents) * 100).toFixed(1)}% lower bound
                      </p>
                      <Link href={'/evidence/' + e.release + '/' + e.cell}>Inspect evidence</Link>
                      {!sample &&
                        c.artifact_id === result.selected_id &&
                        c.status === 'eligible' &&
                        c.artifact.source === 'registry' && (
                          <p>
                            <CopyPublic
                              label="Copy exact version"
                              value={c.artifact.name + '@' + c.artifact.version}
                            />
                            <br />
                            Use the tested option <code>coerce: false</code>.
                            {process.env.TOKPOP_RUN_RECEIPTS==='1' && <Link href="/integrations/track">Track an integration</Link>}
                          </p>
                        )}
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
      <div className="dec-actions">
        <Link className="dec-button" href="/integrations/agents">
          Use in my agent
        </Link>
        <Link href={publicLink(runtime, mode)}>Reproducible public link</Link>
        <CopyPublic value={publicLink(runtime, mode)} label="Copy link" url />
        <Link href="/resolve">Clear selection</Link>
      </div>
      <details>
        <summary>Already in my project</summary>
        <p>Run the read-only inspection inside the project you select.</p>
        <pre>tokpop inspect --project . --importer . --json</pre>
      </details>
    </DecisionLayout>
  );
}
