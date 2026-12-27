import { NextResponse } from 'next/server';
import { currentGitHubUser, sessionCookieName } from '../../../../lib/auth';
import { deletePersonalAccount } from '../../../../db/tenant-authority';

export async function DELETE() {
  const user = await currentGitHubUser();
  if (!user) return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
  const result = await deletePersonalAccount(user);
  if (result === 'reauthenticate')
    return NextResponse.json({ error: 'Sign in again to delete your account.' }, { status: 401 });
  if (result === 'transfer')
    return NextResponse.json(
      { error: 'Transfer organization ownership before deleting your account.' },
      { status: 409 },
    );
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(sessionCookieName);
  return response;
}
