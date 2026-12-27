import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { getDatabase } from '@/db/client';
import {
  budget,
  beginLink,
  confirmLink,
  confirmBody,
  exchangeLink,
  linkSecret,
  numericId,
  parseToken,
  repoName,
  revokeLink,
} from '@/db/decision-links';
import {
  browserDecision,
  bindingBody,
  chooseBody,
  decisionStatus,
  previewDecision,
  readDecision,
  writeDecision,
} from '@/db/decisions';
import {
  catalog,
  profiles,
  publicRelease,
  publicCell,
  publicComparison,
  publicQuery,
} from '@/lib/decision-catalog';
import { currentGitHubUser } from '@/lib/auth';
import { boundedText, reject, sameOrigin, ServiceError, staged } from '@/lib/staged-api';
import { digest, id } from '@/packages/decision-contracts/src/shared';
type Route = { params: Promise<{ decision: string[] }> };
function json(value: unknown, status = 200, immutable = false) {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'private, no-store',
      ...(status === 429 ? { 'Retry-After': '60' } : {}),
    },
  });
}
async function body(req: Request) {
  const raw = await boundedText(req, 32768);
  try {
    return JSON.parse(raw);
  } catch {
    return reject(400, 'MALFORMED_JSON');
  }
}
const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
  const r = schema.safeParse(v);
  if (!r.success)
    reject(r.error.issues.some((e) => e.code === 'unrecognized_keys') ? 400 : 422, 'INVALID_INPUT');
  return r.data;
};
async function network(req: Request) {
  const ip = process.env.TOKPOP_TRUST_RAILWAY_EDGE === '1' ? req.headers.get('x-real-ip') : null;
  await getDatabase().transaction((tx) => budget(tx, 'network:' + (ip && isIP(ip) ? ip : 'shared'), 60));
}
async function route(req: Request, ctx: Route) {
  try {
    staged('DECISIONS');
    if (new URL(req.url).search) reject(400, 'QUERY_UNSUPPORTED');
    const p = (await ctx.params).decision,
      [group, ref, action] = p,
      method = req.method;
    if (group === 'public') {
      if (method === 'GET' && p.join('/') === 'public/tasks')
        return json({
          schema: 'tasks.v1',
          tasks: [{ task: 'csv.parse@1', profiles, require: ['keep_ids'] }],
        });
      if (method === 'GET' && p.join('/') === 'public/release') {
        await network(req);
        return json(await getDatabase().transaction(async (tx) => publicRelease(await catalog(tx))));
      }
      if (method === 'POST' && p.join('/') === 'public/resolve') {
        const q = parse(publicQuery, await body(req));
        await network(req);
        return json(
          await getDatabase().transaction(async (tx) => publicComparison(await catalog(tx), q, new Date())),
        );
      }
      if (
        method === 'GET' &&
        ref === 'evidence' &&
        (p.length === 4 || (p.length === 5 && p[4] === 'status'))
      ) {
        const release = parse(digest, p[2]),
          cell = parse(digest, p[3]);
        return json(
          await getDatabase().transaction((tx) => publicCell(tx, release, cell, p.length === 5)),
          200,
          p.length === 4,
        );
      }
    }
    if (group === 'links') {
      if (p.length === 1 && method === 'POST') {
        const b = parse(z.strictObject({ repo: repoName }), await body(req));
        await network(req);
        return json(await beginLink(b.repo), 201);
      }
      parse(z.uuid(), ref);
      if (p.length === 3 && action === 'confirm' && method === 'GET') {
        const row = await getDatabase()
          .driver()
          .query(
            'SELECT repo_name FROM decision_challenges WHERE id=$1 AND expires_at>now() AND confirmed_tenant IS NULL',
            [ref],
          );
        if (!row.rowCount) reject(404, 'INVALID_CHALLENGE');
        const name = parse(repoName, row.rows[0].repo_name);
        return new Response(
          `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Link Tokpop</title><main><h1>Link a device to ${name}</h1><p>Sign in with the account that manages this repository. Check the repository name and enter the code displayed in your terminal.</p><a href="/api/auth/github/start">Sign in with GitHub</a><form method="post"><p><label>Device code <input name="code" required maxlength="12"></label></p><p><label>GitHub organization ID <input name="tenant" required inputmode="numeric"></label></p><p><label>GitHub repository ID <input name="repository" required inputmode="numeric"></label></p><label>Access <select name="access"><option value="read">Read decisions</option><option value="create">Read and create decisions</option><option value="bind">Read and attach decisions</option><option value="write">Read, create and attach decisions</option></select></label><p><button>Confirm this device</button></p></form></main></html>`,
          {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Security-Policy':
                "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
              'Referrer-Policy': 'no-referrer',
            },
          },
        );
      }
      if (p.length === 3 && action === 'confirm' && method === 'POST') {
        sameOrigin(req);
        const user = await currentGitHubUser();
        if (!user) reject(401, 'UNAUTHENTICATED');
        const raw = req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
          ? Object.fromEntries(new URLSearchParams(await boundedText(req, 4096)))
          : await body(req);
        return json(await confirmLink(ref, user, parse(confirmBody, raw)));
      }
      if (p.length === 2 && method === 'POST') {
        const b = parse(z.strictObject({ device_code: linkSecret }), await body(req));
        await network(req);
        const result = await exchangeLink(ref, b.device_code);
        return json(result, result.state === 'pending' ? 202 : 200);
      }
      if (p.length === 2 && method === 'DELETE') {
        if (req.headers.has('authorization')) {
          const t = parseToken(req.headers.get('authorization'));
          return json(await revokeLink(t.tenant, ref, t));
        }
        sameOrigin(req);
        const user = await currentGitHubUser();
        if (!user) reject(401, 'UNAUTHENTICATED');
        const b = parse(z.strictObject({ tenant: numericId }), await body(req));
        return json(await revokeLink(b.tenant, ref, user));
      }
    }
    if (group === 'decisions' && p.length === 3 && action === 'attach' && ['GET', 'POST'].includes(method)) {
      parse(id, ref);
      if (method === 'POST') sameOrigin(req);
      const user = await currentGitHubUser();
      if (!user) reject(401, 'UNAUTHENTICATED');
      const owner = await browserDecision(user, ref);
      if (method === 'POST') {
        const input = parse(
          z.strictObject({ pr: z.string().regex(/^[1-9][0-9]{0,9}$/), head: z.string(), key: z.uuid() }),
          Object.fromEntries(new URLSearchParams(await boundedText(req, 4096))),
        );
        const bind = parse(bindingBody, {
          repository_id: owner.binding.repository,
          pull_request: Number(input.pr),
          head_oid: input.head,
          importer: owner.importer,
        });
        return json(await writeDecision(owner.binding, input.key, { ref, bind }), 202);
      }
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>Attach a decision</title><main><h1>Attach ${ref}</h1><p>${owner.task} · ${owner.name} · repository ${owner.binding.repository}</p><form method="post"><input type="hidden" name="key" value="${randomUUID()}"><p><label>Pull request number <input name="pr" required inputmode="numeric"></label></p><p><label>Current head commit <input name="head" required></label></p><button>Verify and attach</button></form></main></html>`,
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'private, no-store',
            'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
          },
        },
      );
    }
    if (group === 'decisions') {
      const token = parseToken(req.headers.get('authorization'));
      if (p.length === 1 && method === 'POST')
        return json(
          await writeDecision(token, req.headers.get('idempotency-key'), {
            choose: parse(chooseBody, await body(req)),
          }),
          201,
        );
      if (p.length === 2 && ref === 'preview' && method === 'POST')
        return json(await previewDecision(token, parse(chooseBody, await body(req))));
      parse(id, ref);
      if (p.length === 2 && method === 'GET') return json(await readDecision(token, ref));
      if (p.length === 3 && action === 'status' && method === 'GET')
        return json(await decisionStatus(token, ref));
      if (p.length === 3 && action === 'bindings' && method === 'POST')
        return json(
          await writeDecision(token, req.headers.get('idempotency-key'), {
            ref,
            bind: parse(bindingBody, await body(req)),
          }),
          202,
        );
    }
    return reject(404, 'INACCESSIBLE');
  } catch (e) {
    const err = e instanceof ServiceError ? e : new ServiceError(503, 'TEMPORARILY_UNAVAILABLE');
    return json(
      {
        schema: 'error.v1',
        request_id: randomUUID(),
        code: err.code,
        message: err.code.toLowerCase().replaceAll('_', ' '),
        retryable: [429, 503].includes(err.status),
      },
      err.status,
    );
  }
}
export const GET = route,
  POST = route,
  DELETE = route;
