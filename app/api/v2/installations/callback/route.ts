import { currentGitHubUser } from '@/lib/auth';
import { failure, reject, reply, staged } from '@/lib/staged-api';
import { finishInstall } from '@/db/github-installations';
export async function GET(req: Request) {
  try {
    staged('GITHUB_APP');
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const q = new URL(req.url).searchParams;
    return reply(
      await finishInstall(user, q.get('state') ?? '', q.get('installation_id') ?? '', q.get('code') ?? ''),
    );
  } catch (e) {
    return failure(e);
  }
}
