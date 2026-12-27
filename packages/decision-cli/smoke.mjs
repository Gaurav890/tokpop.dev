import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
const temp = mkdtempSync(join(tmpdir(), 'decision-package-'));
try {
  const env = {
    ...process.env,
    XDG_STATE_HOME: join(temp, 'state'),
    npm_config_cache: join(temp, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_ignore_scripts: 'true',
  };
  const npm = (args, cwd) => execFileSync('npm', args, { cwd, env, encoding: 'utf8' });
  const [pack] = JSON.parse(
    npm(['pack', '--ignore-scripts', '--json', '--pack-destination', temp], resolve('packages/decision-cli')),
  );
  assert.deepEqual(pack.files.map((f) => f.path).sort(), [
    'dist/SHA256SUMS',
    'dist/tokpop.cjs',
    'package.json',
  ]);
  const root = join(temp, 'fixture');
  mkdirSync(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'standalone-fixture', version: '1.0.0', private: true }),
  );
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, pack.filename)], root);
  const bin = join(root, 'node_modules', '.bin', 'tokpop');
  assert.match(execFileSync(bin, ['--help'], { env, cwd: root, encoding: 'utf8' }), /tokpop choose/);
  const diagnostics = JSON.parse(
    execFileSync(bin, ['doctor', '--json'], { env, cwd: root, encoding: 'utf8' }),
  );
  assert.equal(diagnostics.version, pack.version);
  const project = join(temp, 'application');
  mkdirSync(project);
  const manifest = { name: 'demo', version: '1.0.0' };
  writeFileSync(join(project, 'package.json'), JSON.stringify(manifest));
  writeFileSync(
    join(project, 'package-lock.json'),
    JSON.stringify({ lockfileVersion: 3, packages: { '': manifest } }),
  );
  const inspection = JSON.parse(
    execFileSync(bin, ['inspect', '--project', project, '--json'], { env, cwd: project, encoding: 'utf8' }),
  );
  assert.equal(inspection.manager, 'npm-lock-v3');
  assert.equal(
    JSON.parse(npm(['ls', '--all', '--json'], root)).dependencies['@tokpop/decision-cli'].dependencies,
    undefined,
  );
  console.log('Packed, installed and verified the standalone client.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
