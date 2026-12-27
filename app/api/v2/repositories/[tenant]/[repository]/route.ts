import { currentGitHubUser } from '@/lib/auth';
import { getSetup, scanSetup, classifySetup } from '@/db/repository-setup';
import { failure, reply, staged, jsonBody, sameOrigin, reject } from '@/lib/staged-api';
type Route = { params: Promise<{ tenant: string; repository: string }> };
async function route(req: Request, ctx: Route) {
  try {
    staged('GITHUB_APP');
    staged('PREVIEW');
    if (req.method === 'POST') sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const { tenant, repository } = await ctx.params;
    if (req.method === 'GET') return reply(await getSetup(user, tenant, repository));
    const data = await jsonBody(req);
    if (!data || typeof data !== 'object' || !('op' in data)) reject(422, 'INVALID_SHAPE');
    if (data.op === 'scan' && Object.keys(data).length === 1)
      return reply(await scanSetup(user, tenant, repository));
    if (data.op === 'classify' && 'classification' in data && Object.keys(data).length === 2)
      return reply(await classifySetup(user, tenant, repository, data.classification));
    reject(422, 'INVALID_SHAPE');
  } catch (e) {
    return failure(e);
  }
}
export const GET = route,
  POST = route;
