import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { select } from '../../packages/resolver/src';
import { baseline } from '../../packages/decision-contracts/src/policy';
import vectors from '../../packages/decision-contracts/fixtures/v1/decision-vectors.json';
const { envelope, candidates } = vectors;
const frame = {
  scope: envelope.scope,
  decision_id: envelope.decision_id,
  issued_at: envelope.issued_at,
  profiles: [envelope.scope.profile],
  policy: baseline,
  entries: [candidates.eligible, candidates.excluded].map((c) => ({
    artifact_id: c.artifact_id,
    artifact: c.artifact,
    availability: c.availability,
    approval_expires_at: c.approval_expires_at,
    license: 'MIT',
    hard_denial: false,
    cells: [{ evidence: c.evidence, state: 'current', times: {} }],
  })),
  set_complete: true,
  mapped: true,
  context_ready: true,
  context_expires_at: null,
};
const smoke = process.argv[2] === '--smoke';
if (process.argv.slice(2).length > (smoke ? 1 : 0))
  throw Error('Use --smoke or run the full local load profile.');
for (const [rate, seconds] of [
  [100, smoke ? 2 : 900],
  [300, smoke ? 2 : 60],
]) {
  const start = performance.now(),
    latency: number[] = [];
  for (let i = 0; i < rate * seconds; i++) {
    const due = start + (i * 1000) / rate,
      wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    if (select(frame).receipt.selected_id !== candidates.eligible.artifact_id)
      throw Error('Incorrect selection.');
    latency.push(Math.max(0, performance.now() - due));
  }
  latency.sort((a, b) => a - b);
  const quantile = (p: number) => Math.ceil(latency[Math.ceil(latency.length * p) - 1]);
  const elapsed = (performance.now() - start) / 1000;
  console.log(
    JSON.stringify({
      surface: 'local resolver engine',
      rate,
      seconds,
      count: latency.length,
      p95_ms: quantile(0.95),
      p99_ms: quantile(0.99),
      elapsed_s: Number(elapsed.toFixed(2)),
    }),
  );
  if (quantile(0.95) >= 300 || quantile(0.99) >= 1000 || elapsed > seconds * 1.02)
    throw Error('Local resolver objective missed.');
}
