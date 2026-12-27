import { currentGitHubUser } from '@/lib/auth';
import { createRun } from '@/db/run-intake';
import { failure, jsonBody, reply, reject, sameOrigin, staged } from '@/lib/staged-api';
export async function POST(req: Request) {
  try {
    staged('RUN_SHARE');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    return reply(
      await createRun(
        user,
        req.headers.get('x-tokpop-device') ?? '',
        req.headers.get('idempotency-key'),
        await jsonBody(req, 4096),
      ),
      201,
    );
  } catch (e) {
    return failure(e);
  }
}
