import { currentGitHubUser } from '@/lib/auth';
import { failure, reject, reply, staged } from '@/lib/staged-api';
import { abandonInstall, finishInstall } from '@/db/github-installations';
const redirect = (path: string) =>
  new Response(null, {
    status: 303,
    headers: { Location: path, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
export async function GET(req: Request) {
  const browser = req.headers.get('accept')?.includes('text/html');
  try {
    staged('GITHUB_APP');
    const user = await currentGitHubUser();
    if (!user) reject(401, 'UNAUTHENTICATED');
    const q = new URL(req.url).searchParams,
      state = q.get('state') ?? '';
    if (q.has('error') || q.get('setup_action') === 'request') {
      await abandonInstall(user, state);
      if (browser)
        return redirect(
          '/integrations/github?status=' + (q.get('setup_action') === 'request' ? 'admin' : 'retry'),
        );
      reject(403, 'INSTALLATION_UNVERIFIED');
    }
    const installed = await finishInstall(user, state, q.get('installation_id') ?? '', q.get('code') ?? '');
    return browser
      ? redirect('/org/' + state.split('.')[0] + '/repositories/' + installed.repository)
      : reply(installed);
  } catch (e) {
    return browser && process.env.TOKPOP_GITHUB_APP === '1'
      ? redirect('/integrations/github?status=retry')
      : failure(e);
  }
}
