import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { demoProfile } from './demo-profile';

const fixtures = vi.hoisted(() => ({ session: vi.fn(), privateProfile: vi.fn(), publicProfile: vi.fn(), backend: vi.fn() }));
vi.mock('next/navigation', async (original) => ({ ...await original<typeof import('next/navigation')>(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./auth', () => ({ currentGitHubUser: fixtures.session }));
vi.mock('./profile', () => ({ getPrivateProfile: fixtures.privateProfile, getPrivateProfileFromDatabase: fixtures.privateProfile, getPublicProfile: fixtures.publicProfile }));
vi.mock('./server-api', () => ({ backendOrigin: () => 'https://fixture.invalid', backendJson: fixtures.backend }));
vi.mock('@/lib/runtime-env', () => ({ runtimeEnv: {} }));
vi.mock('../db/ensure', () => ({ ensureDb: vi.fn() }));
import Dashboard from '../app/dashboard/page';
import Share from '../app/share/page';
import Privacy from '../app/settings/privacy/page';
import Compare from '../app/compare/page';
import { GET as privateProfile } from '../app/api/v1/me/profile/route';
import { GET as publicProfile } from '../app/api/v1/profile/[username]/route';

const user = { userId: 'fixture-owner', login: 'builder', name: 'Fixture Builder', avatarUrl: '' };
const profile = { ...demoProfile, username: user.login, name: user.name };
beforeAll(() => vi.stubGlobal('React', React));
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.resetAllMocks();
  fixtures.session.mockResolvedValue(user);
  fixtures.privateProfile.mockResolvedValue(profile);
  fixtures.publicProfile.mockResolvedValue(profile);
});

function navigation(html: string) {
  return { title: html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1], links: [...new Set([...html.matchAll(/href="(\/[^"#]*)"/g)].map((match) => match[1]))] };
}

it('preserves dashboard headings and destinations across sign-in and coverage states', async () => {
  fixtures.session.mockResolvedValueOnce(null);
  const guest = navigation(renderToStaticMarkup(await Dashboard()));
  fixtures.privateProfile.mockResolvedValueOnce(null);
  const empty = navigation(renderToStaticMarkup(await Dashboard()));
  const connected = navigation(renderToStaticMarkup(await Dashboard()));
  fixtures.privateProfile.mockResolvedValueOnce({ ...profile, publicEnabled: false, scoreEligible: false, coverage: [profile.coverage[1]] });
  const partialHtml = renderToStaticMarkup(await Dashboard());
  expect(partialHtml).toContain('Partial');
  expect({ guest, empty, connected, partial: navigation(partialHtml) }).toMatchSnapshot();
});

it.each(['managed', 'github'])('preserves the selected %s store and separate sharing consent', async (storageMode) => {
  fixtures.backend.mockResolvedValue({ settings: { storage_mode: storageMode, public_enabled: 0, comparison_enabled: 0 } });
  const privacy = renderToStaticMarkup(await Privacy());
  expect(privacy).toContain(`<button class="selected"><strong>${storageMode === 'github' ? 'GitHub-backed' : 'Managed cloud'}</strong>`);
  expect(privacy).toContain('/api/v1/export');
  const share = renderToStaticMarkup(await Share({ searchParams: Promise.resolve({}) }));
  expect(share).toContain('Your build. Your signature.');
  expect(share).toContain('This makes your profile and stats card public');
  expect(share).toContain('Download card image');
});

it('renders only opted-in builders in a comparison', async () => {
  fixtures.backend.mockImplementation(async (path) => ({ eligible: path.endsWith('/builder') }));
  const render = async (users: string) => renderToStaticMarkup(await Compare({ searchParams: Promise.resolve({ users }) }));
  expect(await render('private')).toContain('Invite another opted-in builder.');
  expect(await render('private,builder')).toContain('href="/u/builder"');
  expect(fixtures.publicProfile.mock.calls).toEqual([['builder']]);
});

it('preserves public and owner profile responses and cache visibility', async () => {
  const owner = await privateProfile();
  expect(await owner.json()).toEqual(profile);
  expect(owner.headers.get('cache-control')).toBe('private, no-store');
  fixtures.session.mockResolvedValueOnce(null);
  expect((await privateProfile()).status).toBe(401);
  const read = () => publicProfile(new Request('https://fixture.invalid'), { params: Promise.resolve({ username: 'builder' }) });
  const visible = await read();
  expect(visible.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=900');
  expect(await visible.json()).toEqual(profile);
  fixtures.publicProfile.mockResolvedValueOnce(null);
  expect((await read()).status).toBe(404);
});
