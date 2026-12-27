import { currentGitHubUser } from '@/lib/auth';
import { providerId } from '@/lib/staging-github';
import { failure, reply, reject, staged, sameOrigin, jsonBody } from '@/lib/staged-api';
import { workspaceRates } from '@/db/meter-rates';
type Route = { params: Promise<{ tenant: string }> };
async function route(req: Request, ctx: Route) {
  try {
    staged('METER_RATES');
    if (req.method === 'POST') sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const tenant = providerId((await ctx.params).tenant);
    return reply(await workspaceRates(user, tenant, req.method === 'POST' ? await jsonBody(req) : undefined));
  } catch (e) {
    return failure(e);
  }
}
export const GET = route,
  POST = route;
