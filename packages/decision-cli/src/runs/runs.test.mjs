import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCommand } from './index.mjs';
import { load, save } from '../local.mjs';
import vectors from '../../../decision-contracts/fixtures/v1/decision-vectors.json';
let ctx, choice, file, session, model;
beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'run-fixture-'));
  ctx = {
    dir,
    root: dir,
    request: vi.fn(),
    keyring: vi.fn(),
    confirm: async () => true,
    notice: () => {},
    wait: async () => {},
    prompt: async () => '',
  };
  const receipt = {
    ...vectors.envelope,
    action: 'select',
    candidate_set_complete: true,
    selected_id: vectors.candidates.eligible.artifact_id,
    candidates: [structuredClone(vectors.candidates.eligible)],
    reasons: ['MANDATORY_PASS'],
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 300000).toISOString(),
  };
  receipt.candidates[0].evidence.observed_at = receipt.issued_at;
  receipt.candidates[0].evidence.expires_at = new Date(Date.now() + 3600000).toISOString();
  choice = 'D-' + randomUUID();
  receipt.decision_id = choice;
  await save(dir, choice, { result: { receipt }, link: 'fixture-link' });
  file = path.join(dir, 'dedicated.jsonl');
  session = 'private-session-123';
  model = 'fixture-model';
});
afterEach(() => fs.rm(ctx.dir, { recursive: true, force: true }));
const records = (source) =>
  source === 'claude'
    ? [
        {
          type: 'assistant',
          sessionId: session,
          message: {
            id: 'private-message',
            model,
            stop_reason: 'end_turn',
            content: 'private user text',
            usage: {
              input_tokens: 10,
              output_tokens: 2,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
            },
          },
        },
      ]
    : [
        { type: 'thread.started', thread_id: session },
        { type: 'turn.started' },
        {
          type: 'turn.completed',
          usage: {
            input_tokens: 10,
            cached_input_tokens: 2,
            output_tokens: 4,
            total_tokens: 14,
            reasoning_output_tokens: 1,
            cache_write_input_tokens: 0,
          },
        },
      ];
it.each(['claude', 'codex'])(
  'captures, pauses, resumes, retries, switches, sends and revokes an explicit %s session',
  async (source) => {
    const f = { local: true, decision: choice, source, file, session, model, basis: 'api' };
    const record = () =>
      fs.appendFile(
        file,
        records(source)
          .map((r) => JSON.stringify(r) + '\n')
          .join(''),
      );
    const { run } = await runCommand(ctx, 'start', null, f);
    await record();
    await runCommand(ctx, 'pause', run, {});
    await fs.appendFile(file, 'ignored while paused\n');
    await runCommand(ctx, 'resume', run, f);
    await record();
    await runCommand(ctx, 'retry', run, { ...f, reason: 'assertion_failed' });
    await record();
    const other = 'D-' + randomUUID(),
      saved = await load(ctx.dir, choice);
    saved.result.receipt.decision_id = other;
    await save(ctx.dir, other, saved);
    await runCommand(ctx, 'switch', run, { ...f, decision: other });
    await record();
    await runCommand(ctx, 'stop', run, {});
    const p = await runCommand(ctx, 'show', run, { preview: true });
    expect(p.spans.map((s) => [s.metadata.attempt, s.metadata.segment, s.events.length])).toEqual([
      [1, 1, 1],
      [1, 1, 1],
      [2, 1, 1],
      [2, 2, 1],
    ]);
    for (const privateValue of [file, session, 'private-message', 'private user text'])
      expect(JSON.stringify(p)).not.toContain(privateValue);
    expect(ctx.request).not.toHaveBeenCalled();
    await save(ctx.dir, 'link', {
      id: 'fixture-link',
      tenant: '77',
      repository: '90',
      origin: 'https://fixture.invalid',
    });
    const secrets = new Map([['fixture-link', 'decision-token']]);
    ctx.keyring = (op, key, v) =>
      op === 'set' ? secrets.set(key, v) : op === 'delete' ? secrets.delete(key) : secrets.get(key);
    let captured,
      approved = false,
      remote = randomUUID();
    ctx.request.mockImplementation(async (_origin, route, args) => {
      if (args.method === 'DELETE') return { state: 'revoked' };
      if (route.endsWith('/events')) {
        expect(approved).toBe(true);
        captured = args.body;
        return { state: 'sent', run: remote };
      }
      if (args.method === 'POST')
        return { verification_path: '/api/v2/run-transfers/77/' + route.split('/')[1] + '/confirm' };
      approved = true;
      return { state: 'approved' };
    });
    await expect(
      runCommand({ ...ctx, confirm: async () => false }, 'send', run, { workspace: '77' }),
    ).rejects.toThrow('SHARING_CONSENT_REQUIRED');
    expect((await runCommand(ctx, 'send', run, { workspace: '77' })).state).toBe('sent');
    expect(captured).toHaveLength(4);
    expect(await runCommand(ctx, 'revoke', run, {})).toMatchObject({ revoked: true, remote });
    expect(await runCommand(ctx, 'purge', run, { local: true })).toMatchObject({
      local: 'purged',
      remote: 'revoked',
    });
    expect((await runCommand(ctx, 'list', null, {})).runs).toEqual([]);
  },
);
it('refuses unattended capture and marks a replaced file as a gap', async () => {
  const f = { local: true, decision: choice, source: 'claude', file, session, model };
  await expect(runCommand({ ...ctx, confirm: async () => false }, 'start', null, f)).rejects.toThrow(
    'LOCAL_CONSENT_REQUIRED',
  );
  await expect(fs.stat(file)).rejects.toThrow();
  const { run } = await runCommand(ctx, 'start', null, f);
  await fs.rename(file, file + '.old');
  await fs.writeFile(file, 'private replacement\n');
  await runCommand(ctx, 'stop', run, {});
  expect((await runCommand(ctx, 'show', run, {})).spans[0].metadata.gaps).toEqual(['MISSING_RANGE']);
});
