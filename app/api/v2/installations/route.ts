import { currentGitHubUser } from '@/lib/auth';
import { failure, jsonBody, reject, reply, sameOrigin, staged } from '@/lib/staged-api';
import { startInstall } from '@/db/github-installations';
export async function POST(req: Request) {
  try {
    staged('GITHUB_APP');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const b = await jsonBody(req, 2048);
    if (
      !b ||
      typeof b !== 'object' ||
      Object.keys(b).sort().join() !== 'repository,target,tenant' ||
      !('tenant' in b) ||
      typeof b.tenant !== 'string' ||
      !('repository' in b) ||
      typeof b.repository !== 'string' ||
      !('target' in b) ||
      typeof b.target !== 'string'
    )
      reject(422, 'INVALID_SHAPE');
    return reply({ url: await startInstall(user, b.tenant, b.repository, b.target) }, 201);
  } catch (e) {
    return failure(e);
  }
}
