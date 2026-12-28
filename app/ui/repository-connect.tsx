'use client';
import { useEffect, useState } from 'react';
import Link from './native-link';
type Workspace = { tenant: string; role: string; repositories: { repository: string; target: string }[] };
export function RepositoryConnect({ status, coverage }: { status: string; coverage?: boolean }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]),
    [message, setMessage] = useState(status),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    fetch('/api/v2/workspaces', { cache: 'no-store', signal: c.signal })
      .then(async (r) => {
        if (!r.ok)
          throw Error(
            r.status === 401 ? 'Sign in to see your organizations.' : 'Workspace access is unavailable.',
          );
        setWorkspaces((await r.json()).workspaces);
      })
      .catch((e) => {
        if (!c.signal.aborted) setMessage(e.message);
      });
    return () => c.abort();
  }, []);
  return (
    <>
      <p>
        GitHub sign-in identifies you. An organization owner separately grants the App access to selected
        repositories. Personal activity storage uses a separate permission.
      </p>
      {message && <p role="status">{message}</p>}
      <div className="dec-grid">
        {workspaces.map((w) => (
          <article key={w.tenant} className="dec-card">
            <h2>Organization {w.tenant}</h2>
            {coverage && w.repositories.length > 0 && (
              <Link href={'/org/' + w.tenant + '/overview'}>Organization coverage</Link>
            )}
            {w.repositories.map((r) => (
              <p key={r.repository}>
                <Link href={'/org/' + w.tenant + '/repositories/' + r.repository}>
                  Repository {r.repository} · {r.target}
                </Link>
              </p>
            ))}
            {w.role === 'owner' && (
              <form
                className="dec-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  setBusy(true);
                  try {
                    const r = await fetch('/api/v2/installations', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        tenant: w.tenant,
                        repository: data.get('repository'),
                        target: data.get('target'),
                      }),
                    });
                    if (!r.ok) throw Error('A fresh owner sign-in is required to start or resume setup.');
                    const url = new URL((await r.json()).url);
                    if (url.origin !== 'https://github.com') throw Error('Installation address unavailable.');
                    window.location.assign(url.href);
                  } catch (err) {
                    setMessage((err as Error).message);
                    setBusy(false);
                  }
                }}
              >
                <label>
                  Repository numeric ID
                  <input required name="repository" pattern="[1-9][0-9]{0,15}" inputMode="numeric" />
                </label>
                <label>
                  Target branch
                  <input required name="target" placeholder="main" maxLength={200} />
                </label>
                <button disabled={busy}>Connect selected repository</button>
              </form>
            )}
          </article>
        ))}
      </div>
      {!workspaces.length && (
        <Link href="/api/auth/github/start?return_to=%2Fintegrations%2Fgithub">Sign in with GitHub</Link>
      )}
      <section>
        <h2>Access and removal</h2>
        <p>
          The App reads metadata, pull requests and Git objects. It reads dependency files and publishes check
          runs. Preview leaves branch settings under the repository administrator’s control.
        </p>
        <p>
          Repository receipts store normalized artifacts and reasons. Remove a required rule in GitHub before
          uninstalling the App. A suspended installation must be verified again.
        </p>
      </section>
    </>
  );
}
