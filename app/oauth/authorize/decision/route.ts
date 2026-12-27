import { NextRequest, NextResponse } from 'next/server';
import { ensureDb } from '../../../../db/ensure';
import { currentGitHubUser } from '../../../../lib/auth';
import { finishPersonalConsent } from '../../../../lib/personal-consent';
import { oauthClientTarget, redirectToOAuthClient } from '../../../../lib/oauth-response';

export async function POST(request: NextRequest) {
  const user = await currentGitHubUser();
  if (!user) return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  const form = await request.formData();
  await ensureDb();
  const target = await finishPersonalConsent(
    user,
    String(form.get('consent') ?? ''),
    form.get('decision') === 'approve',
  );
  if (!target) return NextResponse.json({ error: 'Consent request expired or unavailable.' }, { status: 400 });
  return form.get('response_mode') === 'json' ? oauthClientTarget(target) : redirectToOAuthClient(target);
}
