import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pins from '../fixtures/candidate-inputs.json' with { type: 'json' };
import suite from '../fixtures/suite.json' with { type: 'json' };
import publicCases from '../fixtures/public.json' with { type: 'json' };
import { cellManifest, gradeParent, gradeSuite, verifyCorpus } from '../src/grader.mjs';
import { hash, runtimes, sources } from './stage.mjs';

export function sandboxArgs(name, manifest) {
  return [
    'run',
    '--name',
    name,
    '--rm',
    '--platform=linux/amd64',
    '--pull=never',
    '--network=none',
    '--read-only',
    '--user=65532:65532',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=48',
    '--cpus=' + manifest.cpu,
    '--memory=' + manifest.memory_mib + 'm',
    '--memory-swap=' + manifest.memory_mib + 'm',
    '--log-driver=none',
    '--env=LANG=C.UTF-8',
    '--interactive',
    'sha256:' + manifest.image,
    manifest.name,
    String(manifest.timeout_ms),
  ];
}
export function runBatch(manifest, parents) {
  const name = 'csv-evidence-' + randomUUID();
  const start = performance.now();
  try {
    const child = spawnSync('docker', sandboxArgs(name, manifest), {
      input: parents.map((p) => JSON.stringify(p.chunks) + '\n').join(''),
      encoding: 'utf8',
      maxBuffer: 110 * 1024 * 1024,
      timeout: 30_000 + parents.length * (manifest.timeout_ms + 500),
    });
    if (child.status !== 0 || child.error) throw Error('Worker unavailable.');
    const [probe, ...records] = child.stdout
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s));
    if (
      probe.runtime !== 'v' + manifest.node ||
      probe.uid !== 65532 ||
      probe.architecture !== 'x64' ||
      !probe.readOnly ||
      !probe.socketAbsent ||
      probe.locale !== manifest.locale ||
      probe.interfaces.some((v) => v !== 'lo') ||
      probe.environment.some(
        (v) =>
          !['HOME', 'HOSTNAME', 'LANG', 'NODE_VERSION', 'PATH', 'UV_USE_IO_URING', 'YARN_VERSION'].includes(v),
      ) ||
      records.length !== parents.length ||
      records.some((r) => !r?.result || !(r.wall_ms > 0) || !(r.peak_kib >= 0))
    )
      throw Error('Worker protocol failed.');
    return { probe, records, seconds: (performance.now() - start) / 1000 };
  } finally {
    // Also remove a container whose client exceeded its host-side deadline.
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 10_000 });
  }
}
export function execute(manifest, hidden, batch = runBatch, initialCases = 100) {
  if (!Number.isInteger(initialCases) || initialCases < 1 || initialCases > 100)
    throw Error('Invalid batch size.');
  let casesPerJob = initialCases;
  const parents = [...verifyCorpus(suite, publicCases, hidden).values()];
  if (parents.length !== 100) throw Error('Both partitions are required.');
  const samples = new Map(parents.map((p) => [p.id, []])),
    jobs = [];
  let probe;
  repetitions: for (let repeat = 0; repeat <= manifest.repetitions; repeat++) {
    const order = repeat
      ? parents.slice().sort((a, b) => {
          const rank = (id) => hash([manifest.seed, repeat, id].join('/'));
          return rank(a.id).localeCompare(rank(b.id), 'en');
        })
      : [publicCases[0]];
    for (let offset = 0; offset < order.length;) {
      const group = order.slice(offset, offset + casesPerJob);
      let done = false;
      for (let attempt = 1; attempt <= 2 && !done; attempt++) {
        const start = performance.now();
        try {
          const run = batch(manifest, group);
          probe = run.probe;
          jobs.push({
            repeat,
            attempt,
            offset,
            cases: group.length,
            seconds: run.seconds,
            status: 'completed',
          });
          if (repeat) {
            group.forEach((p, i) => samples.get(p.id).push(run.records[i]));
            if (run.seconds > 60) casesPerJob = Math.max(1, Math.floor((group.length * 45) / run.seconds));
          }
          done = true;
        } catch {
          jobs.push({
            repeat,
            attempt,
            offset,
            cases: group.length,
            seconds: (performance.now() - start) / 1000,
            status: 'infrastructure_fault',
          });
        }
      }
      if (!done) break repetitions;
      offset += group.length;
    }
  }
  const results = new Map([...samples].map(([id, rows]) => [id, rows.map((r) => r.result)]));
  const codes = new Set([
    'HEADER',
    'ROW_SHAPE',
    'MALFORMED_CSV',
    'UTF8',
    'LIMIT',
    'candidate_exit',
    'invalid_output',
    'output_limit',
  ]);
  const outcome = (r) =>
    r.timeout
      ? 'timeout'
      : r.error || r.failure
        ? codes.has(r.error ?? r.failure)
          ? (r.error ?? r.failure)
          : 'invalid_output'
        : Array.isArray(r.rows)
          ? 'rows'
          : 'invalid_output';
  const observations = parents.map((p) => ({
    id: p.id,
    grade: gradeParent(p, results.get(p.id)),
    measured: samples
      .get(p.id)
      .map((r) => ({ wall_ms: r.wall_ms, peak_kib: r.peak_kib, outcome: outcome(r.result) })),
  }));
  const timing = observations
    .filter((p) => p.grade === 'pass')
    .flatMap((p) => p.measured.map((r) => r.wall_ms))
    .sort((a, b) => a - b);
  return {
    schema: 'csv.snapshot.v1',
    execution: { initial_cases_per_job: initialCases, budget_seconds: 60 },
    controller: hash(readFileSync(new URL('./run.mjs', import.meta.url))),
    base_image: runtimes[manifest.node],
    observed_at: new Date().toISOString(),
    manifest,
    probe: probe ?? null,
    summary: gradeSuite(suite, publicCases, hidden, results),
    observations,
    successful_p95_ms: timing[Math.ceil(timing.length * 0.95) - 1] ?? null,
    cost: { jobs, sandbox_wall_seconds: jobs.reduce((s, j) => s + j.seconds, 0), currency: null, charge: null },
  };
}
export function localManifest(name, node, image) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || !Object.hasOwn(runtimes, node))
    throw Error('Immutable worker image required.');
  const artifact = pins.artifacts.find((p) => p.name === name);
  const [info] = JSON.parse(execFileSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }));
  if (
    info.Id !== image ||
    info.Architecture !== 'amd64' ||
    info.Os !== 'linux' ||
    info.Config.Labels?.['tokpop.closure'] !== artifact?.closure ||
    info.Config.Labels?.['tokpop.runner'] !== sources().runner ||
    info.Config.Labels?.['tokpop.runtime'] !== runtimes[node] ||
    Object.keys(info.Config.Volumes ?? {}).length
  )
    throw Error('Image differs from the staged inputs.');
  return cellManifest(suite, {
    ...artifact,
    options: pins.options,
    adapter: pins.adapter,
    verifier: pins.verifier,
    image: image.slice(7),
    node,
    platform: 'linux-x64-esm',
    locale: 'C.UTF-8',
    cpu: 1,
    memory_mib: 256,
    timeout_ms: 2500,
    seed: 314159,
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name, node, image, restricted, output, cases] = process.argv.slice(2);
  const receipt = execute(
    localManifest(name, node, image),
    JSON.parse(readFileSync(restricted, 'utf8')),
    runBatch,
    cases === undefined ? 100 : Number(cases),
  );
  writeFileSync(output, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(
    JSON.stringify({
      complete: receipt.summary.complete,
      passed: receipt.summary.passed,
      seconds: receipt.cost.sandbox_wall_seconds,
    }),
  );
  if (!receipt.summary.complete) process.exitCode = 1;
}
