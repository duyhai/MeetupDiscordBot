/** An active ban closes the staff dashboard, whatever roles the person holds. */
import type { RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DashboardDeps,
  FAILED_WRITE_RECHECK_MS,
} from '../../src/web/dashboardRouter.js';
import { FixedWindowLimiter } from '../../src/web/rateLimit.js';
import { ROLE_RECHECK_MS } from '../../src/web/session.js';
import {
  USER,
  closeServers,
  makeApp,
  setCookie,
  signIn,
  startSignIn,
} from './dashboardHarness.js';

afterEach(closeServers);

const NONCE = /nonce="[^"]+"/g;

/** One staff member, a clock, and answers that a test can change. */
async function world(overrides: Partial<DashboardDeps> = {}) {
  const clock = { now: 0 };
  const checkAccess = vi.fn().mockResolvedValue(true);
  const isBanned = vi.fn().mockResolvedValue(false);
  const app = await makeApp({
    checkAccess,
    isBanned,
    now: () => clock.now,
    refusedAuditLimiter: new FixedWindowLimiter(1000, 60_000),
    ...overrides,
  });
  const callback = async () => {
    const { state, oauthCookie } = await startSignIn(app.req);
    return app.req
      .get(`/dashboard/auth/callback?state=${state}&code=c`)
      .set('Cookie', oauthCookie);
  };
  const open = (cookie: string, path = '/dashboard') =>
    app.req.get(path).set('Cookie', cookie);
  const audits = () =>
    vi.mocked(app.deps.audit).mock.calls.map(([entry]) => entry);
  const sessionCount = () =>
    [...app.cache.values.keys()].filter((k) =>
      k.startsWith('dashboard-session-'),
    ).length;
  return {
    ...app,
    clock,
    checkAccess,
    isBanned,
    callback,
    open,
    audits,
    sessionCount,
  };
}

describe('staff sign-in with an active ban', () => {
  it('is the same refusal as for someone who is not staff, with no session', async () => {
    const w = await world();
    w.checkAccess.mockResolvedValue(false);
    const notStaff = await w.callback();
    w.checkAccess.mockResolvedValue(true);
    w.isBanned.mockResolvedValue(true);
    const banned = await w.callback();

    expect(banned.status).toBe(403);
    expect(banned.status).toBe(notStaff.status);
    expect(banned.text.replace(NONCE, '')).toBe(
      notStaff.text.replace(NONCE, ''),
    );
    expect(banned.text).not.toMatch(/\bban/i);
    expect(setCookie(banned, 'dash_sid')).toBeUndefined();
    expect(w.sessionCount()).toBe(0);
    expect(w.isBanned).toHaveBeenCalledWith(USER.id);
  });

  it('gives staff the true reason in the audit line', async () => {
    const w = await world();
    w.isBanned.mockResolvedValue(true);
    await w.callback();
    expect(w.audits()).toEqual([
      {
        title: 'Dashboard sign-in refused',
        description: `<@${USER.id}> tried to sign in to the staff dashboard (banned).`,
      },
    ]);
  });

  it('lets nobody new in while the ban list cannot be read', async () => {
    const w = await world();
    w.isBanned.mockRejectedValue(new Error('down'));
    const res = await w.callback();
    expect(res.status).toBe(503);
    expect(setCookie(res, 'dash_sid')).toBeUndefined();
    expect(w.sessionCount()).toBe(0);
    expect(w.audits()).toEqual([]);
  });

  it('works again as soon as the ban is lifted', async () => {
    const w = await world();
    const before = await signIn(w.req);
    w.clock.now = ROLE_RECHECK_MS;
    w.isBanned.mockResolvedValue(true);
    expect((await w.open(before)).status).toBe(403);
    expect((await w.callback()).status).toBe(403);
    w.isBanned.mockResolvedValue(false);
    w.clock.now += 1;
    const after = await signIn(w.req);
    expect((await w.open(after)).status).toBe(200);
    expect((await w.open(before)).status).toBe(302);
  });
});

describe('an open staff session and a ban', () => {
  it('asks with the role re-check, not on every page', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    expect(w.isBanned).toHaveBeenCalledTimes(1);
    w.clock.now = ROLE_RECHECK_MS - 1;
    expect((await w.open(cookie)).status).toBe(200);
    expect(w.isBanned).toHaveBeenCalledTimes(1);
    w.clock.now = ROLE_RECHECK_MS;
    expect((await w.open(cookie)).status).toBe(200);
    expect((await w.open(cookie)).status).toBe(200);
    expect(w.isBanned).toHaveBeenCalledTimes(2);
    expect(w.checkAccess).toHaveBeenCalledTimes(2);
  });

  it('ends every session of the person, with one audit line', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    const otherBrowser = await signIn(w.req);
    vi.mocked(w.deps.audit).mockClear();
    w.clock.now = ROLE_RECHECK_MS;
    // Slow enough that the two requests overlap one check.
    w.isBanned.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(true), 300);
        }),
    );

    const answers = await Promise.all([w.open(cookie), w.open(cookie)]);
    answers.forEach((res) => {
      expect(res.status).toBe(403);
      expect(res.text).not.toMatch(/\bban/i);
    });
    expect((await w.open(cookie)).status).toBe(302);
    expect((await w.open(otherBrowser)).status).toBe(302);
    expect(w.audits()).toEqual([
      {
        title: 'Dashboard session ended',
        description: `<@${USER.id}> may no longer use the staff dashboard (banned).`,
      },
    ]);
  });

  it('refuses a sent form too, before its route runs', async () => {
    const route = vi.fn<RequestHandler>((_req, res) => {
      res.send('done');
    });
    const w = await world({ protectedRoutes: (r) => r.post('/act', route) });
    const cookie = await signIn(w.req);
    w.clock.now = ROLE_RECHECK_MS;
    w.isBanned.mockResolvedValue(true);
    const res = await w.req.post('/dashboard/act').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(route).not.toHaveBeenCalled();
    expect(w.sessionCount()).toBe(0);
  });

  it('ends the session although Discord cannot be asked about roles', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    w.clock.now = ROLE_RECHECK_MS;
    w.checkAccess.mockRejectedValue(new Error('down'));
    w.isBanned.mockResolvedValue(true);
    expect((await w.open(cookie)).status).toBe(403);
    expect(w.sessionCount()).toBe(0);
  });

  it('a lost role still ends it while the ban list cannot be read', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    w.clock.now = ROLE_RECHECK_MS;
    w.checkAccess.mockResolvedValue(false);
    w.isBanned.mockRejectedValue(new Error('down'));
    expect((await w.open(cookie)).status).toBe(403);
    expect(w.sessionCount()).toBe(0);
  });

  it('keeps working while the ban list cannot be read, and asks again a minute later', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    w.isBanned.mockRejectedValue(new Error('down'));
    w.clock.now = ROLE_RECHECK_MS;
    expect((await w.open(cookie)).status).toBe(200);
    expect((await w.open(cookie)).status).toBe(200);
    expect(w.isBanned).toHaveBeenCalledTimes(2);

    w.clock.now += FAILED_WRITE_RECHECK_MS;
    expect((await w.open(cookie)).status).toBe(200);
    expect(w.isBanned).toHaveBeenCalledTimes(3);

    // Readable again: a ban made meanwhile ends the session at the next ask.
    w.isBanned.mockResolvedValue(true);
    w.clock.now += FAILED_WRITE_RECHECK_MS;
    expect((await w.open(cookie)).status).toBe(403);
  });

  it('goes back to the usual ten minutes once the list can be read', async () => {
    const w = await world();
    const cookie = await signIn(w.req);
    w.isBanned.mockRejectedValueOnce(new Error('down'));
    w.clock.now = ROLE_RECHECK_MS;
    await w.open(cookie);
    w.clock.now += FAILED_WRITE_RECHECK_MS;
    await w.open(cookie);
    const asked = w.isBanned.mock.calls.length;
    w.clock.now += ROLE_RECHECK_MS - 1;
    expect((await w.open(cookie)).status).toBe(200);
    expect(w.isBanned).toHaveBeenCalledTimes(asked);
  });
});
