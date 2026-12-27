import { notFound, redirect } from 'next/navigation';
import { DecisionLayout } from '../../ui/decision-layout';
import Link from '../../ui/native-link';
export const dynamic = 'force-dynamic';
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
export default function Agents(props: Props) {
  if (process.env.TOKPOP_DECISIONS !== '1') notFound();
  return setup(props);
}
async function setup(props: Props) {
  const q = await props.searchParams,
    client = q.client ?? 'claude',
    scope = q.scope ?? 'project';
  if (
    !['claude', 'codex'].includes(String(client)) ||
    !['project', 'user'].includes(String(scope)) ||
    typeof client !== 'string' ||
    typeof scope !== 'string' ||
    Object.keys(q).some((k) => !['client', 'scope'].includes(k))
  )
    redirect('/integrations/agents');
  const base = scope === 'user' ? '~/' : './',
    file =
      client === 'claude'
        ? base + '.claude/' + (scope === 'user' ? 'settings.json' : 'settings.local.json')
        : base + '.codex/hooks.json';
  return (
    <DecisionLayout>
      <h1>Connect your agent</h1>
      <p>
        Use the standalone decision client to inspect one project, look up evidence and review a proposed
        dependency edit.
      </p>
      <form className="dec-form" action="/integrations/agents">
        <label>
          Client
          <select name="client" defaultValue={client}>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex CLI</option>
          </select>
        </label>
        <label>
          Scope
          <select name="scope" defaultValue={scope}>
            <option value="project">This project</option>
            <option value="user">My user account</option>
          </select>
        </label>
        <button>Show setup</button>
      </form>
      <section>
        <h2>1. Connect read-only tools</h2>
        <p>
          Install the reviewed standalone tarball with{' '}
          <code>npm install --global ./tokpop-decision-cli-0.1.1.tgz</code>. In your client, register this
          local stdio command for the chosen project.
        </p>
        <pre>tokpop mcp serve --project .</pre>
        <p>
          The tools read dependency manifests, lockfiles and cached decisions. They support lookup,
          explanation and a provisional diff.
        </p>
      </section>
      <section>
        <h2>2. Review the local hook</h2>
        <p>
          Tested with {client === 'claude' ? 'Claude Code 2.1.358' : 'Codex CLI 0.180.0-alpha.5.1'}. Review
          the exact plan and backup for <code>{file}</code> on your computer. An unknown client version
          supports lookup only.
        </p>
        <pre>{'tokpop hooks plan --client ' + client + ' --scope ' + scope + ' --strict'}</pre>
        <p>After reviewing the plan, apply its printed ID.</p>
        <pre>tokpop hooks apply --plan PLAN_ID</pre>
        {client === 'codex' && (
          <p>
            Open the native <code>/hooks</code> menu and approve the exact definition.
          </p>
        )}
      </section>
      <section>
        <h2>3. Verify and remove</h2>
        <pre>{'tokpop doctor --client ' + client + ' --scope ' + scope}</pre>
        <p>Inspect the fixture denial and trust state locally. A missing or timed-out hook is unverified.</p>
        <pre>{'tokpop hooks remove --client ' + client + ' --scope ' + scope + '\ntokpop unlink'}</pre>
      </section>
      <Link href="/integrations/github">Repository setup</Link>
    </DecisionLayout>
  );
}
