/** Where a staff sign-in goes back to: only pages of the staff dashboard. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { dashboardReturnPath } from '../../src/web/dashboardReturn.js';
import { sealOAuthCookie } from '../../src/web/oauthCookie.js';
import {
  SECRET,
  USER,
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

/** The Sign in again button, going to exactly `href`. */
const signInAgain = (href: string) =>
  new RegExp(`href="${href.replaceAll('?', '\\?')}"\\s*>Sign in again</a`);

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
    '/dashboard/link/meetup/start?back=home',
    '/dashboard/link/meetup/complete?state=abc&code=x',
    '/dashboard/bans/12/photo',
    '/dashboard/identity/changes/5/thumb/old',
    '/dashboard/photo-checks/photo/AbCdEfGhIjKlMnOpQr-_12',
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

  it.each([
    ['the exchange', 'exchangeCode'],
    ['the look-up of who signed in', 'fetchIdentity'],
  ] as const)(
    'offers Sign in again for the same page when %s fails',
    async (_name, step) => {
      const oauth = {
        buildLoginUrl: (state: string) =>
          `https://discord.com/oauth2/authorize?state=${state}`,
        exchangeCode: vi.fn().mockResolvedValue('access'),
        fetchIdentity: vi.fn().mockResolvedValue(USER),
        [step]: vi.fn().mockRejectedValue(new Error('x')),
      };
      const { req } = await makeApp({ oauth });
      const failed = await through(req, START_BAN);
      expect(failed.status).toBe(502);
      expect(failed.text).toMatch(signInAgain(START_BAN));
      // No page to go back to: the same button, without one.
      const plain = await through(req, '/dashboard/auth/start');
      expect(plain.status).toBe(502);
      expect(plain.text).toMatch(signInAgain('/dashboard/auth/start'));
      // An address that is not ours, even in a cookie we signed, is dropped.
      const sealed = sealOAuthCookie(
        {
          state: 's',
          verifier: 'v',
          expiresAt: Date.now() + 60_000,
          next: 'https://evil.example/',
        },
        SECRET,
      );
      const forged = await req
        .get(
          `/dashboard/auth/callback?state=s&code=c&next=${encodeURIComponent(BAN)}`,
        )
        .set('Cookie', `dash_oauth=${sealed}`);
      expect(forged.status).toBe(502);
      expect(forged.text).toMatch(signInAgain('/dashboard/auth/start'));
      expect(forged.text).not.toContain('evil.example');
    },
  );

  it('offers no Sign in again when the sign-in cookie does not open', async () => {
    const { req } = await makeApp();
    const lost = await req.get(
      `/dashboard/auth/callback?state=s&code=c&next=${encodeURIComponent(BAN)}`,
    );
    expect(lost.status).toBe(400);
    expect(lost.text).not.toContain('/dashboard/auth/start');
  });

  describe('a role lost since sign-in', () => {
    /** Signed in, then found without a staff role 11 minutes later. */
    async function lostRole() {
      const time = { ms: 1_000_000 };
      const checkAccess = vi.fn().mockResolvedValue(true);
      const { req } = await makeApp({ checkAccess, now: () => time.ms });
      const cookie = await signIn(req);
      checkAccess.mockResolvedValue(false);
      time.ms += 11 * 60 * 1000;
      return { req, cookie };
    }

    it('keeps the page for Try another Discord account', async () => {
      const { req, cookie } = await lostRole();
      const refused = await req
        .get(`${BAN}&other=dropped`)
        .set('Cookie', cookie);
      expect(refused.status).toBe(403);
      expect(refused.text).toContain('Try another Discord account');
      expect(refused.text).toContain(`href="${START_BAN}"`);
      expect(refused.text).not.toContain('dropped');
    });

    it.each(['/dashboard/bans/12/photo', '/dashboard//evil.example'])(
      'keeps nothing for %s',
      async (address) => {
        const { req, cookie } = await lostRole();
        const refused = await req.get(address).set('Cookie', cookie);
        expect(refused.status).toBe(403);
        expect(refused.text).toContain('href="/dashboard/auth/start"');
        expect(refused.text).not.toContain('next=');
      },
    );

    it('keeps nothing for a sent form, whose address is not a page', async () => {
      const { req, cookie } = await lostRole();
      const refused = await req
        .post('/dashboard/bans/12/lift')
        .set('Cookie', cookie);
      expect(refused.status).toBe(403);
      expect(refused.text).toContain('href="/dashboard/auth/start"');
      expect(refused.text).not.toContain('next=');
    });
  });
});
