import { z } from 'zod';
import { currentGitHubUser } from '@/lib/auth';
import { failure, jsonBody, reply, reject, sameOrigin, staged } from '@/lib/staged-api';
import { linkSecret, numericId, parseToken } from '@/db/decision-links';
import { startTransfer, transferStatus, consentScreen, sendTransfer } from '@/db/run-transfers';
type Route = { params: Promise<{ transfer?: string[] }> };
async function route(req: Request, ctx: Route) {
  try {
    staged('RUN_SHARE');
    const p = (await ctx.params).transfer ?? [],
      method = req.method;
    if (new URL(req.url).search) reject(400, 'INVALID_INPUT');
    if (p.length === 3 && p[2] === 'confirm') {
      const tenant = numericId.parse(p[0]),
        id = z.uuid().parse(p[1]);
      if (!['GET', 'POST'].includes(method)) reject(404, 'INACCESSIBLE');
      if (method === 'POST') sameOrigin(req);
      const user = await currentGitHubUser();
      if (!user) reject(401, 'REAUTHENTICATE');
      const s = await consentScreen(tenant, id, user, method === 'POST');
      if (method === 'POST') return reply({ approved: s.approved });
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>Review run sharing</title><main><h1>Share this local run</h1><p>Workspace ${tenant}, repository ${s.repository}. This records a local contribution at upload time.</p><ul>${s.plan.spans.map((x) => `<li>${x.source}, ${x.model}, ${x.basis}, attempt ${x.attempt}, segment ${x.segment}, ${x.count} normalized events for ${x.decision}. Gaps: ${x.gaps.join(', ') || 'none'}.</li>`).join('')}</ul><p>The terminal preview contains the exact counters. This approval applies only to that preview.</p><form method="post"><button>Approve this contribution</button></form></main></html>`,
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
          },
        },
      );
    }
    const token = parseToken(req.headers.get('authorization')),
      secret = linkSecret.parse(req.headers.get('x-tokpop-transfer'));
    if (p.length !== 1 && !(p.length === 2 && p[1] === 'events')) reject(404, 'INACCESSIBLE');
    const id = z.uuid().parse(p[0]);
    if (p.length === 2 && method === 'POST')
      return reply(await sendTransfer(token, id, secret, () => jsonBody(req, 2 * 1024 * 1024)), 202);
    if (p.length === 1 && method === 'POST')
      return reply(await startTransfer(token, id, secret, await jsonBody(req, 32768)), 201);
    if (p.length === 1 && ['GET', 'DELETE'].includes(method))
      return reply(await transferStatus(token, id, secret, method === 'DELETE'));
    return reject(404, 'INACCESSIBLE');
  } catch (e) {
    if (e instanceof z.ZodError) return reply({ error: 'INVALID_SHAPE' }, 422);
    return failure(e);
  }
}
export const GET = route,
  POST = route,
  DELETE = route;
