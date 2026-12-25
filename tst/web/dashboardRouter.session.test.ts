import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FAILED_WRITE_RECHECK_MS,
  PUBLIC_ROUTE_PATHS,
  createDashboardRouter,
  httpsRedirectTarget,
  protectedRouteList,
} from '../../src/web/dashboardRouter.js';
import { FixedWindowLimiter } from '../../src/web/rateLimit.js';
import { timedCacheFactory } from '../../src/web/timedCache.js';
import {
  ROLE_RECHECK_MS,
  SESSION_IDLE_SEC,
  SESSION_MAX_SEC,
  SessionStore,
  signSessionId,
} from '../../src/web/session.js';
import {
  ORIGIN,
  SECRET,
  USER,
  closeServers,
  makeApp,
  makeDeps,
  rawRequest,
  signIn,
  startSignIn,
} from './dashboardHarness.js';
import { ClockedCache, FakeCache } from './fakeCache.js';

const fake = vi.hoisted(() => ({ logged: [] as string[] }));

vi.mock('tslog', () => {
  const renderOne = (a: unknown) => {
    return typeof a === 'string' ? a : JSON.stringify(a);
  };
  const render = (args: unknown[]) => args.map(renderOne).join(' ');
  class Logger {
    debug = (...args: unknown[]) => fake.logged.push(render(args));

    info = (...args: unknown[]) => fake.logged.push(render(args));

    warn = (...args: unknown[]) => fake.logged.push(render(args));

    error = (...args: unknown[]) => fake.logged.push(render(args));
  }
  return { Logger };
});

afterEach(closeServers);

const hasSession = (cache: FakeCache) =>
  [...cache.values.keys()].some((k) => k.startsWith('dashboard-session-'));

describe('dashboard session gate', () => {
  it('redirects a signed-out GET to the login page', async () => {
    const { req } = await makeApp();
    const res = await req.get('/dashboard');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard/login');
  });

  it('refuses a signed-out POST with 403', async () => {
    const { req } = await makeApp();
    expect((await req.post('/dashboard/logout')).status).toBe(403);
  });

  it('rejects a forged or tampered session cookie', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const tampered = `${cookie.slice(0, -2)}xx`;
    expect((await req.get('/dashboard').set('Cookie', tampered)).status).toBe(
      302,
    );
    expect(
      (await req.get('/dashboard').set('Cookie', 'dash_sid=abc.def')).status,
    ).toBe(302);
  });

  it('serves pages without re-checking the role inside 10 minutes', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    now = 9 * 60 * 1000;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    expect(checkAccess).toHaveBeenCalledTimes(1);
  });

  it('re-checks the role after 10 minutes and destroys the session when it is gone', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req, cache, deps } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    now = 10 * 60 * 1000;
    checkAccess.mockResolvedValue(false);
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(hasSession(cache)).toBe(false);
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Dashboard session ended' }),
    );
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
  });

  /** Answers `value` after 300 ms, so concurrent requests overlap the check. */
  const slowly = (value: boolean) => () =>
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(value), 300);
    });

  it('10 concurrent requests at the re-check make one Discord fetch', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    const atSignIn = checkAccess.mock.calls.length;
    now = 10 * 60 * 1000;
    checkAccess.mockImplementation(slowly(true));
    const statuses = await Promise.all(
      Array.from({ length: 10 }, () =>
        req
          .get('/dashboard')
          .set('Cookie', cookie)
          .then((r) => r.status),
      ),
    );
    expect(statuses).toEqual(Array.from({ length: 10 }, () => 200));
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 1);
  });

  it('a role lost at a shared re-check ends every waiting request and is audited once', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req, deps } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    const otherBrowser = await signIn(req);
    const atSignIn = checkAccess.mock.calls.length;
    now = 10 * 60 * 1000;
    checkAccess.mockImplementation(slowly(false));
    const statuses = await Promise.all(
      Array.from({ length: 10 }, () =>
        req
          .get('/dashboard')
          .set('Cookie', cookie)
          .then((r) => r.status),
      ),
    );
    expect(statuses).toEqual(Array.from({ length: 10 }, () => 403));
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 1);
    // This browser's session is gone (revokeUser only marks the others).
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
    const ended = vi
      .mocked(deps.audit)
      .mock.calls.filter(([e]) => e.title === 'Dashboard session ended');
    expect(ended).toHaveLength(1);
    // The member's other browser was revoked by the shared check: it is
    // signed out without another Discord fetch.
    expect(
      (await req.get('/dashboard').set('Cookie', otherBrowser)).status,
    ).toBe(302);
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 1);
  });

  it('a finished re-check is not reused: the next stale request checks again', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    const atSignIn = checkAccess.mock.calls.length;
    now = 10 * 60 * 1000;
    await req.get('/dashboard').set('Cookie', cookie);
    now = 21 * 60 * 1000;
    checkAccess.mockResolvedValue(false);
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      403,
    );
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 2);
  });

  it('keeps the session but answers 503 when Discord is unreachable at re-check', async () => {
    let now = 0;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ checkAccess, now: () => now });
    const cookie = await signIn(req);
    now = 11 * 60 * 1000;
    checkAccess.mockRejectedValueOnce(new Error('down'));
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      503,
    );
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
  });

  it('expires the session 30 days after sign-in however active it is', async () => {
    let now = 0;
    const { req } = await makeApp({ now: () => now });
    const cookie = await signIn(req);
    // Re-check runs here and resets roleCheckedAt, so the request at the
    // 30-day mark is inside the re-check window and only the absolute
    // expiry in SessionStore.get can end the session.
    now = SESSION_MAX_SEC * 1000 - 5 * 60 * 1000;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    now = SESSION_MAX_SEC * 1000;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
  });
});

describe('dashboard sliding sessions', () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** A dashboard whose cache expires keys on the same clock as the router. */
  async function slidingApp(overrides: Parameters<typeof makeApp>[0] = {}) {
    const clock = { now: 0 };
    const cache = new ClockedCache(() => clock.now);
    const app = await makeApp({
      now: () => clock.now,
      cache: async () => cache,
      ...overrides,
    });
    return { ...app, cache, clock };
  }

  const sessionKeys = (cache: FakeCache) =>
    [...cache.values.keys()].filter((k) => k.startsWith('dashboard-session-'));

  it('a sign-in left unused for 7 days is gone', async () => {
    const { req, clock } = await slidingApp();
    const cookie = await signIn(req);
    clock.now = SESSION_IDLE_SEC * 1000 - 1;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    // That request re-checked the role and slid the window; stay idle 7 days.
    clock.now += SESSION_IDLE_SEC * 1000;
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard/login');
  });

  it('using the dashboard within 7 days keeps the sign-in going', async () => {
    const { req, clock } = await slidingApp();
    const cookie = await signIn(req);
    for (const day of [6, 12, 18, 24]) {
      clock.now = day * DAY;
      // eslint-disable-next-line no-await-in-loop -- one visit at a time
      const res = await req.get('/dashboard').set('Cookie', cookie);
      expect(res.status).toBe(200);
    }
  });

  it('use just before day 30 still ends the sign-in at day 30', async () => {
    const { req, cache, clock } = await slidingApp();
    const cookie = await signIn(req);
    for (const day of [6, 12, 18, 24, 29.9]) {
      clock.now = day * DAY;
      // eslint-disable-next-line no-await-in-loop -- one visit at a time
      const res = await req.get('/dashboard').set('Cookie', cookie);
      expect(res.status).toBe(200);
    }
    const [key] = sessionKeys(cache);
    expect(cache.ttls.get(key)).toBeLessThanOrEqual(0.1 * DAY);
    clock.now = SESSION_MAX_SEC * 1000;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
  });

  it('extends at most once per role re-check, not on every request', async () => {
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req, cache, clock } = await slidingApp({ checkAccess });
    const cookie = await signIn(req);
    const writes = vi.spyOn(cache, 'set_existing');
    for (let minute = 1; minute < 10; minute += 1) {
      clock.now = minute * 60 * 1000;
      // eslint-disable-next-line no-await-in-loop -- one visit at a time
      expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
        200,
      );
    }
    expect(writes).not.toHaveBeenCalled();
    clock.now = ROLE_RECHECK_MS;
    await req.get('/dashboard').set('Cookie', cookie);
    await req.get('/dashboard').set('Cookie', cookie);
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('a signed-out session is never brought back by the extension', async () => {
    const { req, cache, clock } = await slidingApp();
    const cookie = await signIn(req);
    const token =
      /name="_csrf" value="([^"]+)"/.exec(
        (await req.get('/dashboard').set('Cookie', cookie)).text,
      )?.[1] ?? '';
    const out = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token });
    expect(out.status).toBe(303);
    clock.now = ROLE_RECHECK_MS;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
    expect(sessionKeys(cache)).toEqual([]);
  });

  it('"sign out everywhere" ends a 20-day-old session', async () => {
    const { req, cache, clock } = await slidingApp();
    const elsewhere = await signIn(req);
    for (const day of [6, 12, 18]) {
      clock.now = day * DAY;
      // eslint-disable-next-line no-await-in-loop -- one visit at a time
      await req.get('/dashboard').set('Cookie', elsewhere);
    }
    clock.now = 20 * DAY;
    // Without the mark, that sign-in would still be good on day 24.
    expect(sessionKeys(cache)).toHaveLength(1);
    // The route (routes/sessions.ts) is covered by its own tests; the mark
    // it writes is what must outlive a 20-day-old session.
    await new SessionStore(cache, () => clock.now).revokeUser(USER.id);
    // Day 24: the other browser's key (last used day 18) is still alive, so
    // only the mark can end it.
    clock.now = 24 * DAY;
    const res = await req.get('/dashboard').set('Cookie', elsewhere);
    expect(res.status).toBe(302);
  });

  it('the mark ends a session past day 7 whose re-check write lands after it', async () => {
    let releaseCheck = () => undefined as void;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req, cache, clock } = await slidingApp({ checkAccess });
    const cookie = await signIn(req);
    clock.now = 6 * DAY;
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    // Day 10: a re-check is under way (Discord is slow) when the member is
    // signed out everywhere. Its write lands two minutes later and slides
    // the key to day 17 + 2 min.
    clock.now = 10 * DAY;
    checkAccess.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseCheck = () => resolve(true);
        }),
    );
    const before = checkAccess.mock.calls.length;
    const slow = req
      .get('/dashboard')
      .set('Cookie', cookie)
      .then((r) => r.status);
    await vi.waitFor(() =>
      expect(checkAccess).toHaveBeenCalledTimes(before + 1),
    );
    await new SessionStore(cache, () => clock.now).revokeUser(USER.id);
    clock.now += 2 * 60 * 1000;
    releaseCheck();
    expect(await slow).toBe(200);
    expect(sessionKeys(cache)).toHaveLength(1);
    // Past a mark sized to the idle window (7 days + 60 s), inside the key.
    clock.now = 17 * DAY + 90 * 1000;
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(sessionKeys(cache)).toEqual([]);
  });

  it('a failed extension keeps the page working and logs only the error class', async () => {
    const { req, cache, clock } = await slidingApp();
    const cookie = await signIn(req);
    cache.set_existing = async () => {
      throw new TypeError('redis said secret-detail');
    };
    clock.now = ROLE_RECHECK_MS;
    fake.logged.length = 0;
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(fake.logged).toContain(
      'Dashboard session extension failed: TypeError; roles are re-checked live until a write succeeds',
    );
    expect(fake.logged.join('\n')).not.toContain('secret-detail');
    expect(sessionKeys(cache)).toHaveLength(1);
  });

  it('a CSRF token from sign-in still works on day 29', async () => {
    const { req, clock } = await slidingApp();
    const cookie = await signIn(req);
    const token =
      /name="_csrf" value="([^"]+)"/.exec(
        (await req.get('/dashboard').set('Cookie', cookie)).text,
      )?.[1] ?? '';
    for (const day of [6, 12, 18, 24, 29]) {
      clock.now = day * DAY;
      // eslint-disable-next-line no-await-in-loop -- one visit at a time
      await req.get('/dashboard').set('Cookie', cookie);
    }
    const out = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token });
    expect(out.status).toBe(303);
  });
});

describe('dashboard role checks while session writes fail', () => {
  const tokenFrom = (page: string) =>
    /name="_csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';

  /** Signed in at 0; from then on every SET ... XX (the extension) throws. */
  async function failingWrites(checkAccess = vi.fn().mockResolvedValue(true)) {
    const clock = { now: 0 };
    const cache = new ClockedCache(() => clock.now);
    const app = await makeApp({
      checkAccess,
      now: () => clock.now,
      cache: async () => cache,
    });
    const cookie = await signIn(app.req);
    cache.set_existing = async () => {
      throw new Error('down');
    };
    const get = async (c = cookie) =>
      (await app.req.get('/dashboard').set('Cookie', c)).status;
    return { ...app, cache, clock, cookie, checkAccess, get };
  }

  it('rapid requests inside the short window make one Discord fetch', async () => {
    const { clock, checkAccess, get } = await failingWrites();
    const atSignIn = checkAccess.mock.calls.length;
    clock.now = ROLE_RECHECK_MS;
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      expect(await get()).toBe(200);
      clock.now += 1_000;
    }
    expect(FAILED_WRITE_RECHECK_MS).toBeGreaterThanOrEqual(30_000);
    expect(FAILED_WRITE_RECHECK_MS).toBeLessThanOrEqual(60_000);
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 1);
  });

  it('a lost role still ends the session once the short window lapses', async () => {
    const { clock, checkAccess, get } = await failingWrites();
    const atSignIn = checkAccess.mock.calls.length;
    clock.now = ROLE_RECHECK_MS;
    expect(await get()).toBe(200);
    checkAccess.mockResolvedValue(false);
    clock.now += FAILED_WRITE_RECHECK_MS - 1;
    expect(await get()).toBe(200);
    clock.now += 1;
    expect(await get()).toBe(403);
    expect(checkAccess).toHaveBeenCalledTimes(atSignIn + 2);
  });

  it('a revoked session is refused while the short-window entry is fresh', async () => {
    const { cache, clock, get } = await failingWrites();
    clock.now = ROLE_RECHECK_MS;
    expect(await get()).toBe(200);
    clock.now += 1;
    await new SessionStore(cache, () => clock.now).revokeUser(USER.id);
    clock.now += 1;
    expect(await get()).toBe(302);
  });

  it('a signed-out session is refused while the short-window entry is fresh', async () => {
    const { req, clock, cookie, get } = await failingWrites();
    clock.now = ROLE_RECHECK_MS;
    const page = await req.get('/dashboard').set('Cookie', cookie);
    expect(page.status).toBe(200);
    const out = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: tokenFrom(page.text) });
    expect(out.status).toBe(303);
    expect(await get()).toBe(302);
  });

  it('a successful extension leaves no short-window entry behind', async () => {
    const checkAccess = vi.fn().mockResolvedValue(true);
    let clock = 0;
    const { req } = await makeApp({ checkAccess, now: () => clock });
    const a = await signIn(req);
    const b = await signIn(req);
    clock = ROLE_RECHECK_MS;
    // Browser A's re-check passes and its write succeeds.
    expect((await req.get('/dashboard').set('Cookie', a)).status).toBe(200);
    // Browser B's re-check is due a second later; the role is gone by then.
    checkAccess.mockResolvedValue(false);
    clock += 1_000;
    expect((await req.get('/dashboard').set('Cookie', b)).status).toBe(403);
  });

  it('a role lost while every Redis write fails still answers 403', async () => {
    const { cache, clock, checkAccess, get } = await failingWrites();
    const down = async () => {
      throw new TypeError('redis said secret-detail');
    };
    cache.set = down;
    cache.remove = down;
    checkAccess.mockResolvedValue(false);
    clock.now = ROLE_RECHECK_MS;
    fake.logged.length = 0;
    expect(await get()).toBe(403);
    expect(fake.logged.join('\n')).not.toContain('secret-detail');
    expect(fake.logged.join('\n')).toContain('TypeError');
  });
});

describe('dashboard session revocation', () => {
  const USER_B = { id: '999999999999999999', username: 'Other' };
  const tokenFrom = (page: string) =>
    /name="_csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
  const clearsSessionCookie = (res: { headers: Record<string, unknown> }) =>
    ((res.headers['set-cookie'] ?? []) as string[]).some((c) =>
      /^dash_sid=;/.test(c),
    );

  it('a revoked session gets 302 on GET and 403 on POST, and its cookie is cleared', async () => {
    let clock = 1_000;
    const { req, cache } = await makeApp({ now: () => clock });
    const old = await signIn(req);
    const oldToken = tokenFrom(
      (await req.get('/dashboard').set('Cookie', old)).text,
    );
    clock += 1;
    await new SessionStore(cache, () => clock).revokeUser(USER.id);

    const post = await req
      .post('/dashboard/logout')
      .set('Cookie', old)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: oldToken });
    expect(post.status).toBe(403);
    expect(clearsSessionCookie(post)).toBe(true);
    const get = await req.get('/dashboard').set('Cookie', old);
    expect(get.status).toBe(302);
    expect(get.headers.location).toBe('/dashboard/login');

    clock += 1;
    const fresh = await signIn(req);
    const token = tokenFrom(
      (await req.get('/dashboard').set('Cookie', fresh)).text,
    );
    const out = await req
      .post('/dashboard/logout')
      .set('Cookie', fresh)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token });
    expect(out.status).toBe(303);
  });

  it('a revoked session is destroyed in the store', async () => {
    let clock = 1_000;
    const { req, cache } = await makeApp({ now: () => clock });
    const cookie = await signIn(req);
    clock += 1;
    await new SessionStore(cache, () => clock).revokeUser(USER.id);
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(clearsSessionCookie(res)).toBe(true);
    expect(hasSession(cache)).toBe(false);
  });

  it('a session created after revocation works', async () => {
    let clock = 1_000;
    const { req, cache } = await makeApp({ now: () => clock });
    await new SessionStore(cache, () => clock).revokeUser(USER.id);
    clock += 1;
    const cookie = await signIn(req);
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
  });

  it('revoking user A leaves user B alone', async () => {
    let clock = 1_000;
    const fetchIdentity = vi
      .fn()
      .mockResolvedValueOnce(USER)
      .mockResolvedValueOnce(USER_B);
    const { req, cache } = await makeApp({
      now: () => clock,
      oauth: {
        buildLoginUrl: (s: string) => `https://discord.com/x?state=${s}`,
        exchangeCode: vi.fn().mockResolvedValue('access'),
        fetchIdentity,
      },
    });
    const a = await signIn(req);
    const b = await signIn(req);
    clock += 1;
    await new SessionStore(cache, () => clock).revokeUser(USER.id);
    expect((await req.get('/dashboard').set('Cookie', a)).status).toBe(302);
    expect((await req.get('/dashboard').set('Cookie', b)).status).toBe(200);
  });

  it('losing the role at re-check ends every session of that user', async () => {
    let clock = 1_000;
    const checkAccess = vi.fn().mockResolvedValue(true);
    const { req } = await makeApp({ checkAccess, now: () => clock });
    const c1 = await signIn(req);
    const c2 = await signIn(req);
    clock += ROLE_RECHECK_MS;
    checkAccess.mockResolvedValueOnce(false);
    const calls = checkAccess.mock.calls.length;
    expect((await req.get('/dashboard').set('Cookie', c1)).status).toBe(403);
    expect(checkAccess).toHaveBeenCalledTimes(calls + 1);
    const second = await req.get('/dashboard').set('Cookie', c2);
    expect(second.status).toBe(302);
    expect(second.headers.location).toBe('/dashboard/login');
    expect(checkAccess).toHaveBeenCalledTimes(calls + 1);
  });

  it('/login with a revoked session shows the login page instead of redirecting', async () => {
    let clock = 1_000;
    const { req, cache } = await makeApp({ now: () => clock });
    const cookie = await signIn(req);
    clock += 1;
    await new SessionStore(cache, () => clock).revokeUser(USER.id);
    const res = await req.get('/dashboard/login').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in with Discord');
  });

  it('an unreadable revocation mark counts as revoked', async () => {
    const clock = 1_000;
    const { req, cache } = await makeApp({ now: () => clock });
    const cookie = await signIn(req);
    await cache.set(`dashboard-user-valid-after-${USER.id}`, 'garbage');
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
  });
});

describe('dashboard cache timeouts', () => {
  it('a logout whose server-side delete times out says so and points to Sign me out everywhere', async () => {
    const inner = new FakeCache();
    inner.remove = () => new Promise<never>(() => undefined);
    const { req } = await makeApp({
      cache: timedCacheFactory(async () => inner, 50),
    });
    const cookie = await signIn(req);
    const token =
      /name="_csrf" value="([^"]+)"/.exec(
        (await req.get('/dashboard').set('Cookie', cookie)).text,
      )?.[1] ?? '';
    const res = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token });
    expect(res.status).toBe(503);
    expect(
      ((res.headers['set-cookie'] ?? []) as unknown as string[]).some((c) =>
        c.startsWith('dash_sid=;'),
      ),
    ).toBe(true);
    const text = res.text.replace(/\s+/g, ' ');
    expect(text).toContain(
      'The sign-out may not have completed on the server.',
    );
    expect(text).toContain('"Sign me out everywhere"');
    expect(res.text).not.toContain('cannot check your access');
  });

  it('other cache timeouts keep the generic access text', async () => {
    const inner = new FakeCache();
    const { req } = await makeApp({
      cache: timedCacheFactory(async () => inner, 50),
    });
    const cookie = await signIn(req);
    inner.get = () => new Promise<never>(() => undefined);
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('sign-out may not have completed');
  });

  it('a hung cache answers 503 within the deadline, not a hang', async () => {
    const never = () => new Promise<never>(() => undefined);
    const hangingCache = {
      get: never,
      set: never,
      exclusive_set: never,
      set_existing: never,
      remove: never,
    };
    const { req } = await makeApp({
      cache: timedCacheFactory(async () => hangingCache, 50),
    });
    const started = Date.now();
    const res = await req
      .get('/dashboard')
      .set('Cookie', `dash_sid=${signSessionId('sid', SECRET)}`);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(res.status).toBe(503);
    expect(res.text).toContain('Please try again in a minute.');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(fake.logged).toContain('Dashboard cache timed out');
  });

  it('a cache that cannot be reached at all answers 503', async () => {
    const { req } = await makeApp({
      cache: timedCacheFactory(() => new Promise<never>(() => undefined), 50),
    });
    const res = await req
      .get('/dashboard/login')
      .set('Cookie', `dash_sid=${signSessionId('sid', SECRET)}`);
    expect(res.status).toBe(503);
  });
});

describe('errors after the response started', () => {
  const PNG_HEAD = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  it('an error after the response started destroys the socket instead of rendering', async () => {
    const { req, server } = await makeApp({
      protectedRoutes: (r) => {
        r.get('/stream', (async (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.write(PNG_HEAD);
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
          throw new Error('mid-stream');
        }) as express.RequestHandler);
      },
    });
    const cookie = await signIn(req);
    fake.logged.length = 0;
    let reply: Awaited<ReturnType<typeof rawRequest>> | undefined;
    let failure: unknown;
    try {
      reply = await rawRequest(server, 'GET', '/dashboard/stream', {
        Cookie: cookie,
      });
    } catch (error) {
      failure = error;
    }
    if (reply) {
      // Truncated: one status line, no error page, no final chunk.
      expect(reply.status).toBe(200);
      expect(reply.body).not.toContain('Something went wrong');
      expect(reply.body).not.toContain('HTTP/1.1');
      expect(reply.body.endsWith('0\r\n\r\n')).toBe(false);
    } else {
      expect(String(failure)).toMatch(/ECONNRESET|socket hang up/);
    }
    expect(
      fake.logged.filter((l) =>
        l.startsWith('Dashboard error after the response started'),
      ),
    ).toHaveLength(1);
    expect(fake.logged.some((l) => l.includes('ERR_HTTP_HEADERS_SENT'))).toBe(
      false,
    );
    expect(fake.logged.some((l) => l.startsWith('Dashboard route error'))).toBe(
      false,
    );
  });
});

describe('Settings organizer status', () => {
  const status = (over: Record<string, unknown> = {}) => ({
    stored: true,
    failingSince: null,
    ...over,
  });

  it('Settings shows the organizer login status from organizerLoginStatus', async () => {
    const { req } = await makeApp({
      organizerLoginStatus: async () => status() as never,
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/settings').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('OK (no failure on record)');
    expect(res.text).toContain('href="/dashboard/organizer-login"');
    // Home no longer carries it.
    const home = await req.get('/dashboard').set('Cookie', cookie);
    expect(home.status).toBe(200);
    expect(home.text).not.toContain('href="/dashboard/organizer-login"');
  });

  it('Settings shows Not set up when there is no credential store', async () => {
    const { req } = await makeApp({
      organizerLoginStatus: async () => undefined,
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/settings').set('Cookie', cookie);
    expect(res.text).toContain('Not set up');
  });

  it('Settings still answers 200 with "Status unavailable" when organizerLoginStatus throws', async () => {
    fake.logged.length = 0;
    const { req } = await makeApp({
      organizerLoginStatus: async () => {
        throw new Error('db down');
      },
    });
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/settings').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Status unavailable');
    expect(res.text).not.toContain('db down');
    const warning = fake.logged.find((l) => l.includes('organizer status'));
    expect(warning).toContain('Error');
    expect(warning).not.toContain('db down');
  });

  it('signed-out Settings still redirects', async () => {
    const { req } = await makeApp({
      organizerLoginStatus: async () => status() as never,
    });
    const res = await req.get('/dashboard/settings');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      '/dashboard/login?next=%2Fdashboard%2Fsettings',
    );
  });
});

describe('signed-out requests leave the session cookie alone', () => {
  const clearsSid = (res: { headers: Record<string, unknown> }) =>
    ((res.headers['set-cookie'] ?? []) as string[]).some((c) =>
      c.startsWith('dash_sid='),
    );

  it('does not clear an absent or unverifiable session cookie', async () => {
    const { req } = await makeApp();
    const responses = [
      await req.get('/dashboard'),
      await req.get('/dashboard').set('Cookie', 'dash_sid=abc.def'),
      await req.post('/dashboard/logout').set('Cookie', 'dash_sid=abc.def'),
      await req.post('/dashboard/logout'),
    ];
    expect(responses.map((r) => r.status)).toEqual([302, 302, 403, 403]);
    expect(responses.some(clearsSid)).toBe(false);
  });

  it('clears a verified session cookie whose session is gone', async () => {
    const { req, cache } = await makeApp();
    const cookie = await signIn(req);
    cache.values.clear();
    const res = await req.get('/dashboard').set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(res.headers['set-cookie']).toContain(
      'dash_sid=; Path=/dashboard; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
    );
  });

  it('a forged dash_sid placed first does not hide the real one', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req
      .get('/dashboard')
      .set('Cookie', `dash_sid=forged.x; ${cookie}`);
    expect(res.status).toBe(200);
    expect(clearsSid(res)).toBe(false);
  });

  it('a sealed OAuth cookie sent as dash_sid is not a session', async () => {
    const { req } = await makeApp();
    const { oauthCookie } = await startSignIn(req);
    const value = oauthCookie.slice('dash_oauth='.length);
    const res = await req.get('/dashboard').set('Cookie', `dash_sid=${value}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard/login');
    expect(clearsSid(res)).toBe(false);
  });

  it('forged values ahead of the real cookie cannot hide it', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const forged = ['f1', 'f2.x', 'f3.y', `f4.${'A'.repeat(43)}`].map(
      (v) => `dash_sid=${v}`,
    );
    const res = await req
      .get('/dashboard')
      .set('Cookie', [...forged, cookie].join('; '));
    expect(res.status).toBe(200);
    expect(clearsSid(res)).toBe(false);
  });

  it('tries at most three distinct dash_sid values', async () => {
    const { req, cache } = await makeApp();
    const cookie = await signIn(req);
    const get = vi.spyOn(cache, 'get');
    // Session reads only: a session that is found also reads its user's
    // revocation mark once.
    const sessionReads = () =>
      get.mock.calls.filter(([key]) => key.startsWith('dashboard-session-'))
        .length;
    // Many copies of one value cost one lookup.
    const copies = Array.from({ length: 50 }, () => cookie).join('; ');
    expect((await req.get('/dashboard').set('Cookie', copies)).status).toBe(
      200,
    );
    expect(sessionReads()).toBe(1);
    expect(get).toHaveBeenCalledTimes(2);
    // Validly signed but sessionless values: the real one 4th is not reached.
    const ghosts = ['g1', 'g2', 'g3', 'g4'].map(
      (sid) => `dash_sid=${signSessionId(sid, SECRET)}`,
    );
    get.mockClear();
    const fourth = await req
      .get('/dashboard')
      .set('Cookie', [...ghosts.slice(0, 3), cookie].join('; '));
    expect(fourth.status).toBe(302);
    expect(sessionReads()).toBe(3);
    expect(get).toHaveBeenCalledTimes(3);
    const third = await req
      .get('/dashboard')
      .set('Cookie', [...ghosts.slice(0, 2), cookie].join('; '));
    expect(third.status).toBe(200);
  });

  it('wrong-case and encoded paths never serve a protected page or log out', async () => {
    const { req, server } = await makeApp();
    const cookie = await signIn(req);
    const paths = [
      '/Dashboard',
      '/DASHBOARD/',
      '/dashboard/Login',
      '/dashboard%2flogin',
      '/dashboard/./',
    ];
    // Sent over a raw socket: through nock, an HTTP client would read
    // `//dashboard` as a protocol-relative URL to host "dashboard".
    const RAW_PATH = '//dashboard';
    const raw = (headers: Record<string, string> = {}) =>
      rawRequest(server, 'GET', RAW_PATH, headers);
    const rawClearsSid = (res: { headers: Record<string, string> }) =>
      (res.headers['set-cookie'] ?? '')
        .split('\n')
        .some((c) => c.startsWith('dash_sid='));

    const rawSignedOut = await raw();
    expect(rawSignedOut.status).toBe(404);
    // Express itself answered, for the exact path bytes sent.
    expect(rawSignedOut.body).toContain('Cannot GET //dashboard');
    expect(rawClearsSid(rawSignedOut)).toBe(false);
    const rawSignedIn = await raw({ Cookie: cookie });
    expect(rawSignedIn.status).toBe(404);
    expect(rawClearsSid(rawSignedIn)).toBe(false);

    const signedOut = await Promise.all(paths.map(async (p) => req.get(p)));
    for (const [i, res] of signedOut.entries()) {
      const gated =
        res.status === 404 ||
        (res.status === 302 && res.headers.location === '/dashboard/login');
      expect({ path: paths[i], gated }).toEqual({
        path: paths[i],
        gated: true,
      });
      expect(clearsSid(res)).toBe(false);
    }
    // Browsers match cookie paths case-sensitively; a signed-in member who
    // lands on a wrong-case URL with or without the cookie keeps it.
    const signedIn = await Promise.all(
      paths.map(async (p) => req.get(p).set('Cookie', cookie)),
    );
    expect(signedIn.some(clearsSid)).toBe(false);
  });
});

describe('httpsRedirectTarget', () => {
  it('keeps the path and query on the configured origin', () => {
    expect(httpsRedirectTarget(ORIGIN, '/dashboard/login?a=b')).toBe(
      `${ORIGIN}/dashboard/login?a=b`,
    );
    expect(
      httpsRedirectTarget(ORIGIN, 'http://evil.example/dashboard/login?a=b'),
    ).toBe(`${ORIGIN}/dashboard/login?a=b`);
  });

  it('falls back to /dashboard when the target cannot be parsed', () => {
    expect(httpsRedirectTarget(ORIGIN, 'http://[bad/dashboard')).toBe(
      `${ORIGIN}/dashboard`,
    );
    expect(httpsRedirectTarget(ORIGIN, 'http://a:99999/dashboard')).toBe(
      `${ORIGIN}/dashboard`,
    );
  });
});

describe('HTTPS redirect', () => {
  it('redirects plain HTTP to the configured origin before anything runs', async () => {
    const { req, deps } = await makeApp({ requireHttps: true });
    const res = await req.get('/dashboard/login');
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe(`${ORIGIN}/dashboard/login`);
    expect(res.headers['set-cookie']).toBeUndefined();
    // The callback would clear dash_oauth; the redirect comes first.
    const cb = await req
      .get('/dashboard/auth/callback?state=a&code=b')
      .set('Cookie', 'dash_oauth=x');
    expect(cb.status).toBe(308);
    expect(cb.headers.location).toBe(
      `${ORIGIN}/dashboard/auth/callback?state=a&code=b`,
    );
    expect(cb.headers['set-cookie']).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(deps.oauth.exchangeCode).not.toHaveBeenCalled();
  });

  it('serves requests the proxy marks as HTTPS', async () => {
    const { req } = await makeApp({ requireHttps: true });
    const res = await req
      .get('/dashboard/login')
      .set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(200);
  });

  it('never builds the redirect from the Host header', async () => {
    const { req } = await makeApp({ requireHttps: true });
    const res = await req.get('/dashboard/login').set('Host', 'evil.example');
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe(`${ORIGIN}/dashboard/login`);
  });

  it('is off by default', async () => {
    const { req } = await makeApp();
    expect((await req.get('/dashboard/login')).status).toBe(200);
  });
});

describe('routes are gated by construction', () => {
  const ok = (_req: express.Request, res: express.Response) => {
    res.status(200).send('ok');
  };
  const withDummies = () =>
    makeApp({
      protectedRoutes: (r) => {
        r.get('/dummy', ok);
        r.post('/dummy', ok);
        r.put('/dummy', ok);
        r.delete('/dummy', ok);
      },
    });

  it('has no direct routes before the gate except the public ones', () => {
    const router = createDashboardRouter({
      ...makeDeps().deps,
      protectedRoutes: (r) => {
        r.post('/dummy', ok);
      },
    });
    interface Layer {
      name: string;
      route?: { path: string };
      handle: { stack?: Layer[] };
    }
    const stack = (router as unknown as { stack: Layer[] }).stack;
    const gate = stack.findIndex((l) => l.name === 'dashboardSessionGate');
    expect(gate).toBeGreaterThan(-1);
    const beforeGate = stack.slice(0, gate);
    expect(
      beforeGate
        .filter((l) => l.route)
        .map((l) => l.route.path)
        .sort(),
    ).toEqual([...PUBLIC_ROUTE_PATHS].sort());
    // Security headers first, so the HTTPS redirect's 308 carries them too.
    expect(beforeGate.filter((l) => !l.route).map((l) => l.name)).toEqual([
      'securityHeaders',
      'dashboardHttpsRedirect',
      'dashboardFormBody',
    ]);
    // The gate is followed directly by the protected router, and nothing
    // after it but the error handler.
    const after = stack.slice(gate + 1);
    expect(after.map((l) => l.name)).toEqual([
      'router',
      'dashboardErrorHandler',
    ]);
    // Inside the protected router the unsafe-method guard comes first.
    expect(after[0].handle.stack[0].name).toBe('dashboardUnsafeMethodGuard');
    expect(protectedRouteList(router)).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/' },
        { method: 'post', path: '/logout' },
        { method: 'post', path: '/dummy' },
      ]),
    );
  });

  it('refuses POST, PUT and DELETE on a hook route without a token', async () => {
    const { req } = await withDummies();
    const cookie = await signIn(req);
    const statuses = await Promise.all(
      (['post', 'put', 'delete'] as const).map(
        async (method) =>
          (await req[method]('/dashboard/dummy').set('Cookie', cookie)).status,
      ),
    );
    expect(statuses).toEqual([403, 403, 403]);
    expect(
      (await req.get('/dashboard/dummy').set('Cookie', cookie)).status,
    ).toBe(200);
  });

  it('accepts a hook route with the token in the body or the header', async () => {
    const { req } = await withDummies();
    const cookie = await signIn(req);
    const token = /name="_csrf" value="([^"]+)"/.exec(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    )[1];
    expect(
      (
        await req
          .post('/dashboard/dummy')
          .set('Cookie', cookie)
          .type('form')
          .send({ _csrf: token })
      ).status,
    ).toBe(200);
    expect(
      (
        await req
          .delete('/dashboard/dummy')
          .set('Cookie', cookie)
          .set('X-CSRF-Token', token)
      ).status,
    ).toBe(200);
  });

  it('refuses a hook route when signed out', async () => {
    const { req } = await withDummies();
    expect((await req.put('/dashboard/dummy')).status).toBe(403);
    expect((await req.get('/dashboard/dummy')).status).toBe(302);
  });

  it('treats only GET and HEAD as safe', async () => {
    const { req } = await withDummies();
    const head = await req.head('/dashboard');
    expect(head.status).toBe(302);
    expect(head.headers.location).toBe('/dashboard/login');
    expect((await req.options('/dashboard')).status).toBe(403);
    const cookie = await signIn(req);
    expect((await req.head('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    expect(
      (await req.options('/dashboard/dummy').set('Cookie', cookie)).status,
    ).toBe(403);
  });

  it('rate-limits unsafe requests per user', async () => {
    const { req } = await makeApp({
      actionLimiter: new FixedWindowLimiter(1, 60_000),
      protectedRoutes: (r) => {
        r.post('/dummy', ok);
      },
    });
    const cookie = await signIn(req);
    const token = /name="_csrf" value="([^"]+)"/.exec(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    )[1];
    const post = () =>
      req
        .post('/dashboard/dummy')
        .set('Cookie', cookie)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: token });
    expect((await post()).status).toBe(200);
    const second = await post();
    expect(second.status).toBe(429);
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('dashboard CSRF and logout', () => {
  const csrfFrom = (page: string) =>
    /name="_csrf" value="([^"]+)"/.exec(page)[1];

  it('rejects a POST without the CSRF token', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .type('form')
      .send({});
    expect(res.status).toBe(403);
  });

  it('rejects a same-origin POST that has no token', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({});
    expect(res.status).toBe(403);
  });

  it('rejects Origin: null and Sec-Fetch-Site: cross-site even with the token', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const token = csrfFrom(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    );
    expect(
      (
        await req
          .post('/dashboard/logout')
          .set('Cookie', cookie)
          .set('Origin', 'null')
          .type('form')
          .send({ _csrf: token })
      ).status,
    ).toBe(403);
    expect(
      (
        await req
          .post('/dashboard/logout')
          .set('Cookie', cookie)
          .set('Sec-Fetch-Site', 'cross-site')
          .type('form')
          .send({ _csrf: token })
      ).status,
    ).toBe(403);
  });

  it('accepts a POST from each allowed origin (1.5genasians.org and herokuapp) and refuses others', async () => {
    const MAIN = 'https://1.5genasians.org';
    const statusFor = async (origin: string) => {
      const { req } = await makeApp({ origin: MAIN, allowedOrigins: [ORIGIN] });
      const cookie = await signIn(req);
      const token = csrfFrom(
        (await req.get('/dashboard').set('Cookie', cookie)).text,
      );
      return (
        await req
          .post('/dashboard/logout')
          .set('Cookie', cookie)
          .set('Origin', origin)
          .type('form')
          .send({ _csrf: token })
      ).status;
    };
    expect(await statusFor(MAIN)).toBe(303);
    expect(await statusFor(ORIGIN)).toBe(303);
    expect(await statusFor('https://5genasians.org')).toBe(403);
    expect(await statusFor('https://1.5genasians.org.evil.example')).toBe(403);
    expect(await statusFor(`${MAIN}/`)).toBe(403);
  });

  it('rejects a POST with the wrong token or a foreign Origin', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const token = csrfFrom(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    );
    expect(
      (
        await req
          .post('/dashboard/logout')
          .set('Cookie', cookie)
          .type('form')
          .send({ _csrf: 'nope' })
      ).status,
    ).toBe(403);
    expect(
      (
        await req
          .post('/dashboard/logout')
          .set('Cookie', cookie)
          .set('Origin', 'https://evil.example')
          .type('form')
          .send({ _csrf: token })
      ).status,
    ).toBe(403);
  });

  it('logs out with a valid token and the session no longer works', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const token = csrfFrom(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    );
    const out = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token });
    expect(out.status).toBe(303);
    expect(out.headers.location).toBe('/dashboard/login');
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      302,
    );
  });

  it('answers unknown dashboard paths with the generic 404 page when signed in', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req.get('/dashboard/nope').set('Cookie', cookie);
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers an oversized form body with the generic 400 page', async () => {
    const { req } = await makeApp();
    const cookie = await signIn(req);
    const res = await req
      .post('/dashboard/logout')
      .set('Cookie', cookie)
      .type('form')
      .send(`_csrf=${'a'.repeat(33 * 1024)}`);
    expect(res.status).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('entity too large');
    expect(res.text).not.toContain('PayloadTooLarge');
  });

  it('renders the generic 500 page when a dependency throws', async () => {
    const { req } = await makeApp({
      cache: async () => {
        throw new Error('redis gone: secret detail');
      },
    });
    const res = await req
      .get('/dashboard')
      .set('Cookie', `dash_sid=${signSessionId('sid', SECRET)}`);
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('secret detail');
  });
});

describe('protected router case sensitivity', () => {
  const csrfOf = async (
    req: Awaited<ReturnType<typeof makeApp>>['req'],
    cookie: string,
  ) =>
    /name="_csrf" value="([^"]+)"/.exec(
      (await req.get('/dashboard').set('Cookie', cookie)).text,
    )[1];

  it('wrong-case protected paths are 404, not the real route', async () => {
    const { req } = await makeApp({
      protectedRoutes: (r) => {
        r.get('/dummy', (_req, res) => {
          res.status(200).send('ok');
        });
      },
    });
    const cookie = await signIn(req);
    const token = await csrfOf(req, cookie);
    const wrong = await req
      .post('/dashboard/Logout')
      .set('Cookie', cookie)
      .type('form')
      .send({ _csrf: token });
    expect(wrong.status).toBe(404);
    // The session survived: the wrong-case path did not log anyone out.
    expect((await req.get('/dashboard').set('Cookie', cookie)).status).toBe(
      200,
    );
    expect(
      (await req.get('/dashboard/DUMMY').set('Cookie', cookie)).status,
    ).toBe(404);
    expect(
      (await req.get('/dashboard/dummy').set('Cookie', cookie)).status,
    ).toBe(200);
  });
});

describe('protectedRouteList', () => {
  it('protectedRouteList throws for a router without the gate', () => {
    expect(() => protectedRouteList(express.Router())).toThrow(
      'dashboard router has no session gate',
    );
  });
});
