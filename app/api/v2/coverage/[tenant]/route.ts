import { currentGitHubUser } from '@/lib/auth';
import { organizationCoverage, recordReviewTime } from '@/db/coverage';
import { failure, reply, reject, staged, sameOrigin, jsonBody } from '@/lib/staged-api';
type Route = { params: Promise<{ tenant: string }> };
async function route(req: Request, ctx: Route) {
  try {
    staged('GITHUB_APP');
    staged('COVERAGE');
    if (req.method === 'POST') sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const { tenant } = await ctx.params;
    return reply(
      req.method === 'GET'
        ? await organizationCoverage(user, tenant, Object.fromEntries(new URL(req.url).searchParams))
        : await recordReviewTime(user, tenant, await jsonBody(req, 2048)),
    );
  } catch (err) {
    return failure(err);
  }
}
export const GET = route,
  POST = route;
