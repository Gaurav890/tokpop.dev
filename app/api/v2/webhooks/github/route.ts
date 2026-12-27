import { receiveGithub } from '@/db/github-inbox';
import { boundedText, failure, reply, staged } from '@/lib/staged-api';
export async function POST(req: Request) {
  try {
    staged('GITHUB_APP');
    return reply(
      await receiveGithub(
        await boundedText(req, 2 * 1024 * 1024),
        req.headers.get('x-hub-signature-256'),
        req.headers.get('x-github-event'),
        req.headers.get('x-github-delivery'),
      ),
      202,
    );
  } catch (e) {
    return failure(e);
  }
}
