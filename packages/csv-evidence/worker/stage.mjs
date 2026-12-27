import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pins from '../fixtures/candidate-inputs.json' with { type: 'json' };
import { parseData } from '../../dependency-diff/src/formats.mjs';

export const runtimes = {
  '24.12.0': 'sha256:6d8047885b91084ceff824c02950be237dafcbfd3d1b6e69d49c919868e806be',
  '22.13.0': 'sha256:87608ec5109795be954baa2f5b0b6da1911423d8b44b58fecda31f81d28bfc0f',
};
const here = (name) => new URL(name, import.meta.url);
export const hash = (data) => createHash('sha256').update(data).digest('hex');
export function canonical(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export function installLock(artifact, lock) {
  const graph = new Map(),
    packages = { '': { dependencies: { [artifact.name]: artifact.version } } };
  function visit(name, version) {
    const key = name + '@' + version;
    if (graph.has(key)) return;
    const path = 'node_modules/' + name;
    const pkg = lock.packages[key],
      snap = lock.snapshots[key];
    if (
      !pkg ||
      !snap ||
      packages[path] ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      !/^(?:@[a-z0-9_-]+\/)?[a-z0-9_.-]+$/.test(name) ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.resolution.integrity) ||
      pkg.resolution.tarball ||
      pkg.peerDependencies ||
      snap.optionalDependencies
    )
      throw Error('Unsupported staged closure.');
    const deps = Object.entries(snap.dependencies ?? {});
    graph.set(key, [[pkg, snap, null], deps.map(([n, v]) => n + '@' + v).sort()]);
    packages[path] = {
      version,
      resolved: artifact.registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz',
      integrity: pkg.resolution.integrity,
      dependencies: snap.dependencies,
    };
    for (const [n, v] of deps) visit(n, v);
  }
  visit(artifact.name, artifact.version);
  const entries = [...graph].sort(([a], [b]) => (a < b ? -1 : 1));
  if (
    packages['node_modules/' + artifact.name].integrity !== artifact.integrity ||
    hash(canonical(entries)) !== artifact.closure
  )
    throw Error('Closure differs from the reviewed input.');
  return { lockfileVersion: 3, packages };
}
export function sources() {
  const files = {
    'src/adapter.mjs': '../src/adapter.mjs',
    'fixtures/options.json': '../fixtures/options.json',
    'case.mjs': './case.mjs',
    'supervisor.mjs': './supervisor.mjs',
  };
  const hashes = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, hash(readFileSync(here(v)))]));
  if (
    hashes['src/adapter.mjs'] !== pins.adapter ||
    hashes['fixtures/options.json'] !== pins.options ||
    hash(readFileSync(here('../src/grader.mjs'))) !== pins.verifier
  )
    throw Error('Unreviewed evidence source.');
  return { files, runner: hash(canonical(hashes)) };
}
export function stage(name, node) {
  const artifact = pins.artifacts.find((a) => a.name === name);
  if (!artifact || !Object.hasOwn(runtimes, node)) throw Error('Unsupported staged cell.');
  const lock = installLock(artifact, parseData(readFileSync(here('../../../pnpm-lock.yaml'), 'utf8'), 'yaml'));
  const { files, runner } = sources();
  const dir = mkdtempSync(join(tmpdir(), 'csv-stage-'));
  try {
    mkdirSync(join(dir, 'image/app'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ private: true, dependencies: lock.packages[''].dependencies }),
    );
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    execFileSync(
      'npm',
      ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'],
      { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] },
    );
    cpSync(join(dir, 'node_modules'), join(dir, 'image/app/node_modules'), { recursive: true });
    for (const [dest, src] of Object.entries(files)) cpSync(here(src), join(dir, 'image/app', dest));
    writeFileSync(
      join(dir, 'image/Dockerfile'),
      [
        'FROM docker.io/library/node@' + runtimes[node],
        'WORKDIR /worker',
        'COPY app/ ./',
        'LABEL tokpop.closure=' +
          artifact.closure +
          ' tokpop.runner=' +
          runner +
          ' tokpop.runtime=' +
          runtimes[node],
        'USER 65532:65532',
        'ENTRYPOINT ["node","supervisor.mjs"]',
      ].join('\n'),
    );
    execFileSync(
      'docker',
      [
        'build',
        '--platform=linux/amd64',
        '--network=none',
        '--iidfile',
        join(dir, 'image-id'),
        join(dir, 'image'),
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    return readFileSync(join(dir, 'image-id'), 'utf8').trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(stage(process.argv[2], process.argv[3]));
