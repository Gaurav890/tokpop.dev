import { NextRequest, NextResponse } from 'next/server';
import { ensureDb } from '../../../db/ensure';
import { redeemPersonalCode } from '../../../lib/personal-consent';
import { verifyClient } from '../../../lib/oauth';

const oauthError = (error: string, description: string, status = 400) => NextResponse.json({ error, error_description: description }, { status, headers: { 'cache-control': 'no-store' } });

export async function POST(request: NextRequest) {
  const form = await request.formData();
  const grantType = String(form.get('grant_type') ?? '');
  const code = String(form.get('code') ?? '');
  const clientId = String(form.get('client_id') ?? '');
  const redirectUri = String(form.get('redirect_uri') ?? '');
  const verifier = String(form.get('code_verifier') ?? '');
  if (grantType !== 'authorization_code' || !code || !clientId || !redirectUri || !verifier) return oauthError('invalid_request', 'authorization_code, code, client_id, redirect_uri, and code_verifier are required.');
  if (!(await verifyClient(clientId, redirectUri))) return oauthError('invalid_client', 'Client or redirect URI could not be verified.', 401);
  await ensureDb();
  const token = await redeemPersonalCode(code, clientId, redirectUri, verifier);
  if (!token) return oauthError('invalid_grant', 'Authorization code is invalid, expired, or already used.');
  return NextResponse.json(token, { headers: { 'cache-control': 'no-store' } });
}
