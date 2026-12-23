import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { registerCohostPages } from '../../../src/web/host/cohostPages.js';
import { registerCreatePages } from '../../../src/web/host/createPage.js';
import { hostLayout } from '../../../src/web/host/hostLayout.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import { registerPathPages } from '../../../src/web/host/pathPage.js';
import { registerWrappedPage } from '../../../src/web/host/wrappedPage.js';
import { MEMBER_PATHS } from '../../../src/web/host/hostRouter.js';
import { HostSession } from '../../../src/web/host/hostSession.js';
import { html } from '../../../src/web/html.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostApp,
  signInWithDiscord,
  signInWithMeetup,
  startMeetup,
} from './hostHarness.js';

afterEach(closeServers);

/** One registered route of an Express router, as its stack lists it. */
interface Route {
  path: string;
  methods: Record<string, boolean>;
}

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
};

/** Every host page as an echo, so the matrix tests the gate, not the pages. */
const echoPages = (router: import('express').Router) => {
  const echo = (path: string) => {
    router.get(path, (_req, res) => {
      res.type('text').send(`GET ${path}`);
    });
    router.post(path, (_req, res) => {
      res.type('text').send(`POST ${path}`);
    });
  };
  ['/', '/wrapped', '/calendar', '/history', '/create'].forEach(echo);
  echo('/events/1/announce');
};

const GETS = ['/', '/wrapped', '/calendar', '/history', '/create'];
const POSTS = ['/link/discord', '/verify/finish', '/events/1/announce'];

async function csrfOf(cache: { values: Map<string, string> }) {
  for (const [key, raw] of cache.values) {
    if (key.startsWith('host-session-')) {
      return (JSON.parse(raw) as { csrfToken: string }).csrfToken;
    }
  }
  throw new Error('no session');
}

describe('a linked member who is not a host', () => {
  it('signs in with Discord and gets a member session', async () => {
    const { req, cache } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      pages: echoPages,
    });
    await signInWithDiscord(req);
    const stored = [...cache.values.entries()].find(([k]) =>
      k.startsWith('host-session-'),
    );
    expect(JSON.parse(stored?.[1] ?? '{}')).toMatchObject({
      userId: '4242',
      discordUserId: DISCORD_USER.id,
      tier: 'regular',
      role: 'member',
      via: 'discord',
    });
  });

  it('reaches home and Wrapped, and nothing else', async () => {
    const { req, cache } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      pages: echoPages,
    });
    const sid = await signInWithMeetup(req);
    const csrf = await csrfOf(cache);
    const got: Record<string, number> = {};
    await Promise.all([
      ...GETS.map(async (path) => {
        got[`GET ${path}`] = (
          await req.get(`/host${path}`).set('Cookie', sid)
        ).status;
      }),
      ...POSTS.map(async (path) => {
        got[`POST ${path}`] = (
          await req
            .post(`/host${path}`)
            .set('Cookie', sid)
            .set('Origin', ORIGIN)
            .type('form')
            .send({ _csrf: csrf })
        ).status;
      }),
    ]);
    expect(got).toEqual({
      'GET /': 200,
      'GET /wrapped': 200,
      'GET /calendar': 403,
      'GET /history': 403,
      'GET /create': 403,
      // The refresh flow is a member's too (the home page offers it): past
      // the gate, these answer as they do for a host of this harness (no
      // members store: 404; no verify runner: 303 home).
      'POST /link/discord': 404,
      'POST /verify/finish': 303,
      'POST /events/1/announce': 403,
    });
    expect(MEMBER_PATHS).toEqual([
      '/',
      '/path',
      '/path/cohost',
      '/path/cohost/volunteer',
      '/path/cohost/request',
      '/path/cohost/withdraw',
      '/path/cohost/comment',
      '/path/cohost/step-down',
      '/path/feedback',
      '/path/guide',
      '/path/quiz',
      '/path/quiz/results',
      '/wrapped',
      '/link/discord',
      '/verify/finish',
      '/logout',
      '/pay/said',
      '/pay/unsay',
      '/recheck',
    ]);
  });

  it('a refused host route reads as the existing host-only page', async () => {
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      pages: echoPages,
    });
    const sid = await signInWithDiscord(req);
    const res = await req.get('/host/history').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.text).toContain(
      'The host dashboard is for members who have hosted an event with us.',
    );
  });

  it('can sign out', async () => {
    const { req, cache } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      pages: echoPages,
    });
    const sid = await signInWithDiscord(req);
    const res = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: await csrfOf(cache) });
    expect(res.status).toBe(303);
  });

  it('sees Home and Wrapped in the nav, hosts see Calendar and My history too', async () => {
    const page = (router: import('express').Router) => {
      router.get('/', (_req, res) => {
        const { session, nonce } = res.locals as {
          session: HostSession;
          nonce: string;
        };
        res.type('html').send(
          hostLayout({
            title: 'T',
            nonce,
            user: session,
            current: 'home',
            body: html`<p>x</p>`,
          }),
        );
      });
    };
    const member = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
      pages: page,
    });
    const asMember = await member.req
      .get('/host')
      .set('Cookie', await signInWithDiscord(member.req));
    expect(asMember.text).toContain('href="/host/wrapped"');
    expect(asMember.text).not.toContain('href="/host/calendar"');
    const host = await makeHostApp({ pages: page });
    const asHost = await host.req
      .get('/host')
      .set('Cookie', await signInWithDiscord(host.req));
    expect(asHost.text).toContain('href="/host/wrapped"');
    expect(asHost.text).toContain('href="/host/calendar"');
    expect(asHost.text).toContain('href="/host/history"');
  });
});

describe('an unlinked Meetup sign-in who is not a host', () => {
  it('is refused with a nudge to link in Discord, and no session', async () => {
    const { req } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
    });
    const { state, cookie } = await startMeetup(req);
    const res = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.text).toContain('not linked to Discord yet');
    expect(res.text).toContain('Verify');
    expect(res.text).not.toContain('Sign in with Meetup instead');
    expect(res.headers['set-cookie'] ?? []).not.toContainEqual(
      expect.stringContaining('host_sid='),
    );
  });
});

describe('the member gate against the real route table', () => {
  it('refuses every registered host route to a member, and only those', async () => {
    // The real page modules, with deps that are never reached: the gate
    // answers first. A new host route registered later lands here.
    const never = new Proxy<Record<string, unknown>>(
      {},
      {
        get: () => vi.fn().mockRejectedValue(new Error('not reached')),
      },
    );
    let table: express.Router | undefined;
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(MEMBER),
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
    // The gate sees the path with its params filled in.
    const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, '1');
    expect(
      routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort(),
    ).toEqual(
      [
        'GET /',
        'GET /attendee',
        'GET /calendar',
        'GET /create',
        'GET /events/:eventId/announce',
        'GET /events/:eventId/recreate',
        'GET /history',
        'GET /path',
        'GET /path/cohost',
        'GET /path/cohost/request',
        'GET /path/guide',
        'GET /path/quiz',
        'GET /path/quiz/results',
        'GET /requests/:id',
        'GET /wrapped',
        'POST /cohost/accept',
        'POST /cohost/confirm',
        'POST /cohost/decline',
        'POST /cohost/remove',
        'POST /cohost/retry',
        'POST /create',
        'POST /events/:eventId/announce',
        'POST /events/:eventId/announce/cancel',
        'POST /events/:eventId/cohosts',
        'POST /events/:eventId/recreate',
        'POST /link/discord',
        'POST /logout',
        'POST /path/cohost/comment',
        'POST /path/cohost/step-down',
        'POST /path/cohost/volunteer',
        'POST /path/cohost/withdraw',
        'POST /path/quiz',
        'POST /verify/finish',
      ].sort(),
    );
    const sid = await signInWithDiscord(req);
    const statuses = await Promise.all(
      routes
        .filter((r) => !MEMBER_PATHS.includes(r.path))
        .map(async (r) => {
          const res =
            r.method === 'get'
              ? await req.get(`/host${concrete(r.path)}`).set('Cookie', sid)
              : await req
                  .post(`/host${concrete(r.path)}`)
                  .set('Cookie', sid)
                  .set('Origin', ORIGIN);
          return `${r.method.toUpperCase()} ${r.path} → ${res.status}`;
        }),
    );
    expect(statuses).toEqual(statuses.map((s) => s.replace(/\d+$/, '403')));
    // 16 host routes, and the attendee landing page.
    expect(statuses).toHaveLength(17);
  });
});

it('the brand is the group, not the host dashboard', () => {
  const page = hostLayout({ title: 'T', nonce: 'n', body: html`<p>x</p>` });
  expect(page).toContain('<strong class="brand">1.5 Gen Asians</strong>');
});

describe('a host', () => {
  it('still has a host role and every host route', async () => {
    const { req, cache } = await makeHostApp({ pages: echoPages });
    const sid = await signInWithDiscord(req);
    expect([...cache.values.values()].join('\n')).toContain('"role":"host"');
    expect(HOST.kind).toBe('host');
    const statuses = await Promise.all(
      GETS.map(
        async (path) =>
          (await req.get(`/host${path}`).set('Cookie', sid)).status,
      ),
    );
    expect(statuses).toEqual(GETS.map(() => 200));
  });
});
