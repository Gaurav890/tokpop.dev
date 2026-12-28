'use client';
import { useState } from 'react';
import type { readRunProof } from '../../db/run-assertions';
type Proof = Awaited<ReturnType<typeof readRunProof>>;
export function AssertionPanel({ endpoint, owner, receiptRoot }: { endpoint: string; owner: boolean; receiptRoot?:string }) {
  const [runId,setRunId]=useState('');
  const [message, setMessage] = useState(''),
    [proof, setProof] = useState<Proof | null>(null);
  return (
    <section>
      <h2>Application assertions</h2>
      {owner && (
        <details>
          <summary>Register a protected assertion</summary>
          <p>
            Commit the task declaration and expected test on the protected target, then register the task
            revision for new runs.
          </p>
          <form
            className="dec-form"
            onSubmit={async (e) => {
              e.preventDefault();
              const task = new FormData(e.currentTarget).get('task');
              setMessage('');
              try {
                const r = await fetch(endpoint, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ task }),
                });
                if (!r.ok) throw Error();
                const data = await r.json();
                setMessage('Registered ' + data.task + ' at ' + data.base.slice(0, 12) + '.');
              } catch {
                setMessage(
                  'Registration failed. Check repository access and the declaration on the protected target.',
                );
              }
            }}
          >
            <label>
              Task contract
              <input required name="task" placeholder="csv.parse@1" />
            </label>
            <button>Register assertion</button>
          </form>
        </details>
      )}
      <form
        className="dec-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const run = new FormData(e.currentTarget).get('run');
          setProof(null);
          setMessage('');
          try {
            const r = await fetch(endpoint + '?run=' + encodeURIComponent(String(run)), {
              cache: 'no-store',
            });
            if (!r.ok) throw Error();
            setProof(await r.json());setRunId(String(run));
          } catch {
            setMessage('Shared run proof is unavailable.');
          }
        }}
      >
        <label>
          Shared run ID
          <input required name="run" />
        </label>
        <button>View delivery proof</button>
      </form>
      {message && <p role="status">{message}</p>}
      {proof && (
        <>
          <p>
            {proof.outcome} · {proof.reason}
          </p>
          {receiptRoot && <a href={receiptRoot+encodeURIComponent(runId)}>Open integration receipt</a>}
          {proof.assertion && (
            <p>
              Expected test · {proof.expectedTest} · Issuer {proof.issuer} · Revision{' '}
              <code>{proof.assertion}</code>
            </p>
          )}
          {proof.delivery && (
            <p>
              Delivered commit · <code>{proof.delivery.oid}</code> · Durability · {proof.durability}
            </p>
          )}
          {proof.withdrawals?.map((w) => (
            <p key={w.digest}>
              {w.withdrawal_reason === 'security_withdrawal' ? 'Security withdrawal' : 'Evidence withdrawn'} ·{' '}
              {new Date(w.withdrawn_at).toISOString()} · <code>{w.digest.slice(0, 12)}</code>
            </p>
          ))}
          {proof.checks.map((c) => (
            <p key={c.provider_id}>
              Check {c.provider_id}
              {c.workflow_attempt != null && ` · Attempt ${c.workflow_attempt}`} · {c.conclusion} ·{' '}
              {new Date(c.concluded_at).toISOString()} ·{' '}
              <code>{c.tested_oid.slice(0, 12)}</code>
            </p>
          ))}
        </>
      )}
    </section>
  );
}
