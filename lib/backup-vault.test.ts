import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expiredSnapshots, retentionMs, inventoryDigest } from '../ops/drills/backup-vault';
import { localDockerConnection } from '../ops/drills/local-docker.mjs';
it('pins fixture commands to the selected local socket even when a competing context is present', () => {
  const socket = 'unix:///tmp/fixture.sock',
    remote = 'tcp://example.invalid:2376';
  expect(localDockerConnection({ DOCKER_HOST: socket }, () => remote)).toEqual(['--host', socket]);
  expect(() =>
    localDockerConnection({ DOCKER_CONTEXT: 'remote', DOCKER_HOST: socket }, () => remote),
  ).toThrow();
  expect(localDockerConnection({ DOCKER_CONTEXT: 'desktop', DOCKER_HOST: remote }, () => socket)).toEqual([
    '--host',
    socket,
  ]);
  expect(() => localDockerConnection({ DOCKER_HOST: 'ssh://example.invalid' }, () => socket)).toThrow();
});
it('expires restricted backups at the 35-day boundary and refuses unexpected archive entries', () => {
  const created = 1_800_000_000_000,
    id = (when: number) => when + '-' + 'a'.repeat(32);
  expect(expiredSnapshots([id(created)], created + retentionMs - 1)).toEqual([]);
  expect(expiredSnapshots([id(created), id(created + 1)], created + retentionMs)).toEqual([id(created)]);
  expect(() => expiredSnapshots(['../outside'], created)).toThrow();
  expect(() => expiredSnapshots([id(created + 1)], created)).toThrow();
});

it('binds every encrypted object and its filename and rejects unexpected entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'archive-test-'));
  try {
    const base = join(root, 'base.enc'),
      manifest = join(root, 'manifest.enc');
    writeFileSync(base, 'first');
    const one = inventoryDigest(root);
    writeFileSync(manifest, 'second');
    const both = inventoryDigest(root);
    expect(one).not.toBe(both);
    writeFileSync(base, 'second');
    writeFileSync(manifest, 'first');
    expect(inventoryDigest(root)).not.toBe(both);
    rmSync(base);
    expect(inventoryDigest(root)).not.toBe(both);
    symlinkSync(manifest, base);
    expect(() => inventoryDigest(root)).toThrow('Unexpected backup object');
    rmSync(base);
    writeFileSync(join(root, 'unrecognized'), 'x');
    expect(() => inventoryDigest(root)).toThrow();
  } finally {
    rmSync(root, { recursive: true });
  }
});
