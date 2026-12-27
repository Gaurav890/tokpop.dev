import { updatePrivacySettings } from '../../../../db/privacy-settings';
import { runtimeEnv as env } from '@/lib/runtime-env';
import { NextRequest, NextResponse } from 'next/server';
import { ensureDb } from '../../../../db/ensure';
import { currentGitHubUser } from '../../../../lib/auth';

export async function GET() {
  const user = await currentGitHubUser();
  if (!user) return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  await ensureDb();
  const settings = await env.DB.prepare(`SELECT u.settings_revision,u.public_enabled,u.leaderboard_enabled,u.conversation_enabled,u.storage_mode,coalesce(c.enabled,0) AS comparison_enabled FROM users u LEFT JOIN comparison_optins c ON c.user_id=u.id WHERE u.id=?`).bind(user.userId).first();
  return NextResponse.json({ settings }, { headers: { 'cache-control': 'private, no-store' } });
}

export async function PATCH(request: NextRequest) {
  const user = await currentGitHubUser();
  if (!user) return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  const { status, ...body } = await updatePrivacySettings(user, await request.json().catch(() => null));
  return NextResponse.json(body, { status });
}
