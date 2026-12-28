import { z } from 'zod';
import { importCharges } from '@/db/charges';
import { currentGitHubUser } from '@/lib/auth';
import { failure, jsonBody, reject, reply, sameOrigin, staged } from '@/lib/staged-api';
const command = z.strictObject({ op: z.enum(['statement', 'binding', 'report']), input: z.unknown() });
export async function POST(req: Request, ctx: { params: Promise<{ tenant: string }> }) {
  try {
    staged('PRICE_IMPORT');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const c = command.safeParse(await jsonBody(req, 1024 * 1024));
    if (!c.success) reject(422, 'INVALID_IMPORT');
    return reply(await importCharges(user, (await ctx.params).tenant, c.data.op, c.data.input));
  } catch (e) {
    return failure(e);
  }
}
