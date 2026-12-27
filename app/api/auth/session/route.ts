import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { resolveAccountSession, verifySession, sessionCookieName } from '../../../../lib/auth';

export async function GET() {
  const user = await resolveAccountSession(await verifySession((await cookies()).get(sessionCookieName)?.value));
  return NextResponse.json({ authenticated: Boolean(user), user }, { headers: { 'cache-control': 'private, no-store' } });
}
