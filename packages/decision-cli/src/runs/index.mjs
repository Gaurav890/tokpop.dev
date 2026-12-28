import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { decisionReceipt, canonicalJson } from '@tokpop/decision-contracts';
import { transferPlan, usage } from '@tokpop/decision-contracts/meter';
import { openDedicatedSource } from '@tokpop/usage-core/dedicated-readers';
import { valueUsage, rateCatalog, catalogDigest } from '@tokpop/usage-core/rates';
import { load, save, locked, validId, sha, fail, missing, smallFile } from '../local.mjs';
const reasons = ['assertion_failed', 'build_failed', 'repair', 'interrupted'];
async function choice(ctx, id, fresh = true) {
  if (!validId(id)) fail(64, 'DECISION_REQUIRED');
  const saved = await load(ctx.dir, id),
    r = saved && decisionReceipt.parse(saved.result.receipt),
    selected = r?.candidates.find((c) => c.artifact_id === r.selected_id);
  if (
    !selected ||
    !['select', 'reuse'].includes(r.action) ||
    (fresh && Date.parse(r.expires_at) <= Date.now())
  )
    fail(3, 'ELIGIBLE_SAVED_DECISION_REQUIRED');
  return {
    id,
    artifact: selected.artifact_id,
    identity: selected.artifact,
    scope: r.scope,
    link: saved.link,
  };
}
function sourceOptions(s) {
  return {
    file: s.file,
    session: s.session,
    model: s.model,
    protocol: s.protocol,
    basis: s.basis,
    span: s.span,
    attempt: s.attempt,
    segment: s.segment,
    aliasKey: Buffer.from(s.key, 'base64url'),
    catalog: [{ source: s.source, adapter: s.adapter, model: s.model, alias: s.alias }],
    boundary: s.boundary,
  };
}
async function openSpan(ctx, selected, flags, attempt, segment, reason) {
  const source = flags.source,
    protocol = flags.protocol ?? (source === 'claude' ? 'claude-session-v1' : 'exec-json-v1');
  if (
    !['claude', 'codex'].includes(source) ||
    !(source === 'claude' ? ['claude-session-v1'] : ['exec-json-v1', 'app-server-v2']).includes(protocol)
  )
    fail(64, 'UNSUPPORTED_SOURCE');
  const file = flags.file ?? (await ctx.prompt('Dedicated session file for this span:'));
  const session = flags.session ?? (await ctx.prompt('Expected dedicated session ID:'));
  const model = flags.model ?? (await ctx.prompt('Expected model ID:')),
    alias = flags['model-alias'] ?? model,
    basis = flags.basis ?? 'unknown';
  if (
    !file ||
    !session ||
    session.length > 256 ||
    !validId(alias) ||
    !model ||
    !['api', 'subscription', 'unknown'].includes(basis)
  )
    fail(64, 'SOURCE_BINDING_REQUIRED');
  const location = path.resolve(file);
  if (
    !(await ctx.confirm(
      'Read only new records in ' +
        location +
        ' for this ' +
        source +
        ' session and ' +
        selected.id +
        '? Keep the counters on this device.',
    ))
  )
    fail(3, 'LOCAL_CONSENT_REQUIRED');
  const s = {
    file: location,
    session,
    model,
    alias,
    source,
    protocol,
    basis,
    span: randomUUID(),
    attempt,
    segment,
    reason,
    adapter: protocol === 'app-server-v2' ? 2 : 1,
    key: randomBytes(32).toString('base64url'),
    decision: selected.id,
    artifact: selected.artifact,
    tenant: selected.scope.tenant,
  };
  try {
    await fs.lstat(location);
  } catch (e) {
    if (!missing(e)) throw e;
    await fs.writeFile(location, '', { flag: 'wx', mode: 0o600 });
  }
  const handle = await openDedicatedSource(sourceOptions(s));
  try {
    s.boundary = handle.boundary;
    return s;
  } finally {
    await handle.close();
  }
}
async function finish(run, complete) {
  const s = run.active;
  if (!s) return;
  let normalized;
  try {
    const handle = await openDedicatedSource(sourceOptions(s));
    normalized = await handle.finish({ complete });
  } catch {
    normalized = { events: [], gap_codes: ['MISSING_RANGE'] };
  }
  const events = normalized.events.map((e) => usage.parse(e));
  const meta = {
    span: s.span,
    attempt: s.attempt,
    segment: s.segment,
    reason: s.reason,
    decision: s.decision,
    artifact: s.artifact,
    source: s.source,
    adapter: s.adapter,
    model: s.alias,
    basis: s.basis,
    started_at: new Date(s.boundary.started).toISOString(),
    count: events.length,
    digest: sha(canonicalJson(events)),
    gaps: normalized.gap_codes,
  };
  run.spans.push({ meta, events, ended_at: new Date().toISOString(), tenant: s.tenant ?? null });
  run.active = null;
}
async function getRun(ctx, id) {
  if (!/^R-[0-9a-f-]{36}$/.test(id ?? '')) fail(64, 'INVALID_RUN');
  const run = await load(ctx.dir, id);
  if (!run || run.id !== id) fail(3, 'RUN_UNAVAILABLE');
  return run;
}
export function preview(run) {
  return {
    run: run.id,
    state: run.state,
    timing: 'local_only',
    active: !!run.active,
    spans: run.spans.map((s) => ({ metadata: s.meta, events: s.events })),
    sharing: run.shared?.state ?? 'local',
    remote_run: run.shared?.remote ?? null,
    omissions: [
      'source paths',
      'session IDs',
      'prompts',
      'messages',
      'tool inputs',
      'unobserved intervals',
      'unverified prices',
    ],
  };
}
async function transfer(ctx, run, workspace) {
  if (run.state !== 'stopped' || !run.spans.length) fail(3, 'STOP_BEFORE_SHARING');
  const link = await load(ctx.dir, 'link');
  if (!link || link.tenant !== workspace) fail(3, 'MATCHING_WORKSPACE_LINK_REQUIRED');
  if (run.shared?.state === 'revoked') fail(3, 'SHARING_REVOKED');
  const sharedResult = (id) => ({ state: 'sent', run: id, timing: 'local_only', receipt_path: '/org/' + encodeURIComponent(workspace) + '/integrations/' + encodeURIComponent(id) });
  if (run.shared?.state === 'sent') return sharedResult(run.shared.remote);
  ctx.notice(JSON.stringify(preview(run), null, 2));
  if (
    !(await ctx.confirm(
      'Share exactly this preview with workspace ' +
        workspace +
        '? The browser will request a separate grant.',
    ))
  )
    fail(3, 'SHARING_CONSENT_REQUIRED');
  const token = ctx.keyring('get', link.id),
    mappings = new Map();
  for (const s of run.spans) {
    const selected = await choice(ctx, s.meta.decision, false);
    if (selected.link === link.id) {
      mappings.set(selected.id, selected.id);
      continue;
    }
    if (selected.link) fail(3, 'DECISION_SCOPE_CHANGED');
    if (!mappings.has(selected.id)) {
      const q = {
        task: selected.scope.task,
        profile: selected.scope.profile,
        importer: selected.scope.importer,
        require: ['keep_ids'],
      };
      const result = await ctx.request(link.origin, 'decisions', {
          method: 'POST',
          key: sha(run.id + selected.id),
          token,
          body: q,
        }),
        r = decisionReceipt.parse(result.receipt);
      const same = r.candidates.find((c) => c.artifact_id === r.selected_id);
      if (
        !same ||
        canonicalJson(same.artifact) !== canonicalJson(selected.identity) ||
        r.scope.tenant !== workspace ||
        r.scope.repository !== link.repository
      )
        fail(3, 'SELECTION_CHANGED');
      mappings.set(selected.id, r.decision_id);
    }
  }
  const plan = transferPlan.parse({
    schema: 'run.transfer.v1',
    timing: 'local_only',
    spans: run.spans.map(({ meta }) => ({ ...meta, decision: mappings.get(meta.decision) })),
  });
  if (!run.shared) {
    const id = randomUUID(),
      secret = randomBytes(32).toString('base64url');
    ctx.keyring('set', id, secret);
    run.shared = { id, link: link.id, state: 'pending', tenant: workspace };
    await save(ctx.dir, run.id, run);
  }
  const share = run.shared;
  if (share.link !== link.id) fail(3, 'SCOPE_MISMATCH');
  const headers = { 'x-tokpop-transfer': ctx.keyring('get', share.id) },
    route = 'run-transfers/' + share.id;
  const req = (suffix, args) => ctx.request(link.origin, route + suffix, { token, headers, ...args });
  try {
    const begin = await req('', { method: 'POST', body: plan });
    if (begin.verification_path !== '/api/v2/run-transfers/' + workspace + '/' + share.id + '/confirm')
      fail(4, 'INVALID_CONSENT_URL');
    ctx.notice('Review the exact contribution at ' + link.origin + begin.verification_path);
    const deadline = Date.now() + 600000;
    for (;;) {
      const status = await req('', {});
      if (status.state === 'sent') {
        share.remote = status.run;
        break;
      }
      if (status.state === 'approved') {
        const result = await req('/events', { method: 'POST', body: run.spans.map((s) => s.events) });
        if (result.state !== 'sent' || !validId(result.run)) fail(4, 'UPLOAD_UNCONFIRMED');
        share.remote = result.run;
        break;
      }
      if (status.state !== 'pending' || Date.now() >= deadline) fail(3, 'CONSENT_EXPIRED');
      await ctx.wait(3000);
    }
  } catch (e) {
    if (e.message === 'CONSENT_EXPIRED') {
      ctx.keyring('delete', share.id);
      run.shared = null;
      await save(ctx.dir, run.id, run);
    }
    throw e;
  }
  share.state = 'sent';
  await save(ctx.dir, run.id, run);
  return sharedResult(share.remote);
}
export async function runCommand(ctx, op, id, flags) {
  if (op === 'list')
    return {
      runs: (await fs.readdir(ctx.dir))
        .filter((n) => /^R-[a-f0-9-]{36}\.json$/.test(n))
        .map((n) => n.slice(0, -5))
        .sort(),
    };
  if (op === 'value') {
    if (!flags.catalog || !/^[0-9a-f]{64}$/.test(flags.digest ?? ''))
      fail(64, 'PINNED_RATE_CATALOG_REQUIRED');
    const run = await getRun(ctx, id);
    const card = rateCatalog.parse(JSON.parse(await smallFile(path.resolve(flags.catalog), 1024 * 1024)));
    if (catalogDigest(card) !== flags.digest) fail(3, 'RATE_CATALOG_CHANGED');
    const tenant = run.spans[0]?.tenant ?? null;
    if (card.tenant !== null && (!tenant || run.spans.some((s) => s.tenant !== card.tenant)))
      fail(3, 'RATE_SCOPE_MISMATCH');
    const dimensions = Object.fromEntries(
      ['tier', 'channel', 'region', 'context_band'].flatMap((k) =>
        flags[k.replace('_', '-')] ? [[k, flags[k.replace('_', '-')]]] : [],
      ),
    );
    return valueUsage(
      card,
      run.spans.flatMap((s) => s.events),
      Object.fromEntries(
        run.spans.map((s) => [s.meta.span, { from: s.meta.started_at, until: s.ended_at ?? null }]),
      ),
      {
        tenant,
        dimensions,
        complete:
          run.state === 'stopped' &&
          !run.active &&
          run.spans.every((s) => s.meta.count > 0 && !s.meta.gaps.length),
      },
    );
  }
  if (op === 'show') return preview(await getRun(ctx, id));
  return locked(ctx.dir, async () => {
    if (op === 'start') {
      if (!flags.local) fail(64, 'EXPLICIT_LOCAL_MODE_REQUIRED');
      const selected = await choice(ctx, flags.decision),
        active = await openSpan(ctx, selected, flags, 1, 1, 'start');
      const run = {
        id: 'R-' + randomUUID(),
        state: 'active',
        attempt: 1,
        segment: 1,
        decision: selected.id,
        active,
        spans: [],
        shared: null,
      };
      await save(ctx.dir, run.id, run);
      return { run: run.id, state: 'active', sharing: 'local' };
    }
    const run = await getRun(ctx, id);
    if (op === 'send') return transfer(ctx, run, flags.workspace);
    if (op === 'revoke') {
      const share = run.shared;
      if (!share || share.state === 'revoked') return { revoked: true, remote: share?.remote ?? null };
      const link = await load(ctx.dir, 'link');
      if (link?.id !== share.link) fail(3, 'MATCHING_WORKSPACE_LINK_REQUIRED');
      if (!(await ctx.confirm('Revoke sharing for this run in workspace ' + share.tenant + '?')))
        fail(3, 'CONSENT_REQUIRED');
      await ctx.request(link.origin, 'run-transfers/' + share.id, {
        method: 'DELETE',
        token: ctx.keyring('get', link.id),
        headers: { 'x-tokpop-transfer': ctx.keyring('get', share.id) },
      });
      share.state = 'revoked';
      await save(ctx.dir, id, run);
      ctx.keyring('delete', share.id);
      return { revoked: true, remote: share.remote ?? null };
    }
    if (op === 'purge') {
      if (
        !flags.local ||
        !(await ctx.confirm(
          'Erase the local run ' +
            id +
            '? Remote sharing status: ' +
            (run.shared?.state ?? 'local only') +
            '.',
        ))
      )
        fail(3, 'LOCAL_CONSENT_REQUIRED');
      if (run.shared?.id && run.shared.state !== 'revoked') ctx.keyring('delete', run.shared.id);
      await fs.unlink(path.join(ctx.dir, id + '.json'));
      return { local: 'purged', remote: run.shared?.state ?? 'none', remote_run: run.shared?.remote ?? null };
    }
    if (run.state === 'stopped') {
      if (op === 'stop') return { run: id, state: 'stopped' };
      fail(3, 'RUN_STOPPED');
    }
    if (op === 'stop') {
      await finish(run, true);
      run.state = 'stopped';
    } else if (op === 'pause') {
      if (!run.active) fail(3, 'RUN_PAUSED');
      await finish(run, false);
      run.state = 'paused';
    } else if (['retry', 'resume', 'switch'].includes(op)) {
      if (op === 'resume' && run.active) fail(3, 'PAUSE_BEFORE_RESUME');
      if (op === 'retry' && !reasons.includes(flags.reason)) fail(64, 'RETRY_REASON_REQUIRED');
      const selected = await choice(ctx, op === 'switch' ? flags.decision : run.decision, op === 'switch');
      if (op === 'switch' && selected.id === run.decision) fail(64, 'NEW_DECISION_REQUIRED');
      const a = run.attempt + (op === 'retry' ? 1 : 0),
        s = run.segment + (op === 'switch' ? 1 : 0);
      const interrupted = op === 'retry' && flags.reason === 'interrupted';
      await finish(run, !interrupted);
      // Seal the previous range even if the new binding or consent fails.
      run.state = 'paused';
      await save(ctx.dir, id, run);
      const last = run.spans.at(-1)?.meta;
      run.active = await openSpan(
        ctx,
        selected,
        { ...flags, source: flags.source ?? last?.source },
        a,
        s,
        op === 'retry' ? flags.reason : op,
      );
      run.attempt = a;
      run.segment = s;
      run.decision = selected.id;
      run.state = 'active';
    } else fail(64, 'UNKNOWN_RUN_COMMAND');
    await save(ctx.dir, id, run);
    return { run: id, state: run.state, attempt: run.attempt, segment: run.segment, sharing: 'local' };
  });
}
