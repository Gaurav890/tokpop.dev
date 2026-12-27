import { currentGitHubUser } from '@/lib/auth';
import { failure, reject, reply, staged } from '@/lib/staged-api';
import { readPolicy } from '@/db/policy';
export async function GET(req: Request, { params }: { params: Promise<{ tenant: string }> }) {
  try {
    staged('POLICY');
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const policy = await readPolicy(
      user,
      (await params).tenant,
      new URL(req.url).searchParams.get('repository'),
    );
    const response = reply(policy);
    response.headers.set('ETag', '"' + policy.digest + '"');
    return response;
  } catch (e) {
    return failure(e);
  }
}
