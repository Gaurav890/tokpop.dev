import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { decisionReceipt, canonicalJson } from '@tokpop/decision-contracts';
import { baseline } from '@tokpop/decision-contracts/policy';
import { entry, select, timingTable } from '@tokpop/resolver';
import { inspectDependencies, diffDependencies } from '@tokpop/dependency-diff';
import pins from '../../csv-evidence/fixtures/candidate-inputs.json';
import {
  sha,
  load,
  save,
  fail,
  smallFile,
  baseOid,
  baseTree,
  workingTree,
  locked,
  validId,
  oid,
} from './local.mjs';
export const task = 'csv.parse@1';
export function profile(node, module = 'esm', require = 'keep_ids') {
  if (module !== 'esm' || require !== 'keep_ids') fail(64, 'UNSUPPORTED_PROFILE');
  const version = { 22: '22.13.0', 24: '24.12.0', '22.13.0': '22.13.0', '24.12.0': '24.12.0' }[node];
  if (!version) fail(64, 'UNSUPPORTED_PROFILE');
  return 'node' + version + '-linux-x64-esm';
}
export const exitFor = (action) =>
  ({ select: 0, reuse: 0, eligible: 0, verified_noop: 0, deny: 2, no_match: 2, review: 3, incomplete: 3 })[
    action
  ] ?? 4;
function emptyCatalog() {
  return pins.artifacts.map((p) => ({
    artifact_id: 'pkg-' + p.closure,
    artifact: {
      source: 'registry',
      name: p.name,
      version: p.version,
      registry: p.registry,
      integrity: p.integrity,
      closure_digest: p.closure,
      peer_context: null,
      patch_digest: null,
    },
    availability: 'new',
    approval_expires_at: null,
    cells: [],
    license: null,
    hard_denial: false,
  }));
}
export async function localChoice(dir, query, now = new Date()) {
  const cache = await load(dir, 'public-release');
  const pack =
    cache &&
    sha(cache.bytes) === cache.digest &&
    Date.parse(cache.checked_at) <= +now &&
    +now - Date.parse(cache.checked_at) < 900000
      ? JSON.parse(cache.bytes)
      : null;
  const entries = pack ? pack.entries.map((v) => entry.parse(v)) : emptyCatalog();
  const scope = {
    actor: 'local',
    tenant: 'local',
    repository: 'local',
    installation: 'local',
    generation: 1,
    importer: query.importer,
    target: 'local',
    base_oid: query.base_oid ?? '0'.repeat(40),
    task,
    profile: query.profile,
    constraints_digest: sha(canonicalJson({ require: ['keep_ids'] })),
    policy_digest: sha(canonicalJson(baseline)),
    policy_rev: 1,
  };
  return select({
    scope,
    entries,
    ...(pack?.timing ? { timing: timingTable.parse(pack.timing) } : {}),
    profiles: [query.profile],
    issued_at: now.toISOString(),
    decision_id: 'L-' + randomUUID(),
    policy: baseline,
    set_complete: entries.length === pins.artifacts.length,
    mapped: true,
    context_ready: true,
    context_expires_at:
      cache && entries.some((e) => e.cells.length)
        ? new Date(Date.parse(cache.checked_at) + 900000).toISOString()
        : null,
  });
}
export async function importRelease(dir, file, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest ?? '')) fail(64, 'TRUSTED_DIGEST_REQUIRED');
  return storeRelease(dir, await smallFile(file), digest);
}
export async function storeRelease(dir, bytes, digest) {
  if (sha(bytes) !== digest) fail(4, 'CHECKSUM_MISMATCH');
  const pack = JSON.parse(bytes);
  if (
    pack.schema !== 'public.release.v1' ||
    !Array.isArray(pack.entries) ||
    pack.entries.length > 64 ||
    !Number.isFinite(Date.parse(pack.checked_at)) ||
    Date.parse(pack.checked_at) > Date.now() ||
    Date.now() - Date.parse(pack.checked_at) >= 900000
  )
    fail(4, 'STALE_RELEASE');
  timingTable.parse(pack.timing ?? []);
  for (const e of pack.entries) {
    const parsed = entry.parse(e);
    if (
      parsed.availability !== 'new' ||
      parsed.artifact.source !== 'registry' ||
      !emptyCatalog().some((p) => canonicalJson(p.artifact) === canonicalJson(parsed.artifact))
    )
      fail(4, 'INVALID_PUBLIC_RELEASE');
  }
  await save(dir, 'public-release', { bytes, digest, checked_at: pack.checked_at });
  return { digest, checked_at: pack.checked_at };
}
export async function request(
  origin,
  route,
  { method = 'GET', token, body, key, timeout = 10000, headers = {} } = {},
) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    fail(64, 'INVALID_SERVER');
  }
  if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password)
    fail(64, 'HTTPS_ORIGIN_REQUIRED');
  const response = await fetch(origin + '/api/v2/' + route, {
    method,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
    headers: {
      ...headers,
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(key ? { 'idempotency-key': key } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    fail(
      response.status === 409 || response.status === 422 ? 3 : 4,
      validId(problem.code) ? problem.code : 'API_UNAVAILABLE',
    );
  }
  return response.json();
}
export async function choose(ctx, q, { persist = true, offline = false } = {}) {
  const link = offline ? null : await load(ctx.dir, 'link');
  let r;
  if (link) {
    const token = ctx.keyring('get', link.id);
    r = await ctx.request(link.origin, 'decisions', { method: 'POST', token, key: randomUUID(), body: q });
  } else r = await localChoice(ctx.dir, q);
  const receipt = decisionReceipt.parse(r.receipt);
  if (
    receipt.scope.task !== q.task ||
    receipt.scope.importer !== q.importer ||
    receipt.scope.profile !== q.profile ||
    (link && (receipt.scope.tenant !== link.tenant || receipt.scope.repository !== link.repository))
  )
    fail(4, 'DECISION_SCOPE_CHANGED');
  if (persist)
    await locked(ctx.dir, async () => {
      await save(ctx.dir, receipt.decision_id, {
        origin: link?.origin ?? null,
        link: link?.id ?? null,
        result: r,
      });
      await save(ctx.dir, 'last-choice', { id: receipt.decision_id });
    });
  return r;
}
export async function inspect(root, importer) {
  return inspectDependencies(await workingTree(root), importer);
}
export async function precheck(root, base, ctx) {
  const before = baseTree(root, base),
    r = diffDependencies(before.tree, await workingTree(root));
  let result = r.status === 'complete' && !r.changes.length ? 'verified_noop' : 'review';
  if (ctx && r.status === 'complete' && r.changes.length === 1) {
    const pointer = await load(ctx.dir, 'last-choice'),
      saved = pointer && (await load(ctx.dir, pointer.id)),
      receipt = saved && decisionReceipt.parse(saved.result.receipt);
    const c = receipt?.candidates.find((c) => c.artifact_id === receipt.selected_id),
      change = r.changes[0];
    if (
      c &&
      receipt.scope.base_oid === before.base &&
      Date.parse(receipt.expires_at) > Date.now() &&
      receipt.scope.importer === change.importer &&
      change.after &&
      change.name === c.artifact.name
    ) {
      const link = await load(ctx.dir, 'link');
      const current = saved.link
        ? link?.id === saved.link &&
          (
            await ctx.request(link.origin, 'decisions/' + receipt.decision_id + '/status', {
              token: ctx.keyring('get', link.id),
            })
          ).current
        : (await localChoice(ctx.dir, receipt.scope)).receipt.selected_id === c.artifact_id;
      if (current)
        result = canonicalJson(change.after.artifact) === canonicalJson(c.artifact) ? 'eligible' : 'deny';
    }
  }
  return { scope: 'provisional', base_oid: before.base, ...r, result };
}
export async function linkDevice(ctx, name, origin) {
  if (!/^[a-z\d][a-z\d-]*\/[\w.-]+$/i.test(name ?? '')) fail(64, 'REPOSITORY_REQUIRED');
  if (await load(ctx.dir, 'link')) fail(3, 'UNLINK_CURRENT_DEVICE');
  if (
    !(await ctx.confirm('Send the repository name ' + name + ' to ' + origin + ' for browser confirmation?'))
  )
    fail(3, 'CONSENT_REQUIRED');
  const c = await ctx.request(origin, 'links', { method: 'POST', body: { repo: name } });
  if (
    !validId(c.id) ||
    !/^[A-F0-9]{12}$/.test(c.user_code) ||
    !/^[\w-]{43}$/.test(c.device_code) ||
    c.verification_path !== '/api/v2/links/' + c.id + '/confirm'
  )
    fail(4, 'INVALID_CHALLENGE');
  ctx.notice(
    'Open ' +
      origin +
      c.verification_path +
      ' and enter ' +
      c.user_code +
      '. Review the account, repository and access.',
  );
  const until = Date.now() + Math.min(600, Number(c.expires_in)) * 1000;
  while (Date.now() < until) {
    await ctx.wait(3000);
    const link = await ctx.request(origin, 'links/' + c.id, {
      method: 'POST',
      body: { device_code: c.device_code },
    });
    if (link.state === 'pending') continue;
    if (
      link.state !== 'linked' ||
      !/^\d+$/.test(link.tenant) ||
      !/^\d+$/.test(link.repository) ||
      typeof link.token !== 'string' ||
      !link.token.startsWith(link.tenant + '.' + c.id + '.')
    )
      fail(4, 'INVALID_GRANT');
    try {
      ctx.keyring('set', c.id, link.token);
      await save(ctx.dir, 'link', {
        id: c.id,
        origin,
        tenant: link.tenant,
        repository: link.repository,
        access: link.access,
      });
    } catch (e) {
      await ctx.request(origin, 'links/' + c.id, { method: 'DELETE', token: link.token }).catch(() => {});
      throw e;
    }
    return { linked: true, repository: link.repository, access: link.access };
  }
  fail(4, 'CHALLENGE_EXPIRED');
}
export async function attach(ctx, ref, pr, head) {
  if (!validId(ref) || !Number.isSafeInteger(pr) || pr < 1 || !oid(head)) fail(64, 'INVALID_BINDING');
  const link = await load(ctx.dir, 'link'),
    saved = await load(ctx.dir, ref);
  if (!link || saved?.link !== link.id) fail(3, 'LINKED_DECISION_REQUIRED');
  const r = decisionReceipt.parse(saved.result.receipt),
    c = r.candidates.find((c) => c.artifact_id === r.selected_id);
  if (!c || Date.parse(r.expires_at) <= Date.now()) fail(3, 'STALE_DECISION');
  if (
    !(await ctx.confirm(
      'Attach ' +
        ref +
        ' for ' +
        r.scope.task +
        ' and ' +
        c.artifact.name +
        ' to PR ' +
        pr +
        ' at ' +
        head +
        '?',
    ))
  )
    fail(3, 'CONSENT_REQUIRED');
  return ctx.request(link.origin, 'decisions/' + ref + '/bindings', {
    method: 'POST',
    token: ctx.keyring('get', link.id),
    key: sha(canonicalJson([ref, pr, head])),
    body: { repository_id: link.repository, pull_request: pr, head_oid: head, importer: r.scope.importer },
  });
}
export async function unlink(ctx) {
  const link = await load(ctx.dir, 'link');
  if (!link) return { linked: false };
  await ctx.request(link.origin, 'links/' + link.id, {
    method: 'DELETE',
    token: ctx.keyring('get', link.id),
  });
  ctx.keyring('delete', link.id);
  for (const f of await fs.readdir(ctx.dir)) {
    if (/^R-[a-f0-9-]{36}\.json$/.test(f)) {
      const run = await load(ctx.dir, f.slice(0, -5));
      if (run.shared?.link === link.id && run.shared.state !== 'revoked') {
        ctx.keyring('delete', run.shared.id);
        run.shared = run.shared.remote
          ? { state: 'disconnected', remote: run.shared.remote, tenant: run.shared.tenant }
          : null;
        await save(ctx.dir, run.id, run);
      }
    }
    if (/^(?:D-[\w-]+|last-choice|link)\.json$/.test(f)) await fs.unlink(path.join(ctx.dir, f));
  }
  return { linked: false };
}
export { baseOid };
