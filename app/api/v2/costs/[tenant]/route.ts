import { changeCostAccess, costPermission } from '@/db/receipt-access';
import { costOverview, readCohort, registerCohort, registerWindow } from '@/db/cost-views';
import { currentGitHubUser } from '@/lib/auth';
import { failure, jsonBody, reject, reply, sameOrigin, staged } from '@/lib/staged-api';
async function route(req: Request, ctx: { params: Promise<{ tenant: string }> }) {
  try {
    staged('RUN_RECEIPTS');
    if (req.method === 'POST') sameOrigin(req);
    const u = await currentGitHubUser();
    if (!u) reject(401, 'UNAUTHENTICATED');
    const { tenant } = await ctx.params;
    if (req.method === 'GET') {
      const url = new URL(req.url),
        id = url.searchParams.get('cohort');
      if (
        [...url.searchParams.keys()].some((k) => k !== 'cohort') ||
        url.searchParams.getAll('cohort').length > 1
      )
        reject(422, 'FIXED_QUERY_REQUIRED');
      return reply(id !== null ? await readCohort(u, tenant, id) : await costOverview(u, tenant));
    }
    const body = await jsonBody(req, 8192),
      grant = costPermission.safeParse(body);
    if (grant.success) return reply(await changeCostAccess(u, tenant, grant.data));
    const window = registerWindow.safeParse(body);
    if (!window.success) reject(422, 'INVALID_COST_COMMAND');
    return reply(await registerCohort(u, tenant, window.data));
  } catch (e) {
    return failure(e);
  }
}
export const GET = route,
  POST = route;
