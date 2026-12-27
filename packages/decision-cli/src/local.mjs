import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { constants, promises as fs } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dependencyFile } from '@tokpop/dependency-diff';
export const sha = (v) => createHash('sha256').update(v).digest('hex');
export class ClientError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
export const fail = (code, message) => {
  throw new ClientError(code, message);
};
export const validId = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(s);
export const oid = (s) => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
export const missing = (e) => e?.code === 'ENOENT';
const ignored = new Set(['.git', 'node_modules', '.next', '.turbo', '.pnpm-store', '.venv', '.cache']);
export async function smallFile(file, max = 4 * 1024 * 1024) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size > max) fail(4, 'FILE_LIMIT');
    const b = Buffer.alloc(st.size);
    let i = 0;
    while (i < b.length) {
      const r = await fd.read(b, i, b.length - i, i);
      if (!r.bytesRead) fail(4, 'FILE_CHANGED');
      i += r.bytesRead;
    }
    const after = await fd.stat();
    if (after.size !== st.size || after.ctimeMs !== st.ctimeMs) fail(4, 'FILE_CHANGED');
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } finally {
    await fd.close();
  }
}
export async function workingTree(root) {
  const result = Object.create(null);
  let count = 0,
    total = 0;
  async function visit(dir) {
    for (const e of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
      if (++count > 50000) fail(4, 'TREE_LIMIT');
      const p = dir ? dir + '/' + e.name : e.name;
      if (e.isSymbolicLink()) {
        result[p] = null;
        continue;
      }
      if (e.isDirectory()) {
        if (!ignored.has(e.name)) await visit(p);
        continue;
      }
      if (!dependencyFile(p)) continue;
      const value = await smallFile(path.join(root, p));
      if ((total += Buffer.byteLength(value)) > 16 * 1024 * 1024) fail(4, 'TREE_LIMIT');
      result[p] = value;
    }
  }
  await visit('');
  return result;
}
function git(root, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 5 * 1024 * 1024,
      timeout: 3500,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    fail(4, 'TRUSTED_BASE_UNAVAILABLE');
  }
}
export function baseOid(root, ref) {
  if (
    typeof ref !== 'string' ||
    !/^([a-zA-Z0-9][\w./-]{0,199})$/.test(ref) ||
    ref.includes('..') ||
    ref.endsWith('/')
  )
    fail(64, 'INVALID_BASE');
  const result = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  if (!oid(result)) fail(4, 'TRUSTED_BASE_UNAVAILABLE');
  return result;
}
export function baseTree(root, ref) {
  const base = baseOid(root, ref),
    rows = git(root, ['ls-tree', '-rlz', '--full-tree', base]).split('\0').filter(Boolean);
  if (rows.length > 50000) fail(4, 'TREE_LIMIT');
  const tree = Object.create(null);
  let total = 0;
  for (const row of rows) {
    const sep = row.indexOf('\t'),
      [mode, type, object, size] = row.slice(0, sep).trim().split(/\s+/),
      name = row.slice(sep + 1);
    if (mode === '120000' || type === 'commit') {
      tree[name] = null;
      continue;
    }
    if (!dependencyFile(name)) continue;
    if (
      !oid(object) ||
      type !== 'blob' ||
      Number(size) > 4 * 1024 * 1024 ||
      (total += Number(size)) > 16 * 1024 * 1024
    )
      fail(4, 'TREE_LIMIT');
    tree[name] = git(root, ['cat-file', 'blob', object]);
  }
  return { base, tree };
}
export async function privateDirectory(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (
    !st.isDirectory() ||
    (typeof process.getuid === 'function' && st.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (st.mode & 0o077) !== 0)
  )
    fail(4, 'PRIVATE_DIRECTORY_REQUIRED');
  return await fs.realpath(dir);
}
export async function stateDirectory(root) {
  const area = await privateDirectory(
    path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'tokpop'),
  );
  return privateDirectory(path.join(area, sha(root)));
}
export async function load(dir, name, fallback = null) {
  if (!validId(name)) fail(64, 'INVALID_REFERENCE');
  try {
    return JSON.parse(await smallFile(path.join(dir, name + '.json'), 4 * 1024 * 1024));
  } catch (e) {
    if (missing(e)) return fallback;
    throw e;
  }
}
export async function save(dir, name, value) {
  if (!validId(name)) fail(64, 'INVALID_REFERENCE');
  const tmp = path.join(dir, '.' + randomUUID());
  await fs.writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    await fs.rename(tmp, path.join(dir, name + '.json'));
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
export async function locked(dir, action) {
  const file = path.join(dir, '.lock');
  // A unique owner file is fully written before its hard link acquires the lock.
  const owner = path.join(dir, '.owner-' + randomUUID());
  await fs.writeFile(owner, String(process.pid), { flag: 'wx', mode: 0o600 });
  let acquired = false;
  try {
    try {
      await fs.link(owner, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = Number(await smallFile(file, 32));
      let alive = true;
      if (Number.isSafeInteger(previous) && previous > 0) {
        try {
          process.kill(previous, 0);
        } catch (e) {
          alive = e.code !== 'ESRCH';
        }
      }
      if (alive) fail(4, 'STATE_BUSY');
      const recovery = file + '.recover';
      try {
        await fs.link(owner, recovery);
      } catch {
        fail(4, 'STATE_BUSY');
      }
      try {
        if (Number(await smallFile(file, 32)) !== previous) fail(4, 'STATE_BUSY');
        await fs.unlink(file);
        await fs.link(owner, file);
      } finally {
        await fs.unlink(recovery);
      }
    }
    acquired = true;
    return await action();
  } finally {
    if (acquired) await fs.unlink(file);
    await fs.unlink(owner);
  }
}
export function keyring(action, account, token) {
  if (!validId(account) || (token && !/^[A-Za-z0-9_.-]{1,220}$/.test(token)))
    fail(4, 'INVALID_DEVICE_CREDENTIAL');
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'linux') fail(4, 'SYSTEM_KEYRING_UNAVAILABLE');
  const operation = {
    get: 'find-generic-password',
    set: 'add-generic-password',
    delete: 'delete-generic-password',
  }[action];
  const args = mac
    ? action === 'set'
      ? ['-i']
      : [operation, '-s', 'dev.tokpop.decision', '-a', account, ...(action === 'get' ? ['-w'] : [])]
    : [
        ...(action === 'set'
          ? ['store', '--label=Tokpop decision device']
          : [action === 'get' ? 'lookup' : 'clear']),
        'service',
        'dev.tokpop.decision',
        'account',
        account,
      ];
  const input =
    action === 'set'
      ? mac
        ? `add-generic-password -U -s dev.tokpop.decision -a ${account} -w ${token}\n`
        : token
      : undefined;
  const r = spawnSync(mac ? '/usr/bin/security' : 'secret-tool', args, {
    encoding: 'utf8',
    timeout: 10000,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.status !== 0) fail(4, 'SYSTEM_KEYRING_UNAVAILABLE');
  if (mac && action === 'set' && keyring('get', account) !== token) fail(4, 'SYSTEM_KEYRING_UNAVAILABLE');
  return action === 'get' ? r.stdout.trim() : null;
}
