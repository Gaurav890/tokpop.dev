import { installationFixture } from '@/lib/staging-fixture.mjs';
import { currentGitHubUser } from '@/lib/auth';
import { failure, jsonBody, reject, reply, sameOrigin, staged } from '@/lib/staged-api';
import { changePolicy } from '@/db/policy';
export async function POST(
  req: Request,
  { params }: { params: Promise<{ tenant: string; action: string }> },
) {
  try {
    staged('POLICY');
    sameOrigin(req);
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const { tenant, action } = await params,
      data = await jsonBody(req);
    if (!data || typeof data !== 'object' || Array.isArray(data) || 'op' in data)
      reject(422, 'INVALID_SHAPE');
    const fixture = installationFixture();
    if (
      fixture &&
      (tenant !== fixture.organization || !('repository' in data) || data.repository !== fixture.repository)
    )
      reject(404, 'UNAVAILABLE');
    const result = await changePolicy(user, tenant, { ...data, op: action }, req.headers.get('if-match'));
    return reply(result, action === 'draft' ? 201 : 200);
  } catch (e) {
    return failure(e);
  }
}
