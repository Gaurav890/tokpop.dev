import { currentGitHubUser } from '@/lib/auth';
import { sameOrigin, staged, reply, failure, jsonBody, reject } from '@/lib/staged-api';
import { privacyOperation } from '@/db/privacy-operations';
export async function POST(req: Request, ctx: { params: Promise<{ tenant: string }> }) {
  try {
    staged('PRIVACY_OPS');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    return reply(await privacyOperation(user, (await ctx.params).tenant, await jsonBody(req, 8192)));
  } catch (err) {
    return failure(err);
  }
}
