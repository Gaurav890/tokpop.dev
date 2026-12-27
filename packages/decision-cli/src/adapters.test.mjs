import { beforeEach, afterEach, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { protocol } from './protocol.mjs';
import { evaluateHook, hookPlan, hookApply, hookRemove, hookDoctor, intention } from './hooks.mjs';
import { choose, importRelease, profile, task } from './decisions.mjs';
import { sha } from './local.mjs';
import pins from '../../csv-evidence/fixtures/candidate-inputs.json';
let ctx, bin;
beforeEach(async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hooks-fixture-'))),
    dir = path.join(root, 'state');
  await fs.mkdir(dir);
  ctx = { root, dir };
  bin = path.join(root, 'fixture-bin');
  await fs.writeFile(bin, '#!/bin/sh\necho 2.1.358\n', { mode: 0o700 });
});
afterEach(() => fs.rm(ctx.root, { recursive: true, force: true }));
it('allows only bounded read-only tools after initialization', async () => {
  const call = protocol(ctx),
    msg = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
  expect((await call(msg('tools/list'))).error.code).toBe(-32002);
  await call(
    msg('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'fixture' }, capabilities: {} }),
  );
  await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
  expect((await call(msg('tools/list'))).result.tools.map((t) => t.name)).toEqual([
    'resolve_dependency',
    'explain_decision',
    'check_dependency_diff',
  ]);
  expect(
    (
      await call(
        msg('tools/call', {
          name: 'resolve_dependency',
          arguments: { task, node: '22', module: 'esm', require: ['keep_ids'], credential: 'x' },
        }),
      )
    ).error.code,
  ).toBe(-32602);
  const res = await call(
    msg('tools/call', {
      name: 'resolve_dependency',
      arguments: { task, node: '22', module: 'esm', require: ['keep_ids'] },
    }),
  );
  expect(JSON.parse(res.result.content[0].text).receipt.action).toBe('review');
});
it.each(['claude', 'codex'])(
  'plans, applies, diagnoses and removes %s hooks without changing other entries',
  async (client) => {
    const v = client === 'claude' ? '2.1.358' : '0.180.0-alpha.5.1';
    await fs.writeFile(bin, '#!/bin/sh\necho ' + v + '\n');
    const file = path.join(
      ctx.root,
      client === 'claude' ? '.claude/settings.local.json' : '.codex/hooks.json',
    );
    await fs.mkdir(path.dirname(file));
    const previous = { matcher: 'Read', hooks: [] };
    await fs.writeFile(file, JSON.stringify({ hooks: { PreToolUse: [previous] } }));
    const plan = await hookPlan(ctx, { client, clientBin: bin, strict: true }, bin);
    expect(plan.definition.hooks[0].command).toContain('--strict');
    await fs.appendFile(file, ' ');
    await expect(hookApply(ctx, plan.id)).rejects.toThrow('PLAN_STALE');
    const fresh = await hookPlan(ctx, { client, clientBin: bin, strict: true }, bin);
    await hookApply(ctx, fresh.id);
    await hookApply(ctx, fresh.id);
    expect((await hookDoctor(ctx, client)).self_test).toBe('passed');
    expect((await hookDoctor(ctx, client)).installed).toBe(true);
    await hookRemove(ctx, client);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).hooks.PreToolUse).toEqual([previous]);
    expect((await hookDoctor(ctx, client)).mode).toBe('lookup');
  },
);
it('denies an unselected version and opaque patch, then passes an exact selected edit through to native permission handling', async () => {
  const event = (tool_name, tool_input) => ({
    hook_event_name: 'PreToolUse',
    cwd: ctx.root,
    tool_name,
    tool_input,
  });
  const check = (n, i) => evaluateHook(ctx, event(n, i), true);
  expect(
    (await check('Bash', { command: 'npm install csv-parse@1.0.0' })).hookSpecificOutput.permissionDecision,
  ).toBe('deny');
  expect(
    (await check('Bash', { command: 'npm install csv-parse@6.1.0 && other' })).hookSpecificOutput
      .permissionDecision,
  ).toBe('deny');
  const p = pins.artifacts[1],
    artifact = {
      source: 'registry',
      name: p.name,
      version: p.version,
      registry: p.registry,
      integrity: p.integrity,
      closure_digest: p.closure,
      peer_context: null,
      patch_digest: null,
    };
  const now = new Date(),
    rt = profile('22'),
    e = {
      release: 'reviewed',
      cell: 'cell',
      profile: rt,
      adapter: 'a',
      options: { coerce: false },
      observed_at: now.toISOString(),
      expires_at: new Date(+now + 3600000).toISOString(),
      parents: 100,
      passed: 100,
      repetitions: 3,
      independent: true,
      keep_ids: 'pass',
    };
  const bytes = JSON.stringify({
    schema: 'public.release.v1',
    checked_at: now.toISOString(),
    entries: [
      {
        artifact_id: 'pkg-' + p.closure,
        artifact,
        availability: 'new',
        approval_expires_at: null,
        cells: [{ evidence: e, state: 'current', times: {} }],
        license: 'MIT',
        hard_denial: false,
      },
    ],
  });
  const file = path.join(ctx.root, 'release');
  await fs.writeFile(file, bytes);
  await importRelease(ctx.dir, file, sha(bytes));
  await choose(ctx, { task, profile: rt, importer: '.', require: ['keep_ids'] });
  expect(await check('Bash', { command: 'pnpm add csv-parse@6.1.0' })).toEqual({});
  const manifest = path.join(ctx.root, 'package.json');
  await fs.writeFile(manifest, '{}\n');
  const change = '{"dependencies":{"csv-parse":"6.1.0"}}';
  expect(await check('Edit', { file_path: manifest, old_string: '{}', new_string: change })).toEqual({});
  const patch = '*** Begin Patch\n*** Update File: package.json\n@@\n-{}\n+' + change + '\n*** End Patch';
  expect((await intention(ctx.root, event('apply_patch', { command: patch }))).items).toEqual([
    'csv-parse@6.1.0',
  ]);
  expect(
    (await check('apply_patch', { command: 'opaque package.json' })).hookSpecificOutput.permissionDecision,
  ).toBe('deny');
});
