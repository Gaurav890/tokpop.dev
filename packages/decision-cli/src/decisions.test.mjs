import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { choose, importRelease, inspect, precheck, linkDevice, unlink, task, profile } from './decisions.mjs';
import { load, sha } from './local.mjs';
let dir, root, ctx;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decision-client-'));
  root = path.join(dir, 'work');
  await fs.mkdir(root);
  ctx = {
    dir,
    root,
    request: vi.fn(),
    keyring: vi.fn(),
    confirm: async () => true,
    wait: async () => {},
    notice: () => {},
  };
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));
it('inspects without loading project code and compares pinned git objects with the working tree', async () => {
  const manifest = { name: 'fixture', version: '1.0.0', scripts: { install: 'exit 77' } };
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
  await fs.writeFile(
    path.join(root, 'package-lock.json'),
    JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: { '': manifest } }),
  );
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init');
  git('add', '.');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Fixture',
  );
  expect(await inspect(root, '.')).toMatchObject({ manager: 'npm-lock-v3', issues: [] });
  expect((await precheck(root, 'HEAD')).result).toBe('verified_noop');
  await fs.symlink(path.join(dir, 'outside'), path.join(root, 'alias'));
  expect((await inspect(root, '.')).issues).toContain('UNRESOLVED_SYMLINK');
  await expect(precheck(root, '--help')).rejects.toThrow('INVALID_BASE');
});
it('abstains locally with no approved releases and verifies imported bytes against an explicit trust pin', async () => {
  const q = { task, profile: profile('24'), require: ['keep_ids'], importer: '.' };
  const result = await choose(ctx, q);
  expect(result.receipt.action).toBe('review');
  expect(await load(dir, result.receipt.decision_id)).toBeTruthy();
  expect(ctx.request).not.toHaveBeenCalled();
  const file = path.join(dir, 'release'),
    bytes = JSON.stringify({
      schema: 'public.release.v1',
      entries: [],
      checked_at: new Date().toISOString(),
    });
  await fs.writeFile(file, bytes);
  await expect(importRelease(dir, file, 'a'.repeat(64))).rejects.toThrow('CHECKSUM_MISMATCH');
  await importRelease(dir, file, sha(bytes));
  expect((await load(dir, 'public-release')).digest).toBe(sha(bytes));
});
it('puts a browser-confirmed token in the keyring and removes only its binding on unlink', async () => {
  const id = 'c4c63d4e-4f84-48e5-b5ea-307de48c93f2',
    secret = 'x'.repeat(43),
    token = '77.' + id + '.' + secret;
  ctx.request
    .mockResolvedValueOnce({
      id,
      verification_path: '/api/v2/links/' + id + '/confirm',
      user_code: '000A22BCCDEF',
      device_code: secret,
      expires_in: 100,
    })
    .mockResolvedValueOnce({ state: 'linked', tenant: '77', repository: '90', access: 'write', token })
    .mockResolvedValueOnce({ revoked: true });
  await linkDevice(ctx, 'owner/fixture', 'https://fixture.invalid');
  expect(JSON.stringify(await load(dir, 'link'))).not.toContain(secret);
  expect(ctx.keyring).toHaveBeenCalledWith('set', id, token);
  ctx.keyring.mockReturnValue(token);
  await unlink(ctx);
  expect(await load(dir, 'link')).toBeNull();
  expect(ctx.keyring).toHaveBeenCalledWith('delete', id);
});
