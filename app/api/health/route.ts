import { NextResponse } from 'next/server';
import { ensureDb } from '@/db/ensure';

export const dynamic = 'force-dynamic';
export async function GET() {
  const headers = { 'cache-control': 'no-store' };
  try {
    await ensureDb();
    return NextResponse.json({ status: 'ok' }, { headers });
  } catch {
    return NextResponse.json({ status: 'unhealthy' }, { status: 503, headers });
  }
}
