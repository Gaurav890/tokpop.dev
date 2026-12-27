import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { canonicalJson, hmac } from '../../../lib/crypto';
import { privacyCheck } from '../../adapters/src/privacy';
import { backgroundSyncPaths, installBackgroundSync } from './background-sync.mjs';

const cli = fileURLToPath(new URL('../', import.meta.url));
const fixtures = join(cli, 'test-fixtures', 'parity');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

it('installs the candidate archive and syncs the same signed daily batch from the scheduled copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'collector-parity-'));
  try {
    const manifest = readJson(join(fixtures, 'manifest.json'));
    const npmEnv = { ...process.env, npm_config_cache: join(root, 'cache'), npm_config_offline: 'true' };
    const npm = (args, cwd) => execFileSync('npm', args, { cwd, env: npmEnv, encoding: 'utf8' });
    const [packed] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], cli));
    expect(manifest.version).toBe('0.2.3');
    expect(packed.version).toBe('0.2.4');
    expect(packed.files.map(({ path }) => path).sort()).toEqual([...manifest.archive, 'src/activity-v1.mjs'].sort());
    writeFileSync(join(root, 'package.json'), '{"private":true}');
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', join(root, packed.filename)], root);
    const installed = join(root, 'node_modules', packed.name);
    const home = join(root, 'user');
    const config = join(home, '.config', 'ai-native-profile');
    const project = join(home, '.claude', 'projects', 'example');
    mkdirSync(config, { recursive: true });
    mkdirSync(project, { recursive: true });
    copyFileSync(join(fixtures, 'messages.jsonl'), join(project, 'fixture.jsonl'));
    const account = join(root, 'account');
    copyFileSync(join(fixtures, 'account.mjs'), account);
    chmodSync(account, 0o700);
    writeFileSync(join(config, 'config.json'), JSON.stringify({ apiUrl: 'https://fixture.invalid', deviceId: 'fixture-device', deviceToken: 'fixture-token' }));
    const output = join(root, 'batch.json');
    const env = { HOME: home, PATH: dirname(process.execPath), ANP_CODEX_PATH: account, FIXTURE_BATCH: output };
    const run = (entry, args) => execFileSync(process.execPath, ['--import', join(fixtures, 'transport.mjs'), entry, ...args], { cwd: root, env, encoding: 'utf8' });
    const bin = join(root, 'node_modules', '.bin');
    const preview = JSON.parse(run(join(bin, 'ai-native-profile'), ['preview']));
    expect(run(join(bin, 'anp'), ['sync'])).toContain('Synced 2 aggregate days.');
    const uploaded = readJson(output);
    const installation = installBackgroundSync({ sourceRoot: installed, homeDir: home, platform: 'linux', runner: () => ({ status: 0 }) });
    expect(installation.intervalSeconds).toBe(900);
    const { collectorRoot, serviceDefinition } = backgroundSyncPaths({ homeDir: home, platform: 'linux' });
    const files = readdirSync(collectorRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(collectorRoot.length + 1)).sort();
    expect(files).toEqual([...manifest.background, 'src/activity-v1.mjs'].sort());
    const scheduledBin = join(collectorRoot, 'bin/anp.mjs');
    expect(readFileSync(serviceDefinition, 'utf8')).toContain(`"${scheduledBin}" sync --background`);
    run(scheduledBin, ['sync', '--background']);
    expect(readJson(join(config, 'background-status.json')).result).toBe('success');
    for (const batch of [preview, uploaded, readJson(output)]) {
      expect(privacyCheck(batch).ok).toBe(true);
      expect(batch.signature).toBe(await hmac(canonicalJson({ ...batch, signature: undefined }), 'fixture-token'));
      expect(JSON.stringify(batch)).not.toContain('private-fixture-sentinel');
      const stable = { ...batch, batchId: '<id>', generatedAt: '<time>', signature: '<signature>',
        coverage: batch.coverage.map((row) => ({ ...row, lastSyncedAt: '<time>' })) };
      expect(stable).toEqual({ ...readJson(join(fixtures, 'daily.json')), collectorVersion: packed.version });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
