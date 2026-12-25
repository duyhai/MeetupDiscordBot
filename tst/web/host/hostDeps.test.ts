import { describe, expect, it, afterEach, vi } from 'vitest';

import express from 'express';
import { PostgresWrappedBackfillRepository } from '../../../src/lib/repositories/postgresWrappedBackfillRepository.js';
import { PostgresWrappedEntryRepository } from '../../../src/lib/repositories/postgresWrappedEntryRepository.js';
import { productionFeatures } from '../../../src/lib/features/service.js';
import { PostgresBanRepository } from '../../../src/lib/repositories/postgresBanRepository.js';
import { PostgresCheckinRepository } from '../../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresEventFeeRepository } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { PostgresCohostRepository } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { PostgresSuspensionRepository } from '../../../src/lib/repositories/postgresSuspensionRepository.js';
import { PostgresHostingPathRepository } from '../../../src/lib/repositories/postgresHostingPathRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import { wrappedBuildLimiter } from '../../../src/lib/wrapped/cache.js';
import {
  cohostPageDeps,
  feeHostCannotSettle,
  hostPagesFromEnv,
  hostPublicPagesFromEnv,
  hostRouterFromEnv,
  pathPageDeps,
  productionDoubtTickDeps,
  wrappedPageDeps,
} from '../../../src/web/host/hostDeps.js';
import { clientFor, closeServers, listen } from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

const now = () => new Date('2026-12-01T18:00:00Z');
/** Routes behind the sign-in that an attendee is refused (see the sweep). */
const SWEPT_ROUTES = 57;

afterEach(closeServers);
afterEach(() => vi.restoreAllMocks());

async function mount(env: Record<string, string | undefined>) {
  const app = express();
  // As on Heroku: the router marks HTTPS, so no 308 to the origin.
  app.set('trust proxy', 1);
  app.use('/host', hostRouterFromEnv(env));
  return clientFor(await listen(app));
}

describe('hostRouterFromEnv', () => {
  it('without a session secret, every path is the not-set-up page', async () => {
    const req = await mount({});
    const res = await req.get('/host/login');
    expect(res.status).toBe(503);
    expect(res.text).toContain('The host dashboard is not set up yet.');
    expect(res.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
  });

  it('the pay page is mounted outside the sign-in gate, on the fee store', async () => {
    const feeBySlug = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(PostgresEventFeeRepository, 'instance').mockResolvedValue({
      feeBySlug,
    } as unknown as PostgresEventFeeRepository);
    const req = await mount({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
    const res = await req
      .get('/host/pay/k3x9mm')
      .set('X-Forwarded-Proto', 'https');
    // The pay page's own answer, not a redirect to the sign-in page.
    expect(res.status).toBe(404);
    expect(res.text).toContain('No pay page here');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(feeBySlug).toHaveBeenCalledWith('k3x9mm');
    // Everything else is still behind the gate.
    const gated = await req
      .get('/host/calendar')
      .set('X-Forwarded-Proto', 'https');
    expect(gated.status).toBe(302);
  });

  it('with a secret, the login page offers both providers', async () => {
    const req = await mount({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
    const res = await req.get('/host/login').set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in with Meetup');
  });

  it('the Discord start uses the host redirect URI', async () => {
    const req = await mount({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
    const res = await req
      .get('/host/auth/discord/start')
      .set('X-Forwarded-Proto', 'https');
    const location = new URL(String(res.headers.location));
    expect(location.hostname).toBe('discord.com');
    expect(location.searchParams.get('redirect_uri')).toMatch(
      /\/host\/auth\/discord\/callback$/,
    );
  });
});

// The page's own tests pass these stores in by hand, so only this holds the
// production wiring to them: left out, every past year (Postgres only) was
// built live on each visit and spent the member's hourly slot.
describe('wrappedPageDeps (the production wiring of /host/wrapped)', () => {
  it("reads the durable Wrapped store and the backfill queue, with the Discord command's hourly slot", async () => {
    const entries = {} as PostgresWrappedEntryRepository;
    const queue = {} as PostgresWrappedBackfillRepository;
    vi.spyOn(PostgresWrappedEntryRepository, 'instance').mockResolvedValue(
      entries,
    );
    vi.spyOn(PostgresWrappedBackfillRepository, 'instance').mockResolvedValue(
      queue,
    );

    const deps = wrappedPageDeps();

    expect(await deps.entries()).toBe(entries);
    expect(await deps.queue()).toBe(queue);
    expect(deps.limiter).toBe(wrappedBuildLimiter);
  });
});

describe('pathPageDeps (the production wiring of /host/path)', () => {
  it('reads the shared flags, the snapshot and the quiz table', async () => {
    const quiz = {} as PostgresHostingPathRepository;
    vi.spyOn(PostgresHostingPathRepository, 'instance').mockResolvedValue(quiz);
    const snapshot = vi.spyOn(PostgresSnapshotRepository, 'instance');
    snapshot.mockResolvedValue({
      isReady: async () => true,
      memberEvents: async () => [
        { title: 'Hike' },
        { title: 'CANCELED: Hike' },
      ],
    } as unknown as PostgresSnapshotRepository);

    const deps = pathPageDeps(
      cohostPageDeps({ fetchGroupEvents: async () => [], now }),
    );

    // The one service the Features page tells to forget.
    expect(deps.features).toBe(productionFeatures());
    expect(await deps.quiz()).toBe(quiz);
    expect(await deps.attended('4242')).toBe(1);

    snapshot.mockRejectedValue(new Error('db down'));
    await expect(deps.attended('4242')).rejects.toThrow('db down');
  });
});

describe('cohostPageDeps (the production wiring of co-hosting)', () => {
  it('reads the upcoming events, the snapshot, the quiz, suspensions and bans', async () => {
    const store = {
      openings: async () => new Map(),
      forEvents: async () => [],
      forMember: async () => [],
    } as unknown as PostgresCohostRepository;
    vi.spyOn(PostgresCohostRepository, 'instance').mockResolvedValue(store);
    vi.spyOn(PostgresHostingPathRepository, 'instance').mockResolvedValue({
      hasPassed: async () => true,
    } as unknown as PostgresHostingPathRepository);
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady: async () => true,
      memberEvents: async () => [{ title: 'Hike' }],
      hostedTitles: async () => [
        { memberId: '4242', title: 'Hike' },
        { memberId: '4242', title: 'CANCELED: Hike' },
      ],
    } as unknown as PostgresSnapshotRepository);
    const suspensions = vi.spyOn(PostgresSuspensionRepository, 'instance');
    suspensions.mockResolvedValue({
      listByMemberId: async () => [],
    } as unknown as PostgresSuspensionRepository);
    vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      isBanned: async () => true,
    } as unknown as PostgresBanRepository);
    const fetchGroupEvents = vi.fn().mockResolvedValue([]);

    const deps = cohostPageDeps({ fetchGroupEvents, now });

    expect(await deps.store()).toBe(store);
    await deps.upcoming();
    expect(fetchGroupEvents).toHaveBeenCalledWith({ status: ['ACTIVE'] });
    expect(await deps.attended('4242')).toBe(1);
    expect(await deps.hostedCounts(['4242', '9'])).toEqual(
      new Map([
        ['4242', 1],
        ['9', 0],
      ]),
    );
    expect(await deps.facts('4242', false)).toEqual({
      isHost: false,
      attended: 1,
      quizPassed: true,
      suspended: false,
      banned: true,
    });
    expect(await pathPageDeps(deps).openEvents()).toBe(0);
    expect(await pathPageDeps(deps).cohosting('4242')).toEqual([]);
    expect(deps.hosts.requestUrl('7')).toMatch(
      /^https?:\/\/[^/]+\/host\/path\/cohost\/request\?id=7$/,
    );
    vi.stubEnv('COHOST_WRITE_EVENTS', '');
    expect(deps.hosts.writesAllowed('1')).toBe(false);
    vi.unstubAllEnvs();

    suspensions.mockRejectedValue(new Error('db down'));
    expect((await deps.facts('4242', false)).suspended).toBeUndefined();
  });
});

// The pages' own tests register them by hand, so only this holds production
// to the order and the card: the path first, and Home given its card.
describe('hostPagesFromEnv (the pages production registers)', () => {
  it('a member in the audience gets the menu item and card on Home, and the path page', async () => {
    vi.spyOn(productionFeatures(), 'enabled').mockResolvedValue(true);
    vi.spyOn(PostgresHostingPathRepository, 'instance').mockResolvedValue({
      hasPassed: async () => false,
    } as unknown as PostgresHostingPathRepository);
    vi.spyOn(PostgresSnapshotRepository, 'instance').mockResolvedValue({
      isReady: async () => true,
      memberEvents: async () => [{ title: 'Hike' }, { title: 'Picnic' }],
    } as unknown as PostgresSnapshotRepository);
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue({
        kind: 'member',
        meetupMemberId: '4242',
        discordUserId: DISCORD_USER.id,
        staffRoles: [],
      }),
      pages: hostPagesFromEnv({}),
    });
    const sid = await signInWithDiscord(req);

    const home = await req.get('/host').set('Cookie', sid);
    expect(home.status).toBe(200);
    expect(home.text).toMatch(
      /<a href="\/host\/path"><svg[^]*?<\/svg>Become a host<\/a>/,
    );
    expect(home.text).toContain('<h2>Become a host</h2>');
    expect(home.text).toContain('2 of 3');

    const path = await req.get('/host/path').set('Cookie', sid);
    expect(path.status).toBe(200);
    expect(path.text).toContain('<h1>Become a host</h1>');
  });

  it('the fee pages are registered, on the event-fees flag and the fee store', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockResolvedValue(true);
    const deleteHandles = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(PostgresEventFeeRepository, 'instance').mockResolvedValue({
      deleteHandles,
    } as unknown as PostgresEventFeeRepository);
    const { req, cache } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      pages: hostPagesFromEnv({}),
    });
    const sid = await signInWithDiscord(req);
    const raw = [...cache.values.entries()].find(([key]) =>
      key.startsWith('host-session-'),
    )?.[1];
    const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
    const post = () =>
      req
        .post('/host/fee/handles/delete')
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrfToken });

    const inside = await post();
    expect(inside.status).toBe(303);
    expect(inside.headers.location).toBe('/host');
    expect(deleteHandles).toHaveBeenCalledWith('4242');
    expect(enabled).toHaveBeenCalledWith('event-fees', {
      meetupMemberId: '4242',
      leadership: false,
    });

    enabled.mockResolvedValue(false);
    expect((await post()).status).toBe(404);
    expect(deleteHandles).toHaveBeenCalledTimes(1);
  });

  it('My payment details is registered, on the switch and the fee store, and in the menu', async () => {
    const decide = vi
      .spyOn(productionFeatures(), 'decide')
      .mockImplementation(async (key) => key === 'event-fees');
    const handlesOf = vi.fn().mockResolvedValue({ venmo: 'sample-dee' });
    const store = { handlesOf } as unknown as PostgresEventFeeRepository;
    const instance = vi
      .spyOn(PostgresEventFeeRepository, 'instance')
      .mockResolvedValue(store);
    vi.spyOn(PostgresEventFeeRepository, 'withoutSchema').mockReturnValue(
      store,
    );
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      pages: hostPagesFromEnv({}),
    });
    const sid = await signInWithDiscord(req);
    const page = await req.get('/host/payment-details').set('Cookie', sid);
    expect(page.status).toBe(200);
    expect(page.text).toContain('value="@sample-dee"');
    expect(page.text).toMatch(
      /<a class="item" href="\/host\/payment-details" aria-current="page"/,
    );
    expect(handlesOf).toHaveBeenCalledWith('4242');
    decide.mockResolvedValue(false);
    const off = await req.get('/host/payment-details').set('Cookie', sid);
    expect(off.text).toContain('Event fees are off for you right now');
    // Something is saved, so the way to delete it stays in the menu.
    expect(off.text).toContain('class="item" href="/host/payment-details"');
    handlesOf.mockResolvedValue({});
    instance.mockClear();
    handlesOf.mockClear();
    const none = await req.get('/host/path/guide').set('Cookie', sid);
    expect(none.text).not.toContain('/host/payment-details');
    // The menu makes no tables, and its read has a limit.
    expect(instance).not.toHaveBeenCalled();
    expect(handlesOf.mock.calls).toEqual([['4242', { timeoutMs: 500 }]]);
  });

  it('an attendee is refused every route production registers, but their own', async () => {
    type Route = { path: string; methods: Record<string, boolean> };
    const instance = vi.spyOn(PostgresEventFeeRepository, 'instance');
    const checkin = vi.spyOn(PostgresCheckinRepository, 'instance');
    const enabled = vi.spyOn(productionFeatures(), 'enabled');
    const decide = vi.spyOn(productionFeatures(), 'decide');
    let table: express.Router | undefined;
    const { req, cache } = await makeHostApp({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees: async () => true,
      pages: (router) => {
        table = router;
        hostPagesFromEnv({})(router);
      },
    });
    const pay = '/host/pay/k3x9mm';
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(pay)}`,
    );
    const state =
      new URL(start.headers.location).searchParams.get('state') ?? '';
    const cookies = ((start.headers['set-cookie'] ?? []) as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const done = await req
      .get(`/host/auth/meetup/complete?state=${state}&code=m`)
      .set('Cookie', cookies);
    const sid =
      ((done.headers['set-cookie'] ?? []) as unknown as string[])
        .find((c) => c.startsWith('host_sid='))
        ?.split(';')[0] ?? '';
    const raw = [...cache.values.entries()].find(([key]) =>
      key.startsWith('host-session-'),
    )?.[1];
    const { csrfToken, role } = JSON.parse(raw ?? '{}') as {
      csrfToken: string;
      role: string;
    };
    expect(role).toBe('attendee');

    const routes = (table?.stack ?? [])
      .map((layer) => (layer as unknown as { route?: Route }).route)
      .filter((route): route is Route => route !== undefined)
      .flatMap((route) =>
        Object.keys(route.methods)
          .filter((m) => m === 'get' || m === 'post')
          .map((method) => `${method.toUpperCase()} ${route.path}`),
      );
    const theirs = [
      'GET /',
      'GET /attendee',
      'POST /logout',
      'POST /pay/said',
      'POST /pay/unsay',
    ];
    expect(routes).toEqual(expect.arrayContaining(theirs));
    const others = routes.filter((route) => !theirs.includes(route));
    const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, '1');
    const statuses: string[] = [];
    for (const route of others) {
      const [method, path] = route.split(' ');
      const res =
        method === 'GET'
          ? // eslint-disable-next-line no-await-in-loop
            await req.get(`/host${concrete(path)}`).set('Cookie', sid)
          : // eslint-disable-next-line no-await-in-loop
            await req
              .post(`/host${concrete(path)}`)
              .set('Cookie', sid)
              .set('Origin', ORIGIN)
              .type('form')
              .send({ _csrf: csrfToken });
      statuses.push(`${route} → ${res.status}`);
    }
    expect(statuses).toEqual(others.map((route) => `${route} → 403`));
    // Refused at the gate: no page's flag or store was asked for any of them.
    expect(instance).not.toHaveBeenCalled();
    expect(checkin).not.toHaveBeenCalled();
    expect(enabled).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    // The pages PR 212 and 216 added are among them, and the fee pages.
    expect(others).toEqual(
      expect.arrayContaining([
        'GET /fee',
        'POST /fee',
        'POST /fee/remove',
        'GET /fee/tell',
        'POST /fee/handles/delete',
        'GET /leaderboard',
        'GET /leaderboard/hosts',
        'GET /recheck',
        'GET /checkin-reminders',
        'POST /checkin-reminders',
        // Host check-in: the page, its three actions and a member's photo.
        'GET /events/:eventId/checkin',
        'POST /events/:eventId/checkin/mark',
        'POST /events/:eventId/checkin/note',
        'POST /events/:eventId/checkin/finish',
        'GET /events/:eventId/checkin/photo/:memberId',
      ]),
    );
    // Every route registered today, counted: a route added later is swept
    // too, and a drop in this number is a page that stopped registering.
    expect(others.length).toBe(SWEPT_ROUTES);
  });

  it('the job that sends check-in notes later runs at every stage but Off', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'enabled')
      .mockImplementation(async (_key, viewer) => viewer.leadership === true);
    // On for leadership only: it runs.
    expect(await productionDoubtTickDeps().active()).toBe(true);
    expect(enabled).toHaveBeenCalledWith('check-in', {
      meetupMemberId: '',
      leadership: true,
    });
    enabled.mockResolvedValue(false);
    expect(await productionDoubtTickDeps().active()).toBe(false);
  });

  it('check-in is registered in production, and with its flag Off a host gets the unknown-path 404 and no store is opened', async () => {
    const enabled = vi
      .spyOn(productionFeatures(), 'decide')
      .mockResolvedValue(false);
    const checkin = vi.spyOn(PostgresCheckinRepository, 'instance');
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      pages: hostPagesFromEnv({}),
    });
    const sid = await signInWithDiscord(req);
    const unknown = await req.get('/host/no-such-page').set('Cookie', sid);
    const strip = (text: string) =>
      text
        .replace(/nonce="[^"]*"/g, 'nonce')
        .replace(/no-such-page|events\/[a-z0-9/]*/g, 'path');
    for (const path of [
      '/host/events/900/checkin',
      '/host/events/900/checkin/photo/1001',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path).set('Cookie', sid);
      expect(res.status).toBe(404);
      expect(strip(res.text)).toBe(strip(unknown.text));
    }
    expect(enabled).toHaveBeenCalledWith('check-in', {
      meetupMemberId: '4242',
      leadership: false,
    });
    expect(checkin).not.toHaveBeenCalled();
  });

  it("the pay page's two buttons are registered, on the fee store", async () => {
    const feeBySlug = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(PostgresEventFeeRepository, 'instance').mockResolvedValue({
      feeBySlug,
    } as unknown as PostgresEventFeeRepository);
    const { req, cache } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      pages: hostPagesFromEnv({}),
    });
    const sid = await signInWithDiscord(req);
    const raw = [...cache.values.entries()].find(([key]) =>
      key.startsWith('host-session-'),
    )?.[1];
    const { csrfToken } = JSON.parse(raw ?? '{}') as { csrfToken: string };
    for (const path of ['said', 'unsay']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req
        .post(`/host/pay/${path}`)
        .set('Cookie', sid)
        .set('Origin', ORIGIN)
        .type('form')
        .send({ _csrf: csrfToken, slug: 'k3x9mm', method: 'venmo' });
      expect(res.status).toBe(404);
    }
    expect(feeBySlug).toHaveBeenCalledTimes(2);
    expect(feeBySlug).toHaveBeenCalledWith('k3x9mm');
  });

  it("whether a fee's host can settle it: one look-up shared while it runs, none kept, 4.5 seconds at most", async () => {
    const isBanned = vi.fn().mockResolvedValue(true);
    vi.spyOn(PostgresBanRepository, 'withoutSchema').mockReturnValue({
      isBanned,
    } as unknown as PostgresBanRepository);
    const both = [feeHostCannotSettle('7001'), feeHostCannotSettle('7001')];
    expect(await Promise.all(both)).toEqual([true, true]);
    expect(isBanned).toHaveBeenCalledTimes(1);
    expect(isBanned).toHaveBeenCalledWith(
      { meetupIds: ['7001'], discordIds: [] },
      { timeoutMs: 2_000 },
    );
    isBanned.mockResolvedValue(false);
    expect(await feeHostCannotSettle('7001')).toBe(false);
    // Another host's answer is their own.
    isBanned.mockImplementation(
      async ({ meetupIds }: { meetupIds: string[] }) => meetupIds[0] === '7002',
    );
    expect(
      await Promise.all(['7001', '7002'].map((id) => feeHostCannotSettle(id))),
    ).toEqual([false, true]);
    isBanned.mockRejectedValue(new Error('postgres down'));
    await expect(feeHostCannotSettle('7001')).rejects.toThrow('postgres down');
    vi.useFakeTimers();
    try {
      isBanned.mockReturnValue(new Promise(() => undefined));
      const slow = expect(feeHostCannotSettle('7001')).rejects.toThrow(
        '4500 ms',
      );
      await vi.advanceTimersByTimeAsync(4_500);
      await slow;
    } finally {
      vi.useRealTimers();
    }
    isBanned.mockResolvedValue(false);
    expect(await feeHostCannotSettle('7001')).toBe(false);
  });

  it('the pay page has ONE page-view limit in production, by the public address and by the gated one together', async () => {
    vi.spyOn(productionFeatures(), 'enabled').mockResolvedValue(true);
    vi.spyOn(productionFeatures(), 'decide').mockResolvedValue(true);
    vi.spyOn(PostgresEventFeeRepository, 'instance').mockResolvedValue({
      feeBySlug: async () => undefined,
    } as unknown as PostgresEventFeeRepository);
    let now = 1_000;
    const resolve = vi.fn().mockResolvedValue({
      ...HOST,
      staffRoles: ['leadership'],
    });
    const { req } = await makeHostApp({
      resolve,
      pages: hostPagesFromEnv({}),
      publicPages: hostPublicPagesFromEnv(),
      now: () => now,
    });
    const sid = await signInWithDiscord(req);
    const PAY = '/host/pay/k3x9mm';
    const GATED = `/host/recheck?next=${encodeURIComponent(PAY)}`;
    const get = (path: string) => req.get(path).set('Cookie', sid);
    // 59 views at the public address.
    for (let i = 0; i < 59; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect((await get(PAY)).status).toBe(404);
    }
    // The role check goes down: the gated address answers with the pay
    // page in place. The 60th view is the last one this minute, by either
    // address.
    now += 10 * 60 * 1000;
    resolve.mockRejectedValue(new Error('discord down'));
    expect((await get(GATED)).status).toBe(404);
    expect((await get(GATED)).status).toBe(429);
    expect((await get(PAY)).status).toBe(429);
  });
});
