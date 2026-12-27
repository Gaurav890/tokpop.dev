import { currentGitHubUser } from '@/lib/auth';
import { revokeRun } from '@/db/run-intake';
import { failure, reply, reject, sameOrigin, staged } from '@/lib/staged-api';
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    staged('RUN_SHARE');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    return reply(await revokeRun(user, req.headers.get('x-tokpop-tenant') ?? '', (await params).id));
  } catch (e) {
    return failure(e);
  }
}
