import { promises as fs } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { decisionReceipt, canonicalJson } from '@tokpop/decision-contracts';
import { load, save, locked, sha, fail, smallFile, baseOid, missing } from './local.mjs';
import { localChoice } from './decisions.mjs';
const versions = { claude: '2.1.358', codex: '0.180.0-alpha.5.1' };
const shellQuote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const safeArg = (s) => typeof s === 'string' && !/[\p{Cc}]/u.test(s);
const packages = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/;
const scopes = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
function native(block, message) {
  if (!message) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...(block
        ? { permissionDecision: 'deny', permissionDecisionReason: message }
        : { additionalContext: message }),
    },
  };
}
function additions(before, after) {
  const changes = [];
  for (const s of scopes) {
    if (after[s] !== undefined && (!after[s] || typeof after[s] !== 'object' || Array.isArray(after[s])))
      return null;
    for (const [name, spec] of Object.entries(after[s] ?? {}))
      if (before[s]?.[name] !== spec) changes.push(name + '@' + spec);
    if (Object.keys(before[s] ?? {}).some((n) => !(n in (after[s] ?? {})))) return null;
  }
  return changes;
}
async function manifest(root, file, input, name) {
  const dest = path.resolve(root, file);
  if (path.basename(dest) !== 'package.json') return { ignored: true };
  if (!inside(root, dest) || (await fs.realpath(dest)) !== dest) return {};
  const raw = await smallFile(dest, 512 * 1024);
  let next;
  if (name === 'Write') next = input.content;
  else if (
    name === 'Edit' &&
    !input.replace_all &&
    input.old_string &&
    typeof input.new_string === 'string' &&
    raw.split(input.old_string).length === 2
  )
    next = raw.replace(input.old_string, () => input.new_string);
  if (typeof next !== 'string') return {};
  return {
    items: additions(JSON.parse(raw), JSON.parse(next)),
    importer: path.relative(root, path.dirname(dest)) || '.',
  };
}
const inside = (root, p) => p === root || p.startsWith(root + path.sep);
export async function intention(root, event) {
  if (!event || event.hook_event_name !== 'PreToolUse') return { ignored: true };
  if (!inside(root, path.resolve(event.cwd ?? root))) return { ignored: true };
  const cwd = await fs.realpath(event.cwd ?? root);
  if (!inside(root, cwd)) return { ignored: true };
  const name = event.tool_name,
    input = event.tool_input ?? {};
  if (['Bash', 'exec_command', 'shell_command'].includes(name)) {
    const command = input.command ?? input.cmd;
    if (typeof command !== 'string') return {};
    if (
      !/(?:^|[^\w])(?:npm|pnpm|yarn|bun)\s+(?:i|add|install|update|remove|uninstall)\b|package\.json/.test(
        command,
      )
    )
      return { ignored: true };
    const match = command
      .trim()
      .match(/^(?:npm\s+install|pnpm\s+add)\s+(?:(?:--save-exact|-E)\s+)?(\S+)(?:\s+(?:--save-exact|-E))?$/);
    const resolved = await fs.realpath(path.resolve(cwd, input.workdir ?? cwd));
    if (!match || !inside(root, resolved) || !packages.test(match[1])) return {};
    return { items: [match[1]], importer: path.relative(root, resolved) || '.' };
  }
  if (['Edit', 'Write'].includes(name) && typeof input.file_path === 'string')
    return manifest(root, path.resolve(cwd, input.file_path), input, name);
  if (name === 'apply_patch') {
    const patch = input.command ?? input.patch ?? input.input ?? '';
    if (typeof patch !== 'string' || patch.length > 524288) return {};
    if (!patch.includes('package.json')) return { ignored: true };
    // Only a single, exact replacement hunk can be reconstructed without guessing.
    const lines = patch.trimEnd().split('\n');
    if (
      lines[0] !== '*** Begin Patch' ||
      lines.at(-1) !== '*** End Patch' ||
      !lines[1]?.startsWith('*** Update File: ') ||
      !/^@@(?: |$)/.test(lines[2] ?? '')
    )
      return {};
    const body = lines.slice(3, -1);
    if (!body.length || body.some((l) => !/^[-+ ]/.test(l))) return {};
    return manifest(
      root,
      path.resolve(cwd, lines[1].slice(17)),
      {
        old_string: body
          .filter((l) => l[0] !== '+')
          .map((l) => l.slice(1))
          .join('\n'),
        new_string: body
          .filter((l) => l[0] !== '-')
          .map((l) => l.slice(1))
          .join('\n'),
      },
      'Edit',
    );
  }
  return { ignored: true };
}
export async function evaluateHook(ctx, event, strict = true) {
  try {
    const change = await intention(ctx.root, event);
    if (change.ignored || change.items?.length === 0) return {};
    if (change.items?.length !== 1 || !packages.test(change.items[0]))
      return native(strict, 'The dependency edit is unresolved. Inspect the final manifest and lockfile.');
    const pointer = await load(ctx.dir, 'last-choice'),
      saved = pointer && (await load(ctx.dir, pointer.id));
    const r = saved && decisionReceipt.parse(saved.result.receipt),
      c = r?.candidates.find((c) => c.artifact_id === r.selected_id);
    if (
      !r ||
      !c ||
      c.artifact.source !== 'registry' ||
      r.scope.importer !== change.importer ||
      change.items[0] !== c.artifact.name + '@' + c.artifact.version ||
      Date.parse(r.expires_at) <= Date.now()
    )
      return native(strict, 'Choose the exact dependency for this importer before editing.');
    if (saved.link) {
      const link = await load(ctx.dir, 'link');
      if (
        !link ||
        link.id !== saved.link ||
        ![r.scope.target, 'origin/' + r.scope.target].some((ref) => {
          try {
            return baseOid(ctx.root, ref) === r.scope.base_oid;
          } catch {
            return false;
          }
        })
      )
        return native(strict, 'The repository base or device link changed.');
      const status = await ctx.request(link.origin, 'decisions/' + r.decision_id + '/status', {
        token: ctx.keyring('get', link.id),
        timeout: 750,
      });
      if (!status.current) return native(strict, 'Refresh the decision under current policy and evidence.');
    } else {
      const check = await localChoice(ctx.dir, {
        task: r.scope.task,
        importer: r.scope.importer,
        profile: r.scope.profile,
      });
      if (
        check.receipt.selected_id !== r.selected_id ||
        canonicalJson(check.evidence) !== canonicalJson(saved.result.evidence)
      )
        return native(strict, 'Refresh the local public evidence before editing.');
    }
    return {};
  } catch {
    return native(strict, 'Tokpop could not verify this dependency edit.');
  }
}
function configPath(root, client, scope) {
  if (!Object.hasOwn(versions, client) || !['user', 'project'].includes(scope))
    fail(64, 'INVALID_HOOK_SCOPE');
  const base = scope === 'user' ? homedir() : root;
  return client === 'claude'
    ? path.join(base, '.claude', scope === 'project' ? 'settings.local.json' : 'settings.json')
    : path.join(
        scope === 'user' ? process.env.CODEX_HOME || path.join(base, '.codex') : path.join(base, '.codex'),
        'hooks.json',
      );
}
async function config(file) {
  const parent = path.dirname(file);
  try {
    if ((await fs.realpath(parent)) !== parent) fail(4, 'UNSAFE_CONFIG_DIRECTORY');
  } catch (e) {
    if (!missing(e)) throw e;
  }
  try {
    const raw = await smallFile(file, 1024 * 1024),
      data = JSON.parse(raw);
    if (
      !data ||
      data.constructor !== Object ||
      (data.hooks && data.hooks.constructor !== Object) ||
      (data.hooks?.PreToolUse && !Array.isArray(data.hooks.PreToolUse))
    )
      fail(4, 'UNKNOWN_CONFIG_SHAPE');
    return { data, raw, digest: sha(raw) };
  } catch (e) {
    if (missing(e)) return { data: {}, raw: null, digest: sha('absent') };
    throw e;
  }
}
function version(client, executable) {
  try {
    const output = execFileSync(executable ?? client, ['--version'], {
      encoding: 'utf8',
      timeout: 1800,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return output.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] ?? null;
  } catch {
    return null;
  }
}
export async function hookPlan(
  ctx,
  { client, scope = 'project', strict = false, clientBin },
  binary = process.argv[1],
) {
  const file = configPath(ctx.root, client, scope),
    v = version(client, clientBin),
    state = await config(file),
    bin = await fs.realpath(binary);
  if (![bin, ctx.root, process.execPath].every(safeArg)) fail(4, 'UNSAFE_CONFIG_PATH');
  if (!['darwin', 'linux'].includes(process.platform) || v !== versions[client])
    return { mode: 'lookup', client, version: v, supported_version: versions[client] };
  const checksum = sha(await fs.readFile(bin)),
    id = 'P-' + randomUUID();
  const invocation = [
    process.execPath,
    bin,
    'hooks',
    'event',
    '--project',
    ctx.root,
    '--client',
    client,
    ...(strict ? ['--strict'] : []),
  ]
    .map(shellQuote)
    .join(' ');
  const definition = {
    matcher: client === 'claude' ? 'Bash|Edit|Write' : 'Bash|apply_patch',
    hooks: [{ type: 'command', command: invocation, timeout: 2 }],
  };
  const plan = {
    id,
    client,
    scope,
    root: ctx.root,
    platform: process.platform,
    file,
    binary: bin,
    checksum,
    version: v,
    client_bin: clientBin ?? client,
    fingerprint: state.digest,
    expires_at: new Date(Date.now() + 600000).toISOString(),
    definition,
  };
  await save(ctx.dir, id, plan);
  return plan;
}
async function rewrite(file, change) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if ((await fs.realpath(path.dirname(file))) !== path.dirname(file)) fail(4, 'UNSAFE_CONFIG_DIRECTORY');
  const guard = file + '.tokpop-lock';
  let handle;
  try {
    handle = await fs.open(guard, 'wx', 0o600);
  } catch {
    fail(4, 'CONFIG_BUSY');
  }
  try {
    const state = await config(file),
      data = await change(state);
    if (!data) return;
    const tmp = file + '.' + randomUUID();
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      if ((await config(file)).digest !== state.digest) fail(3, 'CONFIG_CHANGED');
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  } finally {
    await handle.close();
    await fs.unlink(guard);
  }
}
export async function hookApply(ctx, id) {
  const p = await load(ctx.dir, id);
  if (
    !p ||
    p.id !== id ||
    p.root !== ctx.root ||
    p.file !== configPath(ctx.root, p.client, p.scope) ||
    Date.parse(p.expires_at) <= Date.now() ||
    sha(await fs.readFile(p.binary)) !== p.checksum ||
    version(p.client, p.client_bin) !== p.version
  )
    fail(3, 'PLAN_STALE');
  const record = 'installed-' + p.client + '-' + p.scope;
  return locked(ctx.dir, async () => {
    const prior = await load(ctx.dir, record);
    await rewrite(p.file, async (state) => {
      const a = state.data.hooks?.PreToolUse ?? [],
        same = a.some((x) => canonicalJson(x) === canonicalJson(p.definition));
      if (same && prior?.id === id) return null;
      if (state.digest !== p.fingerprint || prior || same) fail(3, 'PLAN_STALE');
      // Journal ownership first so an interrupted write can be diagnosed and removed.
      await save(ctx.dir, record, p);
      return { ...state.data, hooks: { ...state.data.hooks, PreToolUse: [...a, p.definition] } };
    });
    return {
      installed: true,
      client: p.client,
      trust: p.client === 'codex' ? 'review in /hooks' : 'review client settings',
    };
  });
}
export async function hookRemove(ctx, client, scope = 'project') {
  const key = 'installed-' + client + '-' + scope,
    file = configPath(ctx.root, client, scope);
  return locked(ctx.dir, async () => {
    const p = await load(ctx.dir, key);
    if (!p) return { removed: false };
    await rewrite(file, (state) => {
      const a = state.data.hooks?.PreToolUse ?? [],
        matches = a.filter((x) => canonicalJson(x) === canonicalJson(p.definition));
      if (matches.length > 1) fail(3, 'CONFIG_AMBIGUOUS');
      if (!matches.length) return null;
      return {
        ...state.data,
        hooks: {
          ...state.data.hooks,
          PreToolUse: a.filter((x) => canonicalJson(x) !== canonicalJson(p.definition)),
        },
      };
    });
    await fs.unlink(path.join(ctx.dir, key + '.json'));
    return { removed: true };
  });
}
export async function hookDoctor(ctx, client, scope = 'project') {
  const file = configPath(ctx.root, client, scope),
    p = await load(ctx.dir, 'installed-' + client + '-' + scope),
    s = await config(file);
  const installed =
    !!p && (s.data.hooks?.PreToolUse ?? []).some((x) => canonicalJson(x) === canonicalJson(p.definition));
  const binary_ok = installed && sha(await fs.readFile(p.binary)) === p.checksum,
    v = version(client, p?.client_bin);
  const denial = await evaluateHook(ctx, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    cwd: ctx.root,
    tool_input: { command: 'npm install fixture@0.0.0' },
  });
  return {
    client,
    platform: process.platform,
    version: v,
    installed,
    binary_ok,
    configuration_fingerprint: s.digest,
    self_test: denial.hookSpecificOutput?.permissionDecision === 'deny' ? 'passed' : 'failed',
    tested_at: new Date().toISOString(),
    mode: installed && binary_ok && v === versions[client] ? 'configured' : 'lookup',
    native_trust: 'check in client /hooks',
  };
}
export async function nativeEvent(ctx, client, strict) {
  if (!Object.hasOwn(versions, client)) fail(64, 'UNKNOWN_CLIENT');
  const timeout = setTimeout(() => {
    process.stdout.write(JSON.stringify(native(strict, 'Tokpop verification timed out.')) + '\n', () =>
      process.exit(0),
    );
  }, 1150);
  try {
    const parts = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 524288) return native(strict, 'Hook input exceeded the local limit.');
      parts.push(chunk);
    }
    try {
      return await evaluateInWorker(
        ctx,
        JSON.parse(Buffer.concat(parts).toString('utf8')),
        strict,
        await fs.realpath(process.argv[1]),
      );
    } catch {
      return native(strict, 'Invalid hook input.');
    }
  } finally {
    clearTimeout(timeout);
  }
}

export async function evaluateInWorker(ctx, event, strict, binary) {
  const { Worker } = await import('node:worker_threads');
  return new Promise((resolve) => {
    const worker = new Worker(binary, {
      workerData: { root: ctx.root, dir: ctx.dir, event, strict },
      stdout: true,
      stderr: true,
    });
    worker.once('message', (value) => {
      resolve(value);
      void worker.terminate();
    });
    worker.once('error', () => resolve(native(strict, 'Tokpop verification is unavailable.')));
    worker.once('exit', () => resolve(native(strict, 'Tokpop verification stopped.')));
  });
}
