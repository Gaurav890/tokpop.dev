import { z } from 'zod';
import { readBilling, startCheckout, cancelBilling } from '@/db/billing';
import { releaseProtection } from '@/db/billing-protection';
import { currentGitHubUser } from '@/lib/auth';
import { purchase } from '@/lib/billing';
import { staged, reject, reply, failure, sameOrigin, jsonBody } from '@/lib/staged-api';
const id = z.string().regex(/^[1-9]\d{0,15}$/);
const command = z.discriminatedUnion('op', [
  purchase.extend({ op: z.literal('checkout') }),
  z.strictObject({ op: z.literal('cancel'), retained: z.array(id).max(10) }),
  z.strictObject({ op: z.literal('release'), repository: id }),
]);
async function route(request: Request, ctx: { params: Promise<{ tenant: string }> }) {
  try {
    staged('BILLING_TEST');
    const { tenant } = await ctx.params;
    if (request.method === 'POST') sameOrigin(request);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    if (request.method === 'GET') return reply(await readBilling(user, tenant));
    const parsed = command.safeParse(await jsonBody(request, 4096));
    if (!parsed.success) reject(422, 'INVALID_BILLING_COMMAND');
    const cmd = parsed.data;
    if (cmd.op === 'cancel') return reply(await cancelBilling(user, tenant, cmd.retained));
    if (cmd.op === 'release') return reply(await releaseProtection(user, tenant, cmd.repository));
    return reply(await startCheckout(user, tenant, { plan: cmd.plan, interval: cmd.interval }));
  } catch (err) {
    return failure(err);
  }
}
export const GET = route,
  POST = route;
