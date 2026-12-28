import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { acceptBatch, renewLease, type createRun } from '../../db/run-intake';
import sample from '../../packages/decision-contracts/fixtures/v1/meter-replay.json';
export type LoadStream = {
  lease: Awaited<ReturnType<typeof createRun>>;
  tenant: string;
  device: string;
  next: number;
  source: string;
  adapter: number;
  model: string;
  basis: string;
};
export async function pressure(
  streams: LoadStream[],
  repositoryTick: (index: number) => Promise<void>,
  seconds: number,
) {
  const start = performance.now(),
    latency: number[] = [],
    admission: number[] = [],
    failures: unknown[] = [];
  let running = true;
  async function runAdmission() {
    for (let n = 0; running; n++) {
      const tick = performance.now();
      await repositoryTick(n);
      admission.push(performance.now() - tick);
      await delay(Math.max(0, 1000 - (performance.now() - tick)));
    }
  }
  const repository = runAdmission().catch((e) => {
    failures.push(e);
  });
  const total = seconds * 250,
    count = total / 100;
  try {
    for (let i = 0; i < count; i++) {
      if (failures.length) throw failures[0];
      const target = start + i * 400;
      await delay(Math.max(0, target - performance.now()));
      const s = streams[i % streams.length],
        lease = s.lease;
      const auth = {
        tenant: s.tenant,
        device: s.device,
        grant: lease.grant,
        ticket: lease.ticket,
        fence: lease.fence,
      };
      if (Date.parse(lease.expires_at) < Date.now() + 20000) {
        Object.assign(lease, await renewLease(lease.run, auth));
        auth.ticket = lease.ticket;
        auth.fence = lease.fence;
      }
      const first = s.next,
        last = first + 99,
        time = new Date().toISOString();
      const events = Array.from({ length: 100 }, (_, j) => ({
        ...sample.batches[0].events[0],
        source: s.source,
        adapter: s.adapter,
        model: s.model,
        basis: s.basis,
        event: 'observation-' + (first + j),
        seq: first + j,
        rev: 1,
        supersedes: null,
        span: lease.span,
        attempt: 1,
        segment: 1,
        time_bucket_utc: time,
        rate_key: null,
      }));
      const key = 'batch-' + first,
        body = JSON.stringify({
          schema: 'meter.batch.v1',
          run: lease.run,
          stream: lease.stream,
          batch: key,
          grant_revision: 1,
          first,
          last,
          events,
        });
      const ack = await acceptBatch(lease.run, auth, key, async () => body);
      if (String(ack.accepted) !== String([first, last])) throw Error('Wrong acknowledgement');
      latency.push(performance.now() - target);
      s.next = last + 1;
      if ((i + 1) % 750 === 0)
        console.log(
          JSON.stringify({
            accepted: (i + 1) * 100,
            seconds: Math.round((performance.now() - start) / 1000),
          }),
        );
    }
    await delay(Math.max(0, start + seconds * 1000 - performance.now()));
  } finally {
    running = false;
    await repository;
  }
  if (failures.length) throw failures[0];
  const p95 = (values: number[]) =>
    Math.ceil(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
  const result = {
    seconds,
    events: total,
    batches: latency.length,
    streams: streams.length,
    admissions: admission.length,
    batchP95Ms: p95(latency),
    admissionP95Ms: p95(admission),
  };
  console.log(JSON.stringify(result));
  if (result.batchP95Ms >= 300 || result.admissions < seconds * 0.9)
    throw Error('Local pressure objective missed');
  return result;
}
