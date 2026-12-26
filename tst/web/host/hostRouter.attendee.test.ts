import crypto from 'crypto';
import net from 'net';

import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { askCheckin } from '../../../src/web/host/checkinReminders.js';
import { registerCohostPages } from '../../../src/web/host/cohostPages.js';
import { registerCreatePages } from '../../../src/web/host/createPage.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import { HOST_OAUTH_DOMAIN } from '../../../src/web/host/hostSession.js';
import { newHostState } from '../../../src/web/host/meetupSignIn.js';
import { sealOAuthCookie } from '../../../src/web/oauthCookie.js';
import {
  ADMISSION_BACKOFF_MS,
  ATTENDEE_PATHS,
  ATTENDEE_ROUTES,
  HostRouterDeps,
  MEMBER_PATHS,
} from '../../../src/web/host/hostRouter.js';
import { registerPathPages } from '../../../src/web/host/pathPage.js';
import { registerWrappedPage } from '../../../src/web/host/wrappedPage.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import { LoopbackClient } from '../../setup/loopbackServer.js';
import { FakeCache } from '../fakeCache.js';
import {
  DISCORD_USER,
  HOST,
  MEETUP_SELF,
  ORIGIN,
  SECRET,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  signInWithMeetup,
} from './hostHarness.js';

afterEach(closeServers);

const TEN_MIN = 10 * 60 * 1000;
const PAY = '/host/pay/k3x9mm';
const NOT_LINKED: HostResolution = { kind: 'refused', reason: 'not-linked' };
const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: MEETUP_SELF.id,
  discordUserId: DISCORD_USER.id,
};
const PAY_REFUSED =
  'We can&#39;t open this pay link for you right now. If you are going to the event, check that ' +
  'you signed in with the Meetup account you RSVP&#39;d with, then open the link again. ' +
  'If you have already paid, message the host or the group&#39;s organizers on Meetup.';
const SIGN_IN = 'Host dashboard sign-in';
const REFUSED = 'Host dashboard sign-in refused';

interface Route {
  path: string;
  methods: Record<string, boolean>;
}

/** Every host and member page as an echo, so a 200 means the gate let it through. */
const ECHOED = [
  ...MEMBER_PATHS.filter((path) => path !== '/logout'),
  '/calendar',
  '/create',
  '/history',
  '/leaderboard',
  '/events/1/announce',
  '/requests/1',
  '/cohost/accept',
  '/fee',
  '/pay/said',
];
const echoPages = (router: express.Router) => {
  for (const path of ECHOED) {
    router.all(path, (req, res) => {
      res.type('text').send(`${req.method} ${path}`);
    });
  }
};

function sessionsIn(cache: FakeCache) {
  return [...cache.values.entries()]
    .filter(([key]) => key.startsWith('host-session-'))
    .map(([, raw]) => JSON.parse(raw) as Record<string, unknown>);
}

const csrfOf = (cache: FakeCache) =>
  String(sessionsIn(cache)[0]?.csrfToken ?? '');

/** A Meetup sign-in started with `?next=`, as a pay link's sign-in is. */
async function meetupSignIn(req: LoopbackClient, next?: string) {
  const start = await req.get(
    `/host/auth/meetup/start${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`,
  );
  const state = locationOf(start).searchParams.get('state') ?? '';
  const cookies = [
    setCookie(start, 'host_oauth_meetup'),
    setCookie(start, 'host_next'),
  ].filter((c): c is string => c !== undefined);
  const done = await req
    .get(`/host/auth/meetup/complete?state=${state}&code=m`)
    .set('Cookie', cookies.join('; '));
  return { done, sid: setCookie(done, 'host_sid') };
}

async function attendeeApp(overrides: Partial<HostRouterDeps> = {}) {
  const attendees = vi.fn().mockResolvedValue(true);
  const resolve = vi.fn().mockResolvedValue(NOT_LINKED);
  const meetupTokens = {
    keep: vi.fn().mockResolvedValue(undefined),
    usable: vi.fn().mockResolvedValue(undefined),
    move: vi.fn().mockResolvedValue(undefined),
    forget: vi.fn().mockResolvedValue(undefined),
  };
  const app = await makeHostApp({
    resolve,
    attendees,
    meetupTokens,
    pages: echoPages,
    ...overrides,
  });
  return { ...app, attendees, resolve, meetupTokens };
}

/** Signed in as an attendee; throws when the sign-in did not make a session. */
async function asAttendee(overrides: Partial<HostRouterDeps> = {}) {
  const app = await attendeeApp(overrides);
  const { done, sid } = await meetupSignIn(app.req, PAY);
  if (!sid) {
    throw new Error(`no attendee session: ${done.status} ${done.text}`);
  }
  return { ...app, sid, csrf: csrfOf(app.cache), done };
}

describe('admission as an attendee', () => {
  it('a refused member from a pay link becomes an attendee', async () => {
    const { done, sid, cache, attendees } = await asAttendee();
    expect(sid).toBeDefined();
    expect(attendees).toHaveBeenCalledTimes(1);
    expect(attendees).toHaveBeenCalledWith(MEETUP_SELF.id, PAY);
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({
        userId: MEETUP_SELF.id,
        username: MEETUP_SELF.name,
        role: 'attendee',
        tier: 'regular',
        discordUserId: null,
        via: 'meetup',
        staffRoles: [],
        // Kept, so the re-check can ask admission again for the same link.
        payPath: PAY,
      }),
    ]);
    // On to the pay address they came from, as the owner asked.
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
  });

  it.each([
    ['host', HOST],
    ['member', MEMBER],
  ] as const)(
    'a stored %s session carrying a pay address is not a session',
    async (_role, resolution) => {
      const { req, cache } = await makeHostApp({
        resolve: vi.fn().mockResolvedValue(resolution),
        attendees: vi.fn().mockResolvedValue(true),
        pages: echoPages,
      });
      const sid = (await meetupSignIn(req)).sid ?? '';
      expect((await req.get('/host/wrapped').set('Cookie', sid)).status).toBe(
        200,
      );
      for (const [key, raw] of cache.values) {
        if (key.startsWith('host-session-')) {
          cache.values.set(
            key,
            JSON.stringify({ ...(JSON.parse(raw) as object), payPath: PAY }),
          );
        }
      }
      const res = await req.get('/host/wrapped').set('Cookie', sid);
      expect(res.status).toBe(302);
      expect(locationOf(res).pathname).toBe('/host/login');
    },
  );

  it("the pay page is not the gate's to give: with none mounted, the address is refused like any other", async () => {
    // The pay page mounts outside the gate (publicPages; payPage.test.ts).
    // Inside it, a pay address is not on the attendee's list.
    const { req, sid } = await asAttendee();
    const res = await req.get(PAY).set('Cookie', sid);
    expect(res.status).toBe(403);
    // An address about money owed: the plain page, never the dumpling.
    expect(res.text).not.toContain('dumpling');
  });

  it('every dead end under /host/pay or at /host/recheck is the plain page, for a host too', async () => {
    const { req, server } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      attendees: vi.fn().mockResolvedValue(true),
      // No pages at all: every address below is a dead end.
      pages: () => undefined,
    });
    const sid = (await meetupSignIn(req)).sid ?? '';
    // Elsewhere a dead end has the drawing: the check below means something.
    const lost = await req.get('/host/nothing-here').set('Cookie', sid);
    expect(lost.status).toBe(404);
    expect(lost.text).toContain('class="dumpling');
    for (const path of [
      `${PAY}/`,
      PAY.toUpperCase(),
      `${PAY}.`,
      PAY.slice(0, -1),
      '/host/pay',
      '/host/pay/said',
      '/host/pay/unsay',
      '/host/recheck',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      const res = await req.get(path).set('Cookie', sid);
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.text, path).not.toContain('dumpling');
    }
    // What a pay page posts to, refused: plain too.
    const posted = await req.post('/host/pay/said').set('Cookie', sid);
    expect(posted.status).toBeGreaterThanOrEqual(400);
    expect(posted.text).not.toContain('dumpling');
    // However the address is written on the request line.
    const { port } = server.address() as { port: number };
    const raw = (path: string) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        // A socket, so the request line goes out exactly as written.
        const socket = net.connect(port, '127.0.0.1');
        let text = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          text += chunk;
        });
        socket.on('error', reject);
        socket.on('end', () =>
          resolve({ status: Number(text.split(' ')[1]), text }),
        );
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${sid}\r\nConnection: close\r\n\r\n`,
        );
      });
    expect((await raw('/host/nothing-here')).text).toContain('class="dumpling');
    for (const path of [
      'http://anything.example/host/pay/boom',
      '/host//pay',
      '/host/%70ay/abc',
      '/host/re%63heck',
      '/host/%2e/pay/abc',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one page at a time
      const res = await raw(path);
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.text, path).not.toContain('dumpling');
    }
  });

  it('a public page is reached without a session, and is handed the session when there is one', async () => {
    const seen: Array<string | undefined> = [];
    const { req, sid } = await asAttendee({
      publicPages: (router, tools) => {
        router.get('/pay/:slug', (async (r, res) => {
          const session = await tools.session(r);
          seen.push(session?.role);
          res.type('text').send(`nonce:${tools.nonce(res).length > 10}`);
        }) as express.RequestHandler);
      },
    });
    const out = await req.get(PAY);
    expect(out.status).toBe(200);
    expect(out.text).toBe('nonce:true');
    expect((await req.get(PAY).set('Cookie', sid)).status).toBe(200);
    expect((await req.get(PAY).set('Cookie', 'host_sid=forged')).status).toBe(
      200,
    );
    expect(seen).toEqual([undefined, 'attendee', undefined]);
    // Still behind the HTTPS redirect, headers and preload guard, and it
    // opens nothing else: the gate is where it was.
    expect(out.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
    expect(locationOf(await req.get('/host/calendar')).pathname).toBe(
      '/host/login',
    );
  });

  it('the same member from the login page is refused as today', async () => {
    const { req, cache, attendees, deps } = await attendeeApp();
    const { done, sid } = await meetupSignIn(req);
    expect(done.status).toBe(403);
    expect(done.text).toContain('Link your Discord account');
    expect(sid).toBeUndefined();
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees).not.toHaveBeenCalled();
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: REFUSED,
        description: `Meetup member ${MEETUP_SELF.id} tried to sign in to the host dashboard (not-linked).`,
      }),
    );
  });

  it.each([
    '/host/calendar',
    '/host',
    '/host/attendee',
    '/host/pay',
    '/host/pay/k3x9mm/x',
    '/host/pay/K3X9MM',
    '/host/pay/k3x9mm?app=venmo',
  ])(
    'the return address %s is not a pay link and never admits',
    async (next) => {
      const { req, cache, attendees } = await attendeeApp();
      const { done, sid } = await meetupSignIn(req, next);
      expect(done.status).toBe(403);
      expect(done.text).toContain('Link your Discord account');
      expect(sid).toBeUndefined();
      expect(sessionsIn(cache)).toEqual([]);
      expect(attendees).not.toHaveBeenCalled();
    },
  );

  it('a pay address put on the callback itself never admits', async () => {
    // The return address comes from the cookie sealed at the start, never
    // from the callback's own query.
    const { req, cache, attendees } = await attendeeApp();
    const start = await req.get('/host/auth/meetup/start');
    const state = locationOf(start).searchParams.get('state') ?? '';
    const done = await req
      .get(
        `/host/auth/meetup/complete?state=${state}&code=m&next=${encodeURIComponent(PAY)}`,
      )
      .set('Cookie', setCookie(start, 'host_oauth_meetup') ?? '');
    expect(done.status).toBe(403);
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees).not.toHaveBeenCalled();
  });

  it('a pay address sealed for another sign-in never admits', async () => {
    const { req, cache, attendees } = await attendeeApp();
    const first = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(PAY)}`,
    );
    const second = await req.get('/host/auth/meetup/start');
    const state = locationOf(second).searchParams.get('state') ?? '';
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set(
        'Cookie',
        [
          setCookie(second, 'host_oauth_meetup'),
          setCookie(first, 'host_next'),
        ].join('; '),
      );
    expect(done.status).toBe(403);
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees).not.toHaveBeenCalled();
  });

  it('attendees() false refuses, and says what to do about it', async () => {
    const { req, cache, deps } = await attendeeApp({
      attendees: vi.fn().mockResolvedValue(false),
    });
    const { done, sid } = await meetupSignIn(req, PAY);
    expect(done.status).toBe(403);
    expect(done.text).toContain(PAY_REFUSED);
    expect(sid).toBeUndefined();
    expect(sessionsIn(cache)).toEqual([]);
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({ title: REFUSED }),
    );
  });

  it('attendees() failing refuses: an outage admits nobody', async () => {
    const { req, cache } = await attendeeApp({
      attendees: vi.fn().mockRejectedValue(new Error('flags down')),
    });
    const { done, sid } = await meetupSignIn(req, PAY);
    expect(done.status).toBe(403);
    // The same words as a plain "no": the reason is not given away.
    expect(done.text).toContain(PAY_REFUSED);
    expect(sid).toBeUndefined();
    expect(sessionsIn(cache)).toEqual([]);
  });

  it('without the attendees dep nobody is admitted', async () => {
    const { req, cache } = await attendeeApp({ attendees: undefined });
    const { done, sid } = await meetupSignIn(req, PAY);
    expect(done.status).toBe(403);
    expect(done.text).toContain(PAY_REFUSED);
    expect(sid).toBeUndefined();
    expect(sessionsIn(cache)).toEqual([]);
  });

  it('a Discord sign-in from a pay link is never an attendee', async () => {
    // An attendee is known by a Meetup id; a refused Discord sign-in has none.
    const { req, cache, attendees } = await attendeeApp();
    const start = await req.get(
      `/host/auth/discord/start?next=${encodeURIComponent(PAY)}`,
    );
    const state = locationOf(start).searchParams.get('state') ?? '';
    const done = await req
      .get(`/host/auth/discord/callback?state=${state}&code=c`)
      .set(
        'Cookie',
        [
          setCookie(start, 'host_oauth_discord'),
          setCookie(start, 'host_next'),
        ].join('; '),
      );
    expect(done.status).toBe(403);
    expect(done.text).toContain('Link your Meetup account');
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees).not.toHaveBeenCalled();
  });

  it.each(['blacklisted', 'not-a-host'] as const)(
    'a member refused as %s may still open a pay link (the hosting blacklist is about hosting)',
    async (reason) => {
      const { cache } = await asAttendee({
        resolve: vi.fn().mockResolvedValue({ kind: 'refused', reason }),
      });
      expect(sessionsIn(cache)).toEqual([
        expect.objectContaining({ role: 'attendee', discordUserId: null }),
      ]);
    },
  );

  it('an eligibility outage admits nobody', async () => {
    const { req, cache, attendees } = await attendeeApp({
      resolve: vi.fn().mockRejectedValue(new Error('down')),
    });
    const { done } = await meetupSignIn(req, PAY);
    expect(done.status).toBe(503);
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees).not.toHaveBeenCalled();
  });

  it('tokens are dropped', async () => {
    const { meetupTokens, cache } = await asAttendee();
    expect(meetupTokens.keep).not.toHaveBeenCalled();
    expect(meetupTokens.forget).toHaveBeenCalledWith({
      meetup: MEETUP_SELF.id,
    });
    // Nor in the session itself.
    expect([...cache.values.values()].join('\n')).not.toMatch(
      /meetup-access|meetup-refresh/,
    );
  });

  it('no audit line per attendee', async () => {
    const { deps } = await asAttendee();
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: SIGN_IN }),
    );
    expect(deps.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: REFUSED }),
    );
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it('a host session is unchanged: a host from a pay link is a host', async () => {
    const { req, cache, attendees, meetupTokens, deps } = await attendeeApp({
      resolve: vi.fn().mockResolvedValue(HOST),
    });
    await meetupSignIn(req, PAY);
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'host', discordUserId: DISCORD_USER.id }),
    ]);
    expect(attendees).not.toHaveBeenCalled();
    expect(meetupTokens.keep).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({ title: SIGN_IN }),
    );
  });

  it('a member from a pay link is a member', async () => {
    const { req, cache, attendees } = await attendeeApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
    });
    await meetupSignIn(req, PAY);
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'member' }),
    ]);
    expect(attendees).not.toHaveBeenCalled();
  });
});

describe('what an attendee session reaches', () => {
  it("the list is the landing page, sign-out and the pay page's two buttons, exactly", () => {
    expect(ATTENDEE_PATHS).toEqual([
      '/attendee',
      '/logout',
      '/pay/said',
      '/pay/unsay',
    ]);
    expect(ATTENDEE_ROUTES).toEqual([
      { method: 'GET', path: '/attendee' },
      { method: 'POST', path: '/logout' },
      { method: 'POST', path: '/pay/said' },
      { method: 'POST', path: '/pay/unsay' },
    ]);
  });

  it('Home sends them to the landing page', async () => {
    const { req, sid } = await asAttendee();
    for (const path of ['/host', '/host/', '/host?link=linked']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path).set('Cookie', sid);
      expect(res.status).toBe(303);
      expect(res.headers.location).toBe('/host/attendee');
    }
  });

  it('the landing page', async () => {
    const { req, sid, csrf } = await asAttendee();
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain("You're signed in");
    expect(res.text).toContain(MEETUP_SELF.name);
    expect(res.text).toContain(
      "Open the pay link from your event's description on Meetup.",
    );
    expect(res.text).toContain('<form method="post" action="/host/logout">');
    expect(res.text).toContain(`name="_csrf" value="${csrf}"`);
    // The sign-in pages' look: one card, the dumpling, the footer line.
    expect(res.text).toContain('<body class="signin-page">');
    expect(res.text).toContain('class="card signin-card"');
    expect(res.text.match(/class="dumpling"/g)).toHaveLength(1);
    // No way on to a host or member page.
    expect(res.text).not.toMatch(/href="\/host\/(?!login)[a-z]/);
    expect(res.text).not.toContain('<nav');
  });

  it('an attendee reaches nothing else, by GET', async () => {
    const { req, sid } = await asAttendee();
    const paths = [
      ...MEMBER_PATHS.filter((path) => path !== '/logout' && path !== '/'),
      '/calendar',
      '/create',
      '/history',
      '/leaderboard',
      '/events/1/announce',
      '/requests/1',
      '/fee',
      '/pay/said',
      '/nothing-here',
    ];
    const got = await Promise.all(
      paths.map(async (path) => {
        const res = await req.get(`/host${path}`).set('Cookie', sid);
        return `${path} → ${res.status}`;
      }),
    );
    expect(got).toEqual(paths.map((path) => `${path} → 403`));
  });

  it('their addresses are theirs by one method each: every other method is refused before any page code', async () => {
    // Page modules add middleware of their own (the hosting path reads a
    // flag for whoever passes): nothing of the kind may run for a method
    // the attendee was never given.
    const reached = vi.fn();
    const { req, sid, csrf, cache } = await asAttendee({
      actionLimiter: new FixedWindowLimiter(1000, 60_000),
      pages: (router) => {
        router.use((r, _res, next) => {
          reached(`${r.method} ${r.path}`);
          next();
        });
      },
    });
    const send =
      (method: 'get' | 'post' | 'put' | 'patch' | 'delete') =>
      async (path: string) => {
        const call = req[method](`/host${path}`).set('Cookie', sid);
        const res =
          method === 'get'
            ? await call
            : await call
                .set('Origin', ORIGIN)
                .set('X-CSRF-Token', csrf)
                .type('form')
                .send({ _csrf: csrf });
        return `${method} ${path} → ${res.status}`;
      };
    expect(
      await Promise.all([
        send('get')('/logout'),
        send('put')('/logout'),
        send('patch')('/logout'),
        send('delete')('/logout'),
        send('post')('/attendee'),
        send('put')('/attendee'),
        send('patch')('/attendee'),
        send('delete')('/attendee'),
        send('post')('/'),
        send('put')('/'),
        send('post')('/pay/k3x9mm'),
        send('delete')('/pay/k3x9mm'),
        send('get')('/pay/said'),
        send('put')('/pay/said'),
        send('delete')('/pay/said'),
        send('get')('/pay/unsay'),
        send('patch')('/pay/unsay'),
      ]),
    ).toEqual([
      'get /logout → 403',
      'put /logout → 403',
      'patch /logout → 403',
      'delete /logout → 403',
      'post /attendee → 403',
      'put /attendee → 403',
      'patch /attendee → 403',
      'delete /attendee → 403',
      'post / → 403',
      'put / → 403',
      'post /pay/k3x9mm → 403',
      'delete /pay/k3x9mm → 403',
      'get /pay/said → 403',
      'put /pay/said → 403',
      'delete /pay/said → 403',
      'get /pay/unsay → 403',
      'patch /pay/unsay → 403',
    ]);
    // The ones that are theirs answer before the pages too.
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      200,
    );
    expect((await req.head('/host/attendee').set('Cookie', sid)).status).toBe(
      200,
    );
    expect((await req.get('/host').set('Cookie', sid)).status).toBe(303);
    expect((await req.get(PAY).set('Cookie', sid)).status).toBe(403);
    expect(reached).not.toHaveBeenCalled();
    // And nothing above signed them out.
    expect(sessionsIn(cache)).toHaveLength(1);
  });

  it('a hostile name is shown as text, and cannot reorder the page', async () => {
    const name = '<script>alert(1)</script>\u202Egnp.exe"><img src=x>';
    const { req, sid } = await asAttendee({
      meetup: {
        buildAuthUrl: (state: string) =>
          `https://secure.meetup.com/oauth2/authorize?state=${state}`,
        exchangeCode: vi.fn().mockResolvedValue({
          accessToken: 'meetup-access',
          refreshToken: 'meetup-refresh',
          expiresAt: Date.now() + 60 * 60 * 1000,
        }),
        fetchSelf: vi.fn().mockResolvedValue({ id: MEETUP_SELF.id, name }),
      },
    });
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert');
    expect(res.text).not.toContain('<img src=x>');
    expect(res.text).toContain(
      '<strong><bdi>&lt;script&gt;alert(1)&lt;/script&gt;\u202Egnp.exe&quot;&gt;&lt;img src=x&gt;</bdi></strong>',
    );
  });

  it.each(['0', '-1', '042', 'abc', '42; DROP', '4242\n', '9'.repeat(21), ''])(
    'a Meetup id of the wrong shape (%j) is never admitted, and admission is never asked',
    async (id) => {
      const { req, cache, attendees } = await attendeeApp({
        meetup: {
          buildAuthUrl: (state: string) =>
            `https://secure.meetup.com/oauth2/authorize?state=${state}`,
          exchangeCode: vi.fn().mockResolvedValue({
            accessToken: 'a',
            refreshToken: 'r',
            expiresAt: Date.now() + 60 * 60 * 1000,
          }),
          fetchSelf: vi.fn().mockResolvedValue({ id, name: 'Sample' }),
        },
      });
      const { done, sid } = await meetupSignIn(req, PAY);
      expect(done.status).toBe(403);
      expect(sid).toBeUndefined();
      expect(sessionsIn(cache)).toEqual([]);
      expect(attendees).not.toHaveBeenCalled();
    },
  );

  it('a stored attendee session without a real pay address is not a session', async () => {
    for (const payPath of ['/host/calendar', '//evil.example', 42]) {
      // eslint-disable-next-line no-await-in-loop
      const { req, sid, cache } = await asAttendee();
      for (const [key, raw] of cache.values) {
        if (key.startsWith('host-session-')) {
          cache.values.set(
            key,
            JSON.stringify({ ...(JSON.parse(raw) as object), payPath }),
          );
        }
      }
      expect(
        // eslint-disable-next-line no-await-in-loop
        (await req.get('/host/attendee').set('Cookie', sid)).status,
      ).toBe(302);
    }
  });

  it('a refused page reads as the host-only page and echoes nothing', async () => {
    const { req, sid } = await asAttendee();
    const res = await req.get('/host/history').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.text).toContain(
      'The host dashboard is for members who have hosted an event with us.',
    );
    expect(res.text).not.toContain('GET /history');
  });

  it('an attendee reaches nothing else, by any other method, with a valid CSRF token', async () => {
    const { req, sid, csrf } = await asAttendee({
      actionLimiter: new FixedWindowLimiter(1000, 60_000),
    });
    const paths = ECHOED;
    const got: string[] = [];
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      for (const path of paths) {
        // eslint-disable-next-line no-await-in-loop
        const res = await req[method](`/host${path}`)
          .set('Cookie', sid)
          .set('Origin', ORIGIN)
          .set('X-CSRF-Token', csrf)
          .type('form')
          .send({ _csrf: csrf });
        got.push(`${method} ${path} → ${res.status}`);
      }
    }
    // Theirs: the pay page's two buttons, as POSTs. Nothing else.
    const theirs = /^post \/pay\/(said|unsay) /;
    expect(got).toEqual(
      got.map((line) =>
        line.replace(/\d+$/, theirs.test(line) ? '200' : '403'),
      ),
    );
    expect(got.filter((line) => theirs.test(line)).length).toBeGreaterThan(1);
    expect(got).toHaveLength(4 * paths.length);
    // The control: the same requests reach the echo for a host.
    const host = await makeHostApp({ pages: echoPages });
    const hostSid = await signInWithMeetup(host.req);
    const ok = await host.req
      .post('/host/calendar')
      .set('Cookie', hostSid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfOf(host.cache) });
    expect(ok.text).toBe('POST /calendar');
  });

  it('POST /link/discord with a valid CSRF token answers 403, before any link is looked up', async () => {
    const members = vi.fn();
    const { req, sid, csrf } = await asAttendee({ members });
    const res = await req
      .post('/host/link/discord')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf });
    expect(res.status).toBe(403);
    expect(members).not.toHaveBeenCalled();
  });

  it('requests that ask for JSON or carry a query are refused the same way', async () => {
    const { req, sid } = await asAttendee();
    for (const path of [
      '/host/history?before=2026-01-01',
      '/host/calendar?view=list',
      '/host/wrapped?year=2026',
      '/host/attendee/',
      '/host/attendee/x',
      '/host/ATTENDEE',
      '/host/%61ttendee',
      '/host/attendee%2f..%2fcalendar',
      '/host//calendar',
      '/host/calendar/',
      '/host/%63alendar',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .get(path)
        .set('Cookie', sid)
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'fetch');
      expect(`${path} → ${res.status}`).toBe(`${path} → 403`);
      expect(res.text).not.toContain('GET /');
    }
  });

  it('a request post’s Dashboard button does not treat an attendee as that request’s host', async () => {
    const requestHost = vi.fn().mockResolvedValue(MEETUP_SELF.id);
    const { req, sid } = await asAttendee({ requestHost });
    const res = await req.get('/host/request-link/12').set('Cookie', sid);
    // The chooser everyone else gets, not a redirect to the host's page.
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in to see this event request.');
    expect(requestHost).not.toHaveBeenCalled();
  });

  it('the Verify callbacks link and verify nothing for an attendee, even with a start cookie made for their session', async () => {
    // Not reachable through the pages (the gate refuses the POST that makes
    // this cookie); built here with the server's own secret to prove the
    // callbacks refuse on the role alone.
    const members = vi.fn();
    const runVerify = vi.fn();
    const { req, sid, cache, resolve } = await asAttendee({
      members,
      runVerify,
    });
    const rawSid = decodeURIComponent(sid.split('=')[1]).split('.')[0];
    const tag = crypto
      .createHmac('sha256', SECRET)
      .update(`host-link:${rawSid}`)
      .digest('base64url')
      .slice(0, 22);
    const seal = (state: string, verifier: string) =>
      encodeURIComponent(
        sealOAuthCookie(
          { state, verifier, expiresAt: Date.now() + 60_000 },
          SECRET,
          HOST_OAUTH_DOMAIN,
        ),
      );
    resolve.mockClear();
    const linkState = `link.${'a'.repeat(32)}.${tag}`;
    const link = await req
      .get(`/host/auth/discord/callback?state=${linkState}&code=c`)
      .set('Cookie', `${sid}; host_oauth_discord=${seal(linkState, 'v')}`);
    expect(link.status).toBe(403);
    const verifyState = newHostState();
    const verify = await req
      .get(`/host/auth/meetup/complete?state=${verifyState}&code=m`)
      .set(
        'Cookie',
        `${sid}; host_oauth_meetup=${seal(verifyState, `verify.${tag}.${DISCORD_USER.id}.x`)}`,
      );
    expect(verify.status).toBe(403);
    expect(members).not.toHaveBeenCalled();
    expect(runVerify).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    // Still their session, still an attendee.
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'attendee', discordUserId: null }),
    ]);
  });

  it('can sign out, and the session is gone', async () => {
    const { req, sid, csrf, cache } = await asAttendee();
    const res = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host/login');
    expect(sessionsIn(cache)).toEqual([]);
    expect(
      locationOf(await req.get('/host/attendee').set('Cookie', sid)).pathname,
    ).toBe('/host/login');
  });

  it('sign-out still needs the CSRF token', async () => {
    const { req, sid, cache } = await asAttendee();
    const res = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .set('Origin', ORIGIN);
    expect(res.status).toBe(403);
    expect(sessionsIn(cache)).toHaveLength(1);
  });

  it('a stored session with a role nobody defined is not a session', async () => {
    const { req, sid, cache } = await asAttendee();
    for (const [key, raw] of cache.values) {
      if (key.startsWith('host-session-')) {
        cache.values.set(
          key,
          JSON.stringify({ ...(JSON.parse(raw) as object), role: 'staff' }),
        );
      }
    }
    expect(
      locationOf(await req.get('/host/attendee').set('Cookie', sid)).pathname,
    ).toBe('/host/login');
  });

  it('a host or member who opens the landing page is sent Home', async () => {
    const host = await makeHostApp({ pages: echoPages });
    const res = await host.req
      .get('/host/attendee')
      .set('Cookie', await signInWithMeetup(host.req));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host');
  });
});

describe('the attendee gate against the real route table', () => {
  it('refuses every registered host and member route to an attendee', async () => {
    const never = new Proxy<Record<string, unknown>>(
      {},
      { get: () => vi.fn().mockRejectedValue(new Error('not reached')) },
    );
    let table: express.Router | undefined;
    const { req, sid, csrf } = await asAttendee({
      pages: (router) => {
        table = router;
        registerPathPages(router, never as never);
        registerHostPages(router, {
          events: { fetchGroupEvents: vi.fn(), now: () => new Date() },
          requests: async () => never as never,
          announce: never as never,
        });
        registerCreatePages(router, never as never, ORIGIN);
        registerCohostPages(router, never as never);
        registerWrappedPage(router, never as never);
      },
    });
    const routes = (table?.stack ?? [])
      .map((layer) => (layer as unknown as { route?: Route }).route)
      .filter((route): route is Route => route !== undefined)
      .flatMap((route) =>
        Object.keys(route.methods)
          .filter((m) => m === 'get' || m === 'post')
          .map((method) => ({ method, path: route.path })),
      );
    // No registered route could answer for a pay address by accident.
    const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, '1');
    const statuses = await Promise.all(
      routes
        .filter(
          (r) =>
            !(r.method === 'get' && r.path === '/attendee') &&
            !(r.method === 'post' && r.path === '/logout') &&
            !(r.method === 'get' && r.path === '/'),
        )
        .map(async (r) => {
          const res =
            r.method === 'get'
              ? await req.get(`/host${concrete(r.path)}`).set('Cookie', sid)
              : await req
                  .post(`/host${concrete(r.path)}`)
                  .set('Cookie', sid)
                  .set('Origin', ORIGIN)
                  .type('form')
                  .send({ _csrf: csrf });
          return `${r.method.toUpperCase()} ${r.path} → ${res.status}`;
        }),
    );
    expect(statuses).toEqual(statuses.map((s) => s.replace(/\d+$/, '403')));
    // Every route but the three an attendee has: 33 registered today.
    expect(statuses).toHaveLength(routes.length - 3);
    expect(routes.length).toBeGreaterThanOrEqual(33);
  });
});

describe('the check-in switch, asked for the menu', () => {
  it('is not asked for an attendee, on the one kind of page they reach', async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const { req, sid, csrf } = await asAttendee({
      pages: (router) => {
        askCheckin(router, { features: { decide } });
        router.post('/pay/said', (_req, res) => {
          res.json(res.locals.checkinAsked);
        });
      },
    });
    const res = await req
      .post('/host/pay/said')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrf });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ on: false });
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('the 10-minute re-check', () => {
  const clocked = async (overrides: Partial<HostRouterDeps> = {}) => {
    let now = 0;
    const app = await asAttendee({ now: () => now, ...overrides });
    return {
      ...app,
      advance: (ms: number) => {
        now += ms;
      },
    };
  };
  const revoked = (cache: FakeCache) =>
    [...cache.values.keys()].filter((key) =>
      key.startsWith('host-user-valid-after-'),
    );

  it('keeps an attendee who is still not linked and still admitted, asking admission again', async () => {
    const { req, sid, cache, resolve, deps, advance, attendees } =
      await clocked();
    advance(TEN_MIN);
    resolve.mockClear();
    attendees.mockClear();
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith({ meetupMemberId: MEETUP_SELF.id });
    // For the same pay link they signed in from.
    expect(attendees).toHaveBeenCalledTimes(1);
    expect(attendees).toHaveBeenCalledWith(MEETUP_SELF.id, PAY);
    expect(revoked(cache)).toEqual([]);
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'attendee', roleCheckedAt: TEN_MIN }),
    ]);
    expect(deps.audit).not.toHaveBeenCalled();
    // Checked once per ten minutes, not on every request.
    resolve.mockClear();
    await req.get('/host/attendee').set('Cookie', sid);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('two people on one pay link, re-checked at the same moment, each get their own answer', async () => {
    const { req, sid, cache, deps, resolve, attendees, advance } =
      await clocked();
    // A second person signs in from the same pay link.
    const NIA = '5004';
    (
      deps.meetup as unknown as { fetchSelf: ReturnType<typeof vi.fn> }
    ).fetchSelf.mockResolvedValue({ id: NIA, name: 'Nia' });
    const second = await meetupSignIn(req, PAY);
    const niaSid = second.sid ?? '';
    expect(niaSid).not.toBe('');
    expect(
      sessionsIn(cache)
        .map((s) => s.userId)
        .sort(),
    ).toEqual([MEETUP_SELF.id, NIA].sort());
    advance(TEN_MIN);
    resolve.mockClear();
    attendees.mockClear();
    // Both asks are in the air together: neither answers until both have
    // been made (or, were they wrongly shared, until a moment has passed).
    let asked = 0;
    let both: () => void = () => undefined;
    const bothAsked = new Promise<void>((done) => {
      both = done;
    });
    attendees.mockImplementation(async (memberId: string) => {
      asked += 1;
      if (asked === 2) {
        both();
      }
      await Promise.race([
        bothAsked,
        new Promise((done) => {
          setTimeout(done, 200);
        }),
      ]);
      // Ann is still going. Nia changed her RSVP to no.
      return memberId === MEETUP_SELF.id;
    });
    const [ann, nia] = await Promise.all([
      req
        .get('/host/attendee')
        .set('Cookie', sid)
        .then((res) => res),
      req
        .get('/host/attendee')
        .set('Cookie', niaSid)
        .then((res) => res),
    ]);
    expect(ann.status).toBe(200);
    expect(nia.status).toBe(403);
    expect(setCookie(nia, 'host_sid')).toBe('host_sid=');
    expect(setCookie(ann, 'host_sid')).toBeUndefined();
    // Two separate asks, one per person, for the one address.
    expect(attendees.mock.calls.map((call) => call.join(' ')).sort()).toEqual(
      [`${MEETUP_SELF.id} ${PAY}`, `${NIA} ${PAY}`].sort(),
    );
    expect(resolve).toHaveBeenCalledTimes(2);
    // Only Nia's session ended.
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ userId: MEETUP_SELF.id, role: 'attendee' }),
    ]);
  });

  it('still keeps them to their own pages afterwards', async () => {
    const { req, sid, advance } = await clocked();
    advance(TEN_MIN);
    expect((await req.get('/host/calendar').set('Cookie', sid)).status).toBe(
      403,
    );
    expect((await req.get('/host').set('Cookie', sid)).status).toBe(303);
  });

  it.each(['blacklisted', 'not-a-host'] as const)(
    'keeps an attendee the check now refuses as %s',
    async (reason) => {
      const { req, sid, cache, resolve, advance } = await clocked();
      resolve.mockResolvedValue({ kind: 'refused', reason });
      advance(TEN_MIN);
      expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
        200,
      );
      expect(revoked(cache)).toEqual([]);
      expect(sessionsIn(cache)).toEqual([
        expect.objectContaining({ role: 'attendee' }),
      ]);
    },
  );

  it('upgrades an attendee who became a member', async () => {
    const { req, sid, cache, resolve, advance, deps } = await clocked();
    resolve.mockResolvedValue({ ...MEMBER, staffRoles: [] });
    advance(TEN_MIN);
    const res = await req.get('/host/wrapped').set('Cookie', sid);
    expect(res.text).toBe('GET /wrapped');
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({
        role: 'member',
        tier: 'regular',
        discordUserId: DISCORD_USER.id,
        userId: MEETUP_SELF.id,
      }),
    ]);
    // A member now: the member's list applies, not the attendee's.
    expect((await req.get('/host/calendar').set('Cookie', sid)).status).toBe(
      403,
    );
    expect((await req.get('/host').set('Cookie', sid)).status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deps.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: SIGN_IN,
        description: expect.stringContaining('member') as string,
      }),
    );
  });

  it('upgrades an attendee who became a host', async () => {
    const { req, sid, cache, resolve, advance } = await clocked();
    resolve.mockResolvedValue({ ...HOST, tier: 'promoted' });
    advance(TEN_MIN);
    const res = await req.get('/host/calendar').set('Cookie', sid);
    expect(res.text).toBe('GET /calendar');
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'host', tier: 'promoted' }),
    ]);
  });

  it('an upgraded attendee on the landing page is sent Home', async () => {
    const { req, sid, resolve, advance } = await clocked();
    resolve.mockResolvedValue(MEMBER);
    advance(TEN_MIN);
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/host');
  });

  it('an outage keeps the attendee session and answers 503', async () => {
    const { req, sid, cache, resolve, advance } = await clocked();
    resolve.mockRejectedValue(new Error('down'));
    advance(TEN_MIN);
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      503,
    );
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'attendee', roleCheckedAt: 0 }),
    ]);
  });

  it('ends the session when admission now says no (flag off, or off the testers list)', async () => {
    const { req, sid, cache, attendees, advance, deps } = await clocked();
    // Still theirs inside the ten minutes, whatever the flag says.
    attendees.mockResolvedValue(false);
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      200,
    );
    advance(TEN_MIN);
    const res = await req.get('/host/attendee').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(
      (res.headers['set-cookie'] as unknown as string[]).join('\n'),
    ).toMatch(/host_sid=; Path=\/host; .*Max-Age=0/);
    expect(sessionsIn(cache)).toEqual([]);
    // Gone for good, not just for that request.
    attendees.mockResolvedValue(true);
    expect(
      locationOf(await req.get('/host/attendee').set('Cookie', sid)).pathname,
    ).toBe('/host/login');
    // Only this session: nothing is posted, and no one else's is touched.
    expect(revoked(cache)).toEqual([]);
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it('an admission outage keeps the session and answers 503, then checks again', async () => {
    const { req, sid, cache, attendees, advance } = await clocked();
    attendees.mockRejectedValue(new Error('flags down'));
    advance(TEN_MIN);
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      503,
    );
    expect(sessionsIn(cache)).toEqual([
      expect.objectContaining({ role: 'attendee', roleCheckedAt: 0 }),
    ]);
    // Not marked as checked. For a few seconds the answer is the same
    // 503 without asking again, so an outage is not hammered...
    attendees.mockClear();
    attendees.mockResolvedValue(true);
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      503,
    );
    expect(attendees).not.toHaveBeenCalled();
    // ...and after that the next request asks again.
    advance(ADMISSION_BACKOFF_MS);
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      200,
    );
    expect(attendees).toHaveBeenCalledTimes(1);
  });

  it('requests that arrive together share one admission ask', async () => {
    const { req, sid, attendees, resolve, advance } = await clocked();
    attendees.mockClear();
    resolve.mockClear();
    let release: (admitted: boolean) => void = () => undefined;
    attendees.mockReturnValue(
      new Promise<boolean>((done) => {
        release = done;
      }),
    );
    advance(TEN_MIN);
    // then(): a request is only sent once something waits on it.
    const all = Array.from({ length: 5 }, () =>
      req
        .get('/host/attendee')
        .set('Cookie', sid)
        .then((res) => res),
    );
    await vi.waitFor(() => expect(attendees).toHaveBeenCalled());
    // Let the rest reach the gate while the first ask is still out.
    await new Promise((done) => {
      setTimeout(done, 50);
    });
    release(true);
    expect((await Promise.all(all)).map((res) => res.status)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(attendees).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('during an outage, requests together cost one ask, and none of them ends the session', async () => {
    const { req, sid, cache, attendees, advance } = await clocked();
    attendees.mockClear();
    attendees.mockRejectedValue(new Error('flags down'));
    advance(TEN_MIN);
    const statuses = (
      await Promise.all(
        Array.from({ length: 5 }, () =>
          req.get('/host/attendee').set('Cookie', sid),
        ),
      )
    ).map((res) => res.status);
    expect(statuses).toEqual([503, 503, 503, 503, 503]);
    expect(attendees).toHaveBeenCalledTimes(1);
    expect(sessionsIn(cache)).toHaveLength(1);
  });

  it('an attendee can sign out during an outage: sign-out skips the re-check', async () => {
    const { req, sid, cache, attendees, resolve, advance } = await clocked();
    attendees.mockClear();
    attendees.mockRejectedValue(new Error('flags down'));
    resolve.mockClear();
    advance(TEN_MIN);
    // Any page waits...
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      503,
    );
    const asks = attendees.mock.calls.length;
    // ...sign-out without its CSRF token is still refused...
    const forged = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({});
    expect(forged.status).toBe(403);
    expect(sessionsIn(cache)).toHaveLength(1);
    // ...and with it, it works, and asks nobody.
    const out = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfOf(cache) });
    expect(out.status).toBe(303);
    expect(out.headers.location).toBe('/host/login');
    expect(sessionsIn(cache)).toEqual([]);
    expect(attendees.mock.calls.length).toBe(asks);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('only sign-out skips it, and only for an attendee', async () => {
    const { req, sid, cache, attendees, advance } = await clocked();
    attendees.mockRejectedValue(new Error('flags down'));
    advance(TEN_MIN);
    for (const path of ['/pay/said', '/pay/unsay']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .post(`/host${path}`)
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrfOf(cache) });
      expect(res.status).toBe(503);
    }
    // A host's sign-out is re-checked as it always was.
    const resolve = vi.fn().mockResolvedValue(HOST);
    let clock = 0;
    const host = await makeHostApp({ resolve, now: () => clock });
    const hostSid = await signInWithMeetup(host.req);
    resolve.mockRejectedValue(new Error('discord down'));
    clock += TEN_MIN;
    const out = await host.req
      .post('/host/logout')
      .set('Cookie', hostSid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: csrfOf(host.cache) });
    expect(out.status).toBe(503);
  });

  it('an attendee who became a member or host is upgraded without asking admission', async () => {
    const { req, sid, resolve, attendees, advance } = await clocked();
    resolve.mockResolvedValue(MEMBER);
    attendees.mockClear();
    attendees.mockResolvedValue(false);
    advance(TEN_MIN);
    expect((await req.get('/host/wrapped').set('Cookie', sid)).status).toBe(
      200,
    );
    expect(attendees).not.toHaveBeenCalled();
  });

  it('a host re-check and an attendee re-check for the same person at the same moment do not share an answer', async () => {
    // One person, two sessions: an attendee session from last week, and a
    // host session since. Both come due together and the check now refuses.
    let now = 0;
    const resolve = vi.fn().mockResolvedValue(NOT_LINKED);
    const attendees = vi.fn().mockResolvedValue(true);
    const { req, cache } = await makeHostApp({
      now: () => now,
      resolve,
      attendees,
      pages: echoPages,
    });
    const attendee = (await meetupSignIn(req, PAY)).sid ?? '';
    resolve.mockResolvedValue(HOST);
    const host = (await meetupSignIn(req)).sid ?? '';
    expect(
      sessionsIn(cache)
        .map((s) => s.role)
        .sort(),
    ).toEqual(['attendee', 'host']);
    now = TEN_MIN;
    let release: (r: HostResolution) => void = () => undefined;
    resolve.mockReset();
    resolve.mockImplementation(
      () =>
        new Promise<HostResolution>((done) => {
          const earlier = release;
          release = (r) => {
            earlier(r);
            done(r);
          };
        }),
    );
    // The attendee's check is in flight first; the host's must not ride it.
    const asAttendeeNow = req.get('/host/attendee').set('Cookie', attendee);
    const first = asAttendeeNow.then((r) => r.status);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    const second = req
      .get('/host')
      .set('Cookie', host)
      .then((r) => r.status);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    release(NOT_LINKED);
    expect(await second).toBe(403);
    await first;
    // The host's refusal revoked every session of that person.
    expect(revoked(cache)).toEqual([`host-user-valid-after-${MEETUP_SELF.id}`]);
    now += 1;
    expect(
      locationOf(await req.get('/host').set('Cookie', host)).pathname,
    ).toBe('/host/login');
    expect(
      locationOf(await req.get('/host/attendee').set('Cookie', attendee))
        .pathname,
    ).toBe('/host/login');
  });

  it.each([
    ['host', HOST],
    ['member', MEMBER],
  ] as const)(
    'still revokes a %s the check refuses, and never turns them into an attendee',
    async (_role, admitted) => {
      let now = 0;
      const resolve = vi.fn().mockResolvedValue(admitted);
      const attendees = vi.fn().mockResolvedValue(true);
      const { req, cache, deps } = await makeHostApp({
        now: () => now,
        resolve,
        attendees,
        pages: echoPages,
      });
      // Signed in from a pay link, even.
      const { sid } = await meetupSignIn(req, PAY);
      expect(sid).toBeDefined();
      resolve.mockResolvedValue(NOT_LINKED);
      now = TEN_MIN;
      const res = await req.get('/host').set('Cookie', sid ?? '');
      expect(res.status).toBe(403);
      expect(sessionsIn(cache)).toEqual([]);
      expect(revoked(cache)).toEqual([
        `host-user-valid-after-${MEETUP_SELF.id}`,
      ]);
      expect(attendees).not.toHaveBeenCalled();
      await new Promise((r) => setImmediate(r));
      expect(deps.audit).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Host dashboard session ended' }),
      );
      expect(
        locationOf(await req.get('/host').set('Cookie', sid ?? '')).pathname,
      ).toBe('/host/login');
    },
  );
});
