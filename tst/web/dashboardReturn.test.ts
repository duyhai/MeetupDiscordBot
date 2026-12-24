/** Where a staff sign-in goes back to: only pages of the staff dashboard. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { dashboardReturnPath } from '../../src/web/dashboardReturn.js';
import { sealOAuthCookie } from '../../src/web/oauthCookie.js';
import {
  SECRET,
  closeServers,
  locationOf,
  makeApp,
  setCookie,
  signIn,
} from './dashboardHarness.js';

afterEach(closeServers);

const BAN = '/dashboard/bans?ban=12';
const LOGIN_BAN = `/dashboard/login?next=${encodeURIComponent(BAN)}`;
const START_BAN = `/dashboard/auth/start?next=${encodeURIComponent(BAN)}`;

describe('dashboardReturnPath', () => {
  it.each([
    BAN,
    '/dashboard/bans',
    '/dashboard/bans?show=lifted&page=2',
    '/dashboard/members/new',
    '/dashboard/no-shows/2026-09',
    '/dashboard/organizer-login',
  ])('keeps a page of the dashboard: %s', (page) => {
    expect(dashboardReturnPath(page)).toBe(page);
  });

  it('keeps only the fields that name a list, page or ban, with plain values', () => {
    expect(
      dashboardReturnPath(
        '/dashboard/bans?ban=12&result=lifted&next=https%3A%2F%2Fevil.example',
      ),
    ).toBe(BAN);
    expect(dashboardReturnPath('/dashboard/bans?ban=%0d%0aX&page=2')).toBe(
      '/dashboard/bans?page=2',
    );
    expect(dashboardReturnPath('/dashboard/bans?ban=1&ban=2')).toBe(
      '/dashboard/bans',
    );
  });

  it.each([
    undefined,
    ['/dashboard/bans'],
    '',
    '/',
    '/dashboard',
    '/dashboardx',
    '/host/requests',
    'https://evil.example/dashboard/bans',
    '//evil.example/dashboard/bans',
    '/dashboard//evil.example',
    '/dashboard/../host',
    '/dashboard/%2e%2e/host',
    '/dashboard/bans#ban-12',
    '/dashboard\\evil',
    '/dashboard/bans\r\nX: y',
    '/dashboard/bans\n',
    '/dashboard@evil.example',
    '/dashboard/login',
    '/dashboard/Login',
    '/dashboard/logout',
    '/dashboard/auth/start',
    '/dashboard/auth/callback?code=x',
    '/dashboard/request-link/12',
    '/dashboard/organizer-login/complete?code=x',
    '/dashboard/bans/12/photo',
    '/dashboard/identity/changes/5/thumb/old',
    `/dashboard/${'a'.repeat(300)}`,
  ])('refuses %j', (value) => {
    expect(dashboardReturnPath(value)).toBeUndefined();
  });
});

describe('sign-in from a link', () => {
  /** Follows sign-in from `start`; the callback's answer. */
  async function through(
    req: Awaited<ReturnType<typeof makeApp>>['req'],
    start: string,
    query = '&code=c',
  ) {
    const res = await req.get(start);
    const state = locationOf(res).searchParams.get('state');
    return req
      .get(`/dashboard/auth/callback?state=${state}${query}`)
      .set('Cookie', setCookie(res, 'dash_oauth') ?? '');
  }

  it('lands on the page the link pointed at', async () => {
    const { req } = await makeApp();
    const refused = await req.get(BAN);
    expect(refused.status).toBe(302);
    expect(refused.headers.location).toBe(LOGIN_BAN);
    const login = await req.get(LOGIN_BAN);
    expect(login.text).toContain(`href="${START_BAN}"`);
    const back = await through(req, START_BAN);
    expect(back.status).toBe(302);
    expect(back.headers.location).toBe(BAN);
  });

  it('never tells Discord which page it was', async () => {
    const { req } = await makeApp();
    const start = await req.get(START_BAN);
    expect(start.headers.location).not.toMatch(/ban/);
  });

  it('someone already signed in goes straight on from the sign-in page', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const on = await req.get(LOGIN_BAN).set('Cookie', cookie);
    expect(on.headers.location).toBe(BAN);
    const hostile = await req
      .get('/dashboard/login?next=https%3A%2F%2Fevil.example')
      .set('Cookie', cookie);
    expect(hostile.headers.location).toBe('/dashboard');
  });

  it('a cancelled sign-in, and one with the wrong account, keep the page for the next try', async () => {
    const { req } = await makeApp();
    const cancelled = await through(req, START_BAN, '&error=access_denied');
    expect(cancelled.status).toBe(400);
    expect(cancelled.text).toContain(`href="${START_BAN}"`);
    const stranger = await makeApp({
      checkAccess: vi.fn().mockResolvedValue(false),
    });
    const refused = await through(stranger.req, START_BAN);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain(`href="${START_BAN}"`);
  });

  it.each([
    'https://evil.example/',
    '//evil.example',
    '/\\evil.example',
    '/dashboard/../../evil.example',
    '/host',
  ])('goes to the dashboard home for %j', async (next) => {
    const { req } = await makeApp();
    const back = await through(
      req,
      `/dashboard/auth/start?next=${encodeURIComponent(next)}`,
    );
    expect(back.headers.location).toBe('/dashboard');
  });

  it('checks the page again when it is used, and ignores the callback’s own query', async () => {
    const { req } = await makeApp({ now: () => 1_000 });
    const sealed = sealOAuthCookie(
      {
        state: 's',
        verifier: 'v',
        expiresAt: 5_000,
        next: 'https://evil.example/',
      },
      SECRET,
    );
    const forged = await req
      .get('/dashboard/auth/callback?state=s&code=c')
      .set('Cookie', `dash_oauth=${sealed}`);
    expect(forged.status).toBe(302);
    expect(forged.headers.location).toBe('/dashboard');
    const query = await through(
      req,
      '/dashboard/auth/start',
      `&code=c&next=${encodeURIComponent(BAN)}`,
    );
    expect(query.headers.location).toBe('/dashboard');
  });
});
