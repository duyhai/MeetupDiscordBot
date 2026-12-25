import express from 'express';
import { ClientError } from 'graphql-request';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventSummary } from '../../../src/lib/client/meetup/types.js';
import { MemberRecord } from '../../../src/lib/repositories/types.js';
import {
  CachedWrapped,
  buildingKey,
  createBuildLimiter,
  readWrapped,
  wrappedCacheKey,
  writeWrapped,
  WRAPPED_STATS_VERSION,
} from '../../../src/lib/wrapped/cache.js';
import { createHostRouter } from '../../../src/web/host/hostRouter.js';
import { STYLE } from '../../../src/web/pages.js';
import {
  WrappedPageDeps,
  registerWrappedPage,
  wrappedDay,
  wrappedYear,
  yearList,
} from '../../../src/web/host/wrappedPage.js';
import { clientFor, listen } from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  HOST,
  ORIGIN,
  closeServers,
  makeHostDeps,
  signInWithDiscord,
  signInWithMeetup,
} from './hostHarness.js';
import { FakeCache } from '../fakeCache.js';
import { NotThere } from '../../../src/lib/noShows/attendance.js';
import { snapshotWrapped } from '../../../src/lib/snapshot/wrapped.js';
import { FakeSnapshotReader } from '../../lib/snapshot/fakes.js';
import { NEXT_TICK_KEY } from '../../../src/lib/wrapped/queue.js';
import {
  FakeBackfillStore,
  FakeEntryStore,
} from '../../lib/wrapped/backfillFakes.js';

// The no-show switch as it ships: Off.
vi.mock(
  '../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  async () => (await import('../../fixtures/flagsOff.js')).flagsOff(),
);

afterEach(closeServers);

const ME = HOST.kind === 'host' ? HOST.meetupMemberId : '';
const USER = DISCORD_USER.id;
// 2026-12-10, 12:00 Pacific.
const NOW = new Date('2026-12-10T20:00:00Z');
const GROUP = '7595882';

function ev(id: string, iso: string, title = `Event ${id}`): EventSummary {
  return {
    id,
    title,
    dateTime: iso,
    eventUrl: `https://www.meetup.com/e/${id}/`,
  };
}

const page = <T>(nodes: T[]) => ({
  pageInfo: {
    hasNextPage: false,
    hasPreviousPage: false,
    startCursor: null as string | null,
    endCursor: null as string | null,
  },
  totalCount: nodes.length,
  edges: nodes.map((node) => ({ node })),
});

const GHOST = { id: 'ghost-7', name: 'Ghost Person' };
const LINKED = { id: 'lk1', name: 'Linked Meetup Name' };
const GONE = { id: 'lk2', name: 'Gone Meetup Name' };

function fakeMeetup({
  meetupId = ME,
  events = [
    ev('1', '2024-03-02T10:00:00-08:00', 'Saturday Hike <b>'),
    ev('2', '2026-05-10T19:00:00-07:00', 'Trivia Night'),
    ev('3', '2026-06-14T19:00:00-07:00', 'Hot Pot Dinner'),
  ],
  until = Promise.resolve(),
  rsvpsError,
}: {
  meetupId?: string;
  events?: EventSummary[];
  /** The history read answers once this settles. */
  until?: Promise<void>;
  rsvpsError?: Error;
} = {}) {
  return {
    getSelfPastRsvpEvents: vi.fn(async () => {
      await until;
      return { events, meetupId };
    }),
    getHostedEvents: vi.fn(() =>
      Promise.resolve({ groupByUrlname: { id: GROUP, events: page([]) } }),
    ),
    getEventRsvps: vi.fn((eventId: string) => {
      if (rsvpsError) {
        return Promise.reject(rsvpsError);
      }
      return Promise.resolve({
        event: {
          id: eventId,
          rsvps: page(
            [{ id: ME, name: 'Me' }, GHOST, LINKED, GONE].map(
              ({ id, name }) => ({
                status: 'YES' as const,
                member: { id, name, memberUrl: '', gender: 'NONE' as never },
              }),
            ),
          ),
        },
      });
    }),
  };
}

const record = (discordUserId: string, meetupId: string): MemberRecord => ({
  discordUserId,
  meetupId,
  meetupName: 'x',
  meetupMemberUrl: null,
  onboardMethod: 'self_onboard',
  onboardedBy: null,
  firstOnboardedAt: NOW,
  lastSyncedAt: NOW,
});

const cached: CachedWrapped = {
  meetupId: ME,
  stats: {
    year: 2026,
    firstEvent: {
      id: '1',
      title: 'Saturday Hike <b>',
      dateTime: '2024-03-02T10:00:00-08:00',
      eventUrl: 'https://www.meetup.com/e/1/',
    },
    attendedThisYear: 12,
    attendedAllTime: 40,
    topTypes: [
      {
        type: 'food',
        count: 5,
        firstEvents: [],
        cohort: { named: [], otherCount: 0 },
      },
      {
        type: 'games',
        count: 4,
        firstEvents: [],
        cohort: { named: [], otherCount: 0 },
      },
    ],
    hosting: { thisYear: 1, allTime: 3, topThisYear: [], allTimeBest: null },
    busiestMonth: { month: 6, count: 4, events: [] },
    longestStreakMonths: 5,
    activeYears: [2024, 2025, 2026],
  },
  companions: {
    named: [
      { discordUserId: 'd-linked', sharedCount: 4 },
      { discordUserId: 'd-gone', sharedCount: 2 },
    ],
    otherCount: 5,
  },
  builtAt: '2026-12-01T20:00:00.000Z',
  statsVersion: WRAPPED_STATS_VERSION,
};

const E = (id: string, iso: string, title = `Event ${id}`) => ({
  id,
  title,
  dateTime: iso,
  eventUrl: `https://www.meetup.com/e/${id}/`,
});
const june = [
  E('j1', '2026-06-03T19:00:00-07:00', 'Pho Night'),
  {
    ...E('j2', '2026-06-12T19:00:00-07:00', 'Sneaky'),
    eventUrl: 'javascript:alert(1)',
  },
  E('j3', '2026-06-20T19:00:00-07:00', 'Karaoke'),
];
const firstFood = Array.from({ length: 10 }, (_, i) =>
  E(
    `f${i}`,
    `${2022 + Math.floor(i / 4)}-0${1 + (i % 4)}-05T19:00:00-08:00`,
    `Dinner ${i}`,
  ),
);
/** Ten companions, a seven-strong cohort, six hosted rankings. */
const deep: CachedWrapped = {
  ...cached,
  stats: {
    ...cached.stats,
    topTypes: [
      {
        type: 'food',
        count: 5,
        firstEvents: firstFood,
        cohort: {
          named: Array.from({ length: 7 }, (_, i) => ({
            discordUserId: `30000000000000000${i + 1}`,
            earlyCount: 7 - i,
            sharedCount: 2,
          })),
          otherCount: 3,
        },
      },
      {
        type: 'games',
        count: 4,
        firstEvents: [E('g0', '2025-02-01T19:00:00-08:00', 'Trivia')],
        cohort: { named: [], otherCount: 0 },
      },
    ],
    hosting: {
      thisYear: 6,
      allTime: 9,
      topThisYear: [
        {
          event: E('h1', '2026-04-01T19:00:00-07:00', 'Big Hike'),
          attendance: 31,
        },
        {
          event: E('h2', '2026-05-01T19:00:00-07:00', 'Picnic'),
          attendance: 20,
        },
        { event: E('h3', '2026-06-01T19:00:00-07:00', 'Boba'), attendance: 12 },
        {
          event: E('h4', '2026-07-01T19:00:00-07:00', 'Museum'),
          attendance: 9,
        },
        {
          event: E('h5', '2026-08-01T19:00:00-07:00', 'Bowling'),
          attendance: 4,
        },
      ],
      allTimeBest: {
        event: E('h0', '2023-09-01T19:00:00-07:00', 'Legendary Potluck'),
        attendance: 58,
      },
    },
    busiestMonth: { month: 5, count: 3, events: june },
  },
  companions: {
    named: Array.from({ length: 10 }, (_, i) => ({
      discordUserId: `2000000000000000${String(i + 1).padStart(2, '0')}`,
      sharedCount: 10 - i,
      ...(i === 0 ? { sharedEvents: [june[0], june[2]] } : {}),
    })),
    otherCount: 5,
  },
};

const quiet: CachedWrapped = {
  ...cached,
  stats: {
    ...cached.stats,
    year: 2025,
    attendedThisYear: 0,
    topTypes: [],
    hosting: null,
    busiestMonth: null,
    longestStreakMonths: 0,
  },
  companions: { named: [], otherCount: 0 },
};

interface Harness {
  req: ReturnType<typeof clientFor>;
  cache: FakeCache;
  wrappedCache: FakeCache;
  meetup: ReturnType<typeof fakeMeetup>;
  deps: WrappedPageDeps;
  alert: ReturnType<typeof vi.fn>;
  csrf: () => string;
  store: FakeBackfillStore;
  entries: FakeEntryStore;
}

async function harness({
  meetup = fakeMeetup(),
  hasToken = true,
  deadlineMs = 2000,
  resolve,
  queue = false,
  postgres = false,
}: {
  meetup?: ReturnType<typeof fakeMeetup>;
  hasToken?: boolean;
  deadlineMs?: number;
  resolve?: unknown;
  queue?: boolean;
  postgres?: boolean;
} = {}): Promise<Harness> {
  const clock = { now: NOW.getTime() };
  const wrappedCache = new FakeCache();
  const store = new FakeBackfillStore(() => clock.now);
  const entries = new FakeEntryStore();
  const alert = vi.fn().mockResolvedValue(true);
  const deps: WrappedPageDeps = {
    cache: async () => wrappedCache,
    memberToken: vi.fn(async () => {
      return hasToken ? 'member-token' : undefined;
    }),
    meetupClient: vi.fn(() => meetup),
    organizerRsvps: vi.fn(async () => undefined),
    findByMeetupId: async (meetupId) => {
      if (meetupId === LINKED.id) {
        return record('d-linked', LINKED.id);
      }
      return meetupId === GONE.id ? record('d-gone', GONE.id) : undefined;
    },
    isPresent: async () => true,
    displayName: async (discordUserId) => {
      if (discordUserId === 'd-linked') {
        return 'Linked <Pal>';
      }
      // Companions 1–9 and every cohort member resolve; companion 10 does not.
      if (
        /^20000000000000000[1-9]$/.test(discordUserId) ||
        /^30000000000000000\d$/.test(discordUserId)
      ) {
        return `Pal ${discordUserId.slice(-2)}`;
      }
      return undefined;
    },
    limiter: createBuildLimiter(() => clock.now),
    alert,
    groupId: GROUP,
    now: () => new Date(clock.now),
    deadlineMs,
    // Both are required of the production wiring; a rejecting one is the
    // no-DATABASE_URL case (Redis alone, no queue).
    queue: async () => {
      if (!queue) {
        throw new Error('no DATABASE_URL');
      }
      return store;
    },
    entries: async () => {
      if (!postgres) {
        throw new Error('no DATABASE_URL');
      }
      return entries;
    },
  };
  const { deps: hostDeps, cache } = makeHostDeps({
    ...(resolve ? { resolve: vi.fn().mockResolvedValue(resolve) } : {}),
    pages: (router) => registerWrappedPage(router, deps),
  });
  const app = express();
  app.set('trust proxy', 1);
  app.use('/host', createHostRouter(hostDeps));
  const req = clientFor(await listen(app));
  const csrf = () => {
    for (const [key, raw] of cache.values) {
      if (key.startsWith('host-session-')) {
        return (JSON.parse(raw) as { csrfToken: string }).csrfToken;
      }
    }
    throw new Error('no session');
  };
  return {
    req,
    cache,
    wrappedCache,
    meetup,
    deps,
    alert,
    csrf,
    store,
    entries,
  };
}

const strip = (text: string) => text.replace(/\s+/g, ' ');

describe('wrappedYear', () => {
  it.each([
    ['2026', 2026],
    ['2015', 2015],
    ['2020', 2020],
    ['1999', 2026],
    ['2027', 2026],
    ['abc', 2026],
    [undefined, 2026],
    [['2020'], 2026],
  ])('%s → %s', (query, year) => {
    expect(wrappedYear(query, NOW)).toBe(year);
  });
});

describe('wrappedDay', () => {
  it.each([
    ['2026-03-09', '2026-03-09'],
    ['2025-03-09', undefined],
    ['2026-02-30', undefined],
    ['2026-3-9', undefined],
    [['2026-03-09'], undefined],
    [undefined, undefined],
  ])('%s → %s', (query, day) => {
    expect(wrappedDay(query, 2026)).toBe(day);
  });
});

describe('yearList', () => {
  it('is this year, then every earlier active year, newest first, from any copy', () => {
    const w2024 = {
      ...cached,
      stats: { ...cached.stats, year: 2024, activeYears: [2019, 2021, 2024] },
    };
    expect(yearList(2026, w2024, undefined)).toEqual([2026, 2024, 2021, 2019]);
    expect(yearList(2026, w2024, cached)).toEqual([
      2026, 2025, 2024, 2021, 2019,
    ]);
    expect(yearList(2026)).toEqual([2026]);
    // Nothing after this year, nothing twice.
    expect(
      yearList(2026, {
        ...cached,
        stats: { ...cached.stats, activeYears: [2026, 2027] },
      }),
    ).toEqual([2026]);
  });
});

describe('GET /host/wrapped', () => {
  it('names companions from the day cache: a second render asks Discord for nobody', async () => {
    const h = await harness();
    const displayName = vi.fn(h.deps.displayName);
    h.deps.displayName = displayName;
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const first = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(first.text).toContain('Linked &lt;Pal&gt;');
    expect(displayName).toHaveBeenCalledWith('d-linked');
    // Only the name is kept, under the Discord id.
    expect(h.wrappedCache.values.get('wrapped:name:d-linked')).toBe(
      'Linked <Pal>',
    );
    displayName.mockClear();
    const second = await h.req
      .get('/host/wrapped?year=2026')
      .set('Cookie', sid);
    expect(second.text).toContain('Linked &lt;Pal&gt;');
    // d-gone has no name, so it is asked again (and still counted).
    expect(displayName.mock.calls.map(([id]) => id)).toEqual(['d-gone']);
  });

  it('a copy built under the old rules says it is being refreshed and keeps the old combined labels', async () => {
    const h = await harness();
    const { statsVersion: _v, ...old } = cached;
    await writeWrapped(h.wrappedCache, USER, 2026, old, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = strip(
      (await h.req.get('/host/wrapped?year=2026').set('Cookie', sid)).text,
    );
    expect(text).toContain('Your Wrapped is being refreshed');
    expect(text).toContain('Events in 2026</dt> <dd>12</dd>');
    expect(text).toContain('All-time</dt>');
    expect(text).not.toContain('Attended in 2026');
    expect(text).not.toContain('Attended all-time');
    expect(text).not.toContain('events attended)');
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });

  it('renders a cached Wrapped without asking for a token or Meetup', async () => {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    const text = strip(res.text);
    expect(text).toContain('1.5 Gen Wrapped 2026');
    // The dumpling with a medal sits beside the title, once.
    expect(text.match(/class="dumpling"/g)).toHaveLength(1);
    expect(text).toMatch(
      /<div class="with-dumpling stack-narrow">\s*<svg\s+class="dumpling"[\s\S]*?<h1>/,
    );
    // On a phone it sits above the title, centred; a computer is unchanged.
    expect(STYLE.value).toContain(
      '@media (max-width:479.98px){.with-dumpling.stack-narrow{flex-direction:column;text-align:center}}',
    );
    expect(text).toContain('12');
    expect(text).toContain('40');
    expect(text).toContain('Food &amp; drink');
    expect(text).toContain('July');
    expect(text).toMatch(
      /Longest attending streak \(months\)<\/dt> <dd> ?5 ?<\/dd>/,
    );
    expect(text).toContain('hosted 1 event');
    expect(text).toContain('Saturday Hike &lt;b&gt;');
    expect(text).toContain('href="https://www.meetup.com/e/1/"');
    expect(text).toContain('Mar 2, 2024');
    // Year picker: this year and the earlier active years.
    expect(text).toContain('href="/host/wrapped?year=2025"');
    expect(text).toContain('href="/host/wrapped?year=2024"');
    expect(text).toContain('aria-current="page">2026');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
    expect(res.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
  });

  it('names linked, present companions by display name and counts the rest', async () => {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = strip(
      (await h.req.get('/host/wrapped').set('Cookie', sid)).text,
    );
    expect(text).toContain('<bdi>Linked &lt;Pal&gt;</bdi>');
    expect(text).toContain('4 events');
    // d-gone could not be named: folded into the count (5 + 1).
    expect(text).toContain('6 other members');
    expect(text).not.toContain('d-gone');
    // The Discord id appears only as the profile link they consented to by linking.
    expect(
      text.replace(/href="https:\/\/discord\.com\/users\/d-linked"/g, ''),
    ).not.toContain('d-linked');
  });

  it('reads a year with no events as a quiet one', async () => {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2025, quiet, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = strip(
      (await h.req.get('/host/wrapped?year=2025').set('Cookie', sid)).text,
    );
    expect(text).toContain('1.5 Gen Wrapped 2025');
    expect(text).toMatch(/quiet year/i);
    expect(text).toContain('40');
    expect(text).toContain('Nobody yet');
    expect(text).not.toContain('Hosting');
  });

  it('builds on a miss with the stored member token, caches it and spends the shared slot', async () => {
    const h = await harness();
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(h.deps.memberToken).toHaveBeenCalledWith(USER);
    expect(h.deps.meetupClient).toHaveBeenCalledWith('member-token');
    const text = strip(res.text);
    expect(text).toContain('1.5 Gen Wrapped 2026');
    expect(text).toContain('Attended in 2026</dt> <dd>2</dd>');
    // The Discord command's key, so /wrapped serves this copy next.
    const stored = await readWrapped(h.wrappedCache, USER, 2026, ME);
    expect(stored?.stats.attendedThisYear).toBe(2);
    expect(
      h.wrappedCache.ttls.get(wrappedCacheKey(USER, 2026)),
    ).toBeGreaterThan(86400);
    // The same hourly slot /wrapped takes: a Discord build now is refused.
    expect(h.deps.limiter.take(USER)).toBe(false);
    expect(h.wrappedCache.values.has(buildingKey(USER, 2026))).toBe(false);
  });

  it('a browser preload is refused before any work: no Meetup call, slot, queue row, cache write or alert', async () => {
    const h = await harness({ queue: true, postgres: true });
    const sid = await signInWithDiscord(h.req);
    const before = new Map(h.wrappedCache.values);
    const answers = await Promise.all(
      ['prefetch', 'prefetch;prerender'].map((purpose) =>
        h.req
          .get('/host/wrapped?year=2026')
          .set('Cookie', sid)
          .set('Sec-Purpose', purpose),
      ),
    );
    answers.forEach((res) => {
      expect(res.status).toBe(403);
      expect(res.text).not.toContain('Wrapped');
    });
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.deps.meetupClient).not.toHaveBeenCalled();
    expect(h.deps.organizerRsvps).not.toHaveBeenCalled();
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
    expect(h.meetup.getHostedEvents).not.toHaveBeenCalled();
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.store.queue.size).toBe(0);
    expect(h.store.runs).toHaveLength(0);
    expect(h.wrappedCache.values).toEqual(before);
    // The hourly slot is untouched: a real visit can still build.
    expect(h.deps.limiter.take(USER)).toBe(true);
  });

  it("never lets an unlinked attendee's Meetup name or id reach the page or the cache", async () => {
    const h = await harness();
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    const everything =
      res.text + JSON.stringify([...h.wrappedCache.values.values()]);
    expect(everything).not.toContain(GHOST.name);
    expect(everything).not.toContain(GHOST.id);
    expect(everything).not.toContain(LINKED.name);
    expect(res.text).toContain('Linked &lt;Pal&gt;');
  });

  it('shows the hourly limit when the slot was already spent (as by Discord), without Meetup', async () => {
    const h = await harness();
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('less than an hour ago');
    expect(res.text).toContain('60 minutes');
    expect(h.meetup.getEventRsvps).not.toHaveBeenCalled();
    expect(await readWrapped(h.wrappedCache, USER, 2026)).toBeUndefined();
  });

  it('says a build is already under way when the lease is held', async () => {
    const h = await harness();
    await h.wrappedCache.set(buildingKey(USER, 2026), 'x');
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('already being built');
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });

  it('stops waiting at the deadline, and the build still lands in the cache', async () => {
    // Meetup answers only when told to, so the page is always the first to
    // finish, however slow the machine is.
    let answer: () => void = () => undefined;
    const h = await harness({
      meetup: fakeMeetup({
        until: new Promise((resolve) => {
          answer = resolve;
        }),
      }),
      deadlineMs: 5,
    });
    // The build's last step gives its lease back.
    const finished = new Promise<void>((resolve) => {
      vi.spyOn(h.wrappedCache, 'remove').mockImplementation(async (key) => {
        h.wrappedCache.values.delete(key);
        if (key === buildingKey(USER, 2026)) {
          resolve();
        }
      });
    });
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Still building');
    expect(await readWrapped(h.wrappedCache, USER, 2026)).toBeUndefined();
    answer();
    await finished;
    expect(await readWrapped(h.wrappedCache, USER, 2026, ME)).toBeDefined();
    expect(h.wrappedCache.values.has(buildingKey(USER, 2026))).toBe(false);
  });

  it('a Meetup failure is a 503 with safe text, an alert, and the slot given back', async () => {
    const SENTINEL = 'RAW-MEETUP-BODY-7f3a';
    const h = await harness({
      meetup: fakeMeetup({
        rsvpsError: new ClientError(
          {
            status: 500,
            headers: new Headers(),
            body: SENTINEL,
            errors: [{ message: SENTINEL }],
          } as never,
          { query: 'q' },
        ),
      }),
    });
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(503);
    expect(res.text).toContain('Could not build your Wrapped right now');
    expect(res.text).not.toContain(SENTINEL);
    expect(h.alert).toHaveBeenCalledTimes(1);
    const alertText = JSON.stringify(h.alert.mock.calls[0]);
    expect(alertText).toContain('HTTP 500');
    expect(alertText).not.toContain(SENTINEL);
    expect(h.deps.limiter.take(USER)).toBe(true);
    expect(h.wrappedCache.values.has(buildingKey(USER, 2026))).toBe(false);
  });

  it('tells a member whose token is for another Meetup account to sign in with Meetup again', async () => {
    const h = await harness({ meetup: fakeMeetup({ meetupId: 'someone' }) });
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('is not the one linked');
    expect(res.text).toContain('href="/host/auth/meetup/start"');
    expect(h.deps.limiter.take(USER)).toBe(true);
    expect(await readWrapped(h.wrappedCache, USER, 2026)).toBeUndefined();
  });

  it('with no stored Meetup token, offers the Meetup sign-in instead of building', async () => {
    const h = await harness({ hasToken: false });
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/host/auth/meetup/start"');
    expect(res.text).toContain('/wrapped');
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
    expect(h.deps.limiter.take(USER)).toBe(true);
  });

  it('a host signed in with Meetup and not linked gets the link nudge, not a build', async () => {
    const h = await harness({
      resolve: { ...HOST, discordUserId: undefined },
    });
    const sid = await signInWithMeetup(h.req);
    const res = await h.req.get('/host/wrapped').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('linked members');
    expect(res.text).toContain('action="/host/link/discord"');
    expect(res.text).toContain('>Link your Discord account</button>');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
  });
});

describe('GET /host/wrapped deeper sections', () => {
  async function deepPage(copy: CachedWrapped = deep) {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2026, copy, NOW);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    // Whitespace between tags and inside tag ends is formatting, not content.
    const text = strip(res.text)
      .replace(/>\s+</g, '><')
      .replace(/\s+>/g, '>')
      .replace(/<summary>\s+/g, '<summary>')
      .replace(/\s+<\/summary>/g, '</summary>');
    return { h, text, raw: res.text };
  }

  it('shows three companions with profile links and a "Show all" expander for the rest', async () => {
    const { text } = await deepPage();
    const section = text.slice(text.indexOf('Went with the most'));
    const before = section.slice(0, section.indexOf('<details'));
    expect(
      before.match(
        /href="https:\/\/discord\.com\/users\/2000000000000000\d\d"/g,
      ),
    ).toHaveLength(3);
    expect(before).toContain(
      'href="https://discord.com/users/200000000000000001"',
    );
    expect(before).toContain('<bdi>Pal 01</bdi>');
    expect(before).toContain('10 events');
    expect(section).toContain('<summary>Show all 9</summary>');
    expect(section).toContain(
      'href="https://discord.com/users/200000000000000009"',
    );
    // Five never named plus d-10, who could not be resolved.
    expect(section).toContain('6 other members');
    expect(section).not.toContain('200000000000000010');
  });

  it('lists the events shared with the top companion in an expander', async () => {
    const { text } = await deepPage();
    expect(text).toContain(
      '<summary>Together with <bdi>Pal 01</bdi> (2 events)</summary>',
    );
    expect(text).toContain('Pho Night');
    expect(text).toContain('href="https://www.meetup.com/e/j3/"');
  });

  it("lists the busiest month's events with dates and links", async () => {
    const { text } = await deepPage();
    expect(text).toContain('June (3 events attended)');
    expect(text).toContain('<summary>Events attended that month (3)</summary>');
    expect(text).toContain('<time>Jun 3, 2026</time>');
    expect(text).toContain('href="https://www.meetup.com/e/j1/"');
  });

  it('renders unsafe event URLs as text', async () => {
    const { raw } = await deepPage();
    expect(raw).not.toContain('javascript:');
    expect(raw).toContain('Sneaky');
  });

  it('ranks hosted events with attendance and the all-time best', async () => {
    const { text } = await deepPage();
    expect(text).toContain('hosted 6 events');
    expect(text).toContain('Most attended this year');
    expect(text).toMatch(/Big Hike<\/bdi><\/a>\s*\(31 RSVPs\)/);
    expect(text).not.toContain('going');
    // The hosted list shows RSVPs, never an "attended" count.
    expect(text).not.toMatch(/Big Hike<\/bdi><\/a>\s*\([0-9]+ attended\)/);
    expect(text.indexOf('Big Hike')).toBeLessThan(text.indexOf('Picnic'));
    expect(text).toContain('Legendary Potluck');
    expect(text).toContain('(58 RSVPs)');
  });

  it('expands each top type to its first events and the early cohort', async () => {
    const { text } = await deepPage();
    expect(text).toContain(
      '<summary>Your first 10 food &amp; drink events</summary>',
    );
    expect(text).toContain('Dinner 0');
    expect(text).toContain('href="https://www.meetup.com/e/f9/"');
    expect(text).toContain(
      '<summary>Still around from your early cohort (7)</summary>',
    );
    const cohort = text.slice(
      text.indexOf('Still around from your early cohort'),
    );
    const firstFive = cohort.slice(
      0,
      cohort.indexOf('<summary>Show all 7</summary>'),
    );
    expect(
      firstFive.match(
        /href="https:\/\/discord\.com\/users\/30000000000000000\d"/g,
      ),
    ).toHaveLength(5);
    expect(firstFive).toContain('7 early events, 2 this year');
    expect(cohort).toContain(
      'href="https://discord.com/users/300000000000000007"',
    );
    expect(cohort).toContain('and 3 other members');
    expect(text).toContain('<summary>Your first 1 games event</summary>');
  });

  it('a Discord id that is not a snowflake gets no profile link, only the name', async () => {
    const { text } = await deepPage({
      ...deep,
      companions: {
        named: [{ discordUserId: 'd-linked', sharedCount: 3 }],
        otherCount: 0,
      },
    });
    expect(text).toContain('<bdi>Linked &lt;Pal&gt;</bdi>');
    expect(text).not.toContain('discord.com/users/d-linked');
  });

  it('labels a partial early cohort "at least"', async () => {
    const { text } = await deepPage({
      ...deep,
      stats: {
        ...deep.stats,
        topTypes: deep.stats.topTypes.map((top, i) => {
          return i === 0
            ? { ...top, cohort: { ...top.cohort, partial: true } }
            : top;
        }),
      },
    });
    expect(text).toContain(
      '<summary>Still around from your early cohort (at least 7)</summary>',
    );
    expect(text).toContain('at least 3 other members');
  });

  it('folds an unresolvable top companion', async () => {
    const copy: CachedWrapped = {
      ...deep,
      companions: {
        ...deep.companions,
        named: deep.companions.named.map((c, i) => {
          return i === 0 ? { ...c, discordUserId: '200000000000000010' } : c;
        }),
      },
    };
    const { text } = await deepPage(copy);
    expect(text).not.toContain('Together with');
    // Five never named, plus the two d-10 entries that could not be resolved.
    expect(text).toContain('7 other members');
  });

  it('a quiet year has no expanders', async () => {
    const { text } = await deepPage({
      ...quiet,
      stats: { ...quiet.stats, year: 2026 },
    });
    // The header's account menu is a <details> too; the page's own start at <main>.
    expect(text.slice(text.indexOf('<main'))).not.toContain('<details');
    expect(text).not.toContain('Hosting');
  });

  it("never lets an unlinked attendee's Meetup name or id reach the deeper sections or the cache", async () => {
    const { raw, h } = await deepPage();
    const everything =
      raw + JSON.stringify([...h.wrappedCache.values.values()]);
    expect(everything).not.toContain(GHOST.name);
    expect(everything).not.toContain(GHOST.id);
    expect(everything).not.toContain(LINKED.name);
  });
});

describe('after a rebuild that did not build', () => {
  it('a ?notice=failed page builds again when reloaded, as it says to', async () => {
    const meetup = fakeMeetup();
    meetup.getEventRsvps.mockRejectedValueOnce(new Error('one-off'));
    const h = await harness({ meetup });
    const sid = await signInWithDiscord(h.req);
    const failed = await h.req
      .get('/host/wrapped?year=2026')
      .set('Cookie', sid);
    expect(failed.status).toBe(503);
    const again = await h.req
      .get('/host/wrapped?year=2026&notice=failed')
      .set('Cookie', sid);
    expect(again.status).toBe(200);
    expect(strip(again.text)).toContain('Attended in 2026</dt> <dd>2</dd>');
    expect(await readWrapped(h.wrappedCache, USER, 2026, ME)).toBeDefined();
  });

  it('a ?notice=rate-limited page does not try again', async () => {
    const h = await harness();
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req
      .get('/host/wrapped?year=2026&notice=rate-limited&retry=30')
      .set('Cookie', sid);
    expect(res.status).toBe(200);
    // From the limiter, not the query: a hand-typed URL cannot say 0 or 30.
    expect(res.text).toContain('60 minutes');
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });

  it('the year picker ignores a this-year copy built for another Meetup account', async () => {
    const h = await harness();
    await writeWrapped(
      h.wrappedCache,
      USER,
      2024,
      {
        ...cached,
        stats: { ...cached.stats, year: 2024, activeYears: [2024] },
      },
      NOW,
    );
    await writeWrapped(
      h.wrappedCache,
      USER,
      2026,
      {
        ...cached,
        meetupId: 'someone-else',
        stats: { ...cached.stats, activeYears: [2019, 2024, 2026] },
      },
      NOW,
    );
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2024').set('Cookie', sid);
    expect(res.text).toContain('aria-current="page">2024');
    expect(res.text).not.toContain('?year=2019');
  });
});

describe('the queue for throttled requests', () => {
  it('a reload while queued and limited shows the notice without building', async () => {
    const h = await harness({ queue: true });
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2026 });
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Queued — it&#39;ll be ready by about');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
  });

  it('a reload with a free slot builds and drops the row', async () => {
    const h = await harness({ queue: true });
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2026 });
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Attended in 2026</dt> <dd>2</dd>');
    expect(await h.store.queueLength()).toBe(0);
  });

  it('a throttled page load of a year with nothing cached is queued, without a Meetup read', async () => {
    const h = await harness({ queue: true });
    await h.wrappedCache.set(NEXT_TICK_KEY, '2026-12-10T20:05:00.000Z');
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain(
      'Queued — it&#39;ll be ready by about 12:05 pm.',
    );
    expect((await h.store.position(USER))?.row.year).toBe(2025);
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });

  it('a reload while another year is queued says which year', async () => {
    const h = await harness({ queue: true });
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2023 });
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2024').set('Cookie', sid);

    expect(strip(res.text)).toContain(
      'You already have 2023 queued; it&#39;ll be ready by about',
    );
    expect(strip(res.text)).not.toContain('Queued — it');
    expect((await h.store.position(USER))?.row.year).toBe(2023);
  });

  it('a queued-notice page for a past year keeps the built years in the picker', async () => {
    const h = await harness({ queue: true });
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2025 });
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Queued — it&#39;ll be ready by about');
    expect(res.text).toContain('href="/host/wrapped?year=2026"');
    expect(res.text).toContain('href="/host/wrapped?year=2024"');
    expect(res.text).toContain('aria-current="page">2025');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
  });

  it('a mismatch page for a past year keeps the built years in the picker', async () => {
    const h = await harness({ meetup: fakeMeetup({ meetupId: 'someone' }) });
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(res.text).toContain('is not the one linked');
    expect(res.text).toContain('href="/host/wrapped?year=2026"');
    expect(res.text).toContain('href="/host/wrapped?year=2024"');
    expect(res.text).toContain('aria-current="page">2025');
  });

  it('a not-linked member sees this year alone in the picker, with no cache read', async () => {
    const h = await harness({
      resolve: { ...HOST, discordUserId: undefined },
    });
    const get = vi.spyOn(h.wrappedCache, 'get');
    const sid = await signInWithMeetup(h.req);

    const res = await h.req.get('/host/wrapped?year=2024').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(res.text).toContain('linked members');
    expect(res.text).toContain('href="/host/wrapped?year=2026"');
    expect(res.text).not.toContain('href="/host/wrapped?year=2025"');
    expect(res.text).not.toContain('href="/host/wrapped?year=2024"');
    expect(get).not.toHaveBeenCalled();
  });

  it('a notice page still renders when the current-year read fails', async () => {
    const h = await harness({ queue: true });
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2025 });
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);
    const values = h.wrappedCache.values;
    vi.spyOn(h.wrappedCache, 'get').mockImplementation(async (key: string) => {
      if (key === wrappedCacheKey(USER, 2026)) {
        throw new Error('redis down');
      }
      return values.get(key);
    });

    const res = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Queued — it&#39;ll be ready by about');
    // The picker falls back to this year alone; the notice is what matters.
    expect(res.text).toContain('href="/host/wrapped?year=2026"');
    expect(res.text).not.toContain('redis down');
  });

  it("an on-demand build keeps a different year's queued request", async () => {
    const h = await harness({ queue: true });
    await h.store.enqueue({ discordUserId: USER, meetupId: ME, year: 2023 });
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Attended in 2026</dt> <dd>2</dd>');
    expect((await h.store.position(USER))?.row.year).toBe(2023);
  });

  it('serves a past year from Postgres when Redis has no copy, and writes both tiers on a build', async () => {
    const h = await harness({ postgres: true });
    await h.entries.put(
      USER,
      2025,
      { ...quiet, stats: { ...quiet.stats, year: 2025 } },
      NOW,
    );
    const sid = await signInWithDiscord(h.req);

    const shown = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);
    expect(shown.status).toBe(200);
    expect(strip(shown.text)).toMatch(/quiet year/i);
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.wrappedCache.values.has(wrappedCacheKey(USER, 2025))).toBe(false);
    // Read, not built: the hourly slot is still free.
    expect(h.deps.limiter.isLimited(USER)).toBe(false);

    const built = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(built.status).toBe(200);
    // The seeded 2025 row, then the build's 2026 row.
    expect(h.entries.puts.at(-1)).toEqual({ discordUserId: USER, year: 2026 });
    expect(h.entries.puts).toHaveLength(2);
    expect(h.wrappedCache.ttls.get(wrappedCacheKey(USER, 2026))).toBe(
      24 * 60 * 60,
    );
  });

  it('a throttled member still gets a past year stored in Postgres: no notice, no build, nothing queued', async () => {
    const h = await harness({ postgres: true, queue: true });
    await h.entries.put(
      USER,
      2025,
      { ...quiet, stats: { ...quiet.stats, year: 2025 } },
      NOW,
    );
    h.deps.limiter.take(USER);
    const wait = h.deps.limiter.retryAfterSec(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2025').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toMatch(/quiet year/i);
    expect(res.text).not.toContain('less than an hour ago');
    expect(res.text).not.toContain('Queued');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
    expect(await h.store.queueLength()).toBe(0);
    expect(h.deps.limiter.retryAfterSec(USER)).toBe(wait);
  });

  it('this year, once its one-day Redis copy has expired, is read from Postgres (no build, slot free) and warmed again', async () => {
    const h = await harness({ postgres: true, queue: true });
    await h.entries.put(USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Attended in 2026</dt> <dd>12</dd>');
    expect(h.deps.memberToken).not.toHaveBeenCalled();
    expect(h.deps.limiter.isLimited(USER)).toBe(false);
    expect(h.wrappedCache.ttls.get(wrappedCacheKey(USER, 2026))).toBe(
      24 * 60 * 60,
    );
    // Nothing new was written to Postgres either: the seeded row only.
    expect(h.entries.puts).toHaveLength(1);
  });

  it('a throttled member with no copy in either tier is queued and told so', async () => {
    const h = await harness({ postgres: true, queue: true });
    await h.entries.put(USER, 2026, cached, NOW);
    h.deps.limiter.take(USER);
    const sid = await signInWithDiscord(h.req);

    const res = await h.req.get('/host/wrapped?year=2024').set('Cookie', sid);

    expect(res.status).toBe(200);
    expect(res.text).toContain('less than an hour ago');
    expect(strip(res.text)).toContain('Queued — it&#39;ll be ready by about');
    expect((await h.store.position(USER))?.row.year).toBe(2024);
    expect(h.deps.memberToken).not.toHaveBeenCalled();
  });
});

describe('POST /host/wrapped/rebuild', () => {
  it("is gone: rebuilding is Leadership's, from the staff dashboard", async () => {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const page = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(page.text).not.toContain('Rebuild from Meetup');
    expect(page.text).not.toContain('/host/wrapped/rebuild');
    expect(page.text).not.toContain('once-an-hour limit');
    const res = await h.req
      .post('/host/wrapped/rebuild')
      .set('Cookie', sid)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: h.csrf(), year: '2026' });
    expect(res.status).toBe(404);
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });
});

describe('/host/wrapped from the group snapshot', () => {
  const reader = () =>
    new FakeSnapshotReader(
      [
        {
          id: 'g1',
          title: 'Board game night',
          dateTime: '2026-03-10T03:00:00Z',
          eventUrl: 'https://www.meetup.com/g/events/1/',
        },
        {
          id: 'g2',
          title: 'Hot pot dinner',
          dateTime: '2026-04-10T03:00:00Z',
          eventUrl: 'https://www.meetup.com/g/events/2/',
          hosts: [ME],
        },
      ],
      { g1: [ME, LINKED.id, 'unlinked-77'], g2: [ME] },
    );

  it('builds with no stored token and no Meetup call, spending the shared slot', async () => {
    const h = await harness({ hasToken: false });
    h.deps.snapshot = async () => snapshotWrapped(reader());
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('href="/host/auth/meetup/start"');
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
    expect(h.meetup.getEventRsvps).not.toHaveBeenCalled();
    const stored = await readWrapped(h.wrappedCache, USER, 2026, ME);
    // g2 was hosted: not attended.
    expect(stored?.stats.attendedThisYear).toBe(1);
    expect(stored?.stats.hosting?.thisYear).toBe(1);
    expect(JSON.stringify(stored)).not.toContain('unlinked-77');
    expect(res.text).not.toContain('unlinked-77');
    expect(h.deps.limiter.take(USER)).toBe(false);
  });

  it('a stored Wrapped shows the year as a heat map, with no Meetup call', async () => {
    const h = await harness();
    h.deps.snapshot = async () => snapshotWrapped(reader());
    const selfPastCount = vi.fn(async () => 2);
    h.deps.selfPastCount = selfPastCount;
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="heat"');
    // Two colours: attended days on the scale, hosted days green with a
    // dot, and every label says which (never the colour alone).
    expect(res.text).toContain(
      'aria-label="Events attended and hosted per day in 2026: 1 attended, 1 hosted"',
    );
    expect(res.text).toMatch(
      /aria-label="Mon, Mar 9, 2026: Attended: [^"]*Board game night"/,
    );
    expect(res.text).toMatch(
      /aria-label="Thu, Apr 9, 2026: Hosted: [^"]*Hot pot dinner"/,
    );
    expect(res.text).toContain('<rect\n        class="hh"');
    expect(res.text).toContain('class="heat-legend"');
    expect(strip(res.text)).toContain('1 event attended and 1 hosted in 2026.');
    // Each day with events links to its own listing.
    expect(res.text).toContain(
      'href="/host/wrapped?year=2026&amp;day=2026-03-09"',
    );
    expect(res.text).toContain('Board game night');
    // The tooltip script runs, under the page's nonce.
    expect(res.text).toMatch(/<script nonce="[^"]+">\(function\(\)\{var svg=/);
    expect(selfPastCount).not.toHaveBeenCalled();
    expect(h.meetup.getSelfPastRsvpEvents).not.toHaveBeenCalled();
  });

  it('our no-show marks unreadable: shown, not stored', async () => {
    const h = await harness({ hasToken: false });
    h.deps.snapshot = async () => snapshotWrapped(reader());
    h.deps.notThere = () => Promise.reject(new Error('marks are down'));
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(strip(res.text)).toContain('Attended in 2026</dt> <dd>1</dd>');
    expect(await readWrapped(h.wrappedCache, USER, 2026, ME)).toBeUndefined();
  });

  it('the note on how it is counted follows the switch', async () => {
    const h = await harness();
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = async () =>
      strip(
        (await h.req.get('/host/wrapped?year=2026').set('Cookie', sid)).text,
      );
    const old =
      'Counted from Meetup RSVPs, so an event you signed up for but missed still counts. Counts the events you attended or hosted.';
    expect(await text()).toContain(old);
    h.deps.notThere = async () => new NotThere([]);
    expect(await text()).toContain(
      'Counted from Meetup RSVPs, without events where a host marked you as a no-show. Counts the events you attended or hosted.',
    );
    h.deps.notThere = () => Promise.reject(new Error('marks are down'));
    expect(await text()).toContain(old);
  });

  it.each([
    ['marked as a no-show on our site: not on the map', true, '1 hosted'],
    [
      'our marks unreadable: the map as Meetup has it',
      false,
      '1 event attended and 1 hosted',
    ],
  ])('%s', async (_name, readable, line) => {
    const h = await harness();
    h.deps.snapshot = async () => snapshotWrapped(reader());
    h.deps.notThere = async () => {
      if (!readable) {
        throw new Error('marks are down');
      }
      return new NotThere([
        { eventId: 'g1', memberId: ME, onList: true, storedCount: 3 },
      ]);
    };
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.text).toContain('class="heat"');
    expect(strip(res.text)).toContain(line);
    expect(res.text.includes('Board game night')).toBe(!readable);
  });

  it('a copy built under the old rules keeps the map (new count) and says the totals above are being refreshed', async () => {
    const h = await harness();
    h.deps.snapshot = async () => snapshotWrapped(reader());
    const { statsVersion: _v, ...old } = cached;
    await writeWrapped(h.wrappedCache, USER, 2026, old, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = strip(
      (await h.req.get('/host/wrapped?year=2026').set('Cookie', sid)).text,
    );
    expect(text).toContain('Your Wrapped is being refreshed');
    expect(text).toContain('Events in 2026</dt> <dd>12</dd>');
    expect(text).toContain('1 event attended and 1 hosted in 2026.');
    expect(text).toContain(
      'This map already uses the new count (hosted events apart from attended ones); the totals above are being refreshed.',
    );
  });

  it('a current copy has no such line under the map', async () => {
    const h = await harness();
    h.deps.snapshot = async () => snapshotWrapped(reader());
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const text = strip(
      (await h.req.get('/host/wrapped?year=2026').set('Cookie', sid)).text,
    );
    expect(text).toContain('class="heat"');
    expect(text).not.toContain('This map already uses the new count');
  });

  it('?day= lists that day under the map; a day outside the year is ignored', async () => {
    const h = await harness();
    h.deps.snapshot = async () => snapshotWrapped(reader());
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const day = strip(
      (
        await h.req
          .get('/host/wrapped?year=2026&day=2026-04-09')
          .set('Cookie', sid)
      ).text,
    );
    expect(day).toContain('<h3>Thu, Apr 9</h3>');
    expect(day).toMatch(
      /<p>Hosted:<\/p>\s*<ul class="event-list">[^]*Hot pot dinner/,
    );
    expect(day).not.toContain('<p>Attended:</p>');
    expect(day).toContain('Clear the day');
    const elsewhere = (
      await h.req
        .get('/host/wrapped?year=2026&day=2025-04-09')
        .set('Cookie', sid)
    ).text;
    expect(elsewhere).not.toContain('Clear the day');
  });

  it('no snapshot for the member: the page goes without the map', async () => {
    const h = await harness();
    h.deps.snapshot = async () =>
      snapshotWrapped(new FakeSnapshotReader([], {}));
    await writeWrapped(h.wrappedCache, USER, 2026, cached, NOW);
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped?year=2026').set('Cookie', sid);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('class="heat"');
    expect(res.text).toContain('Linked &lt;Pal&gt;');
  });

  it('a member the snapshot does not hold, with no token, still gets the sign-in page', async () => {
    const h = await harness({ hasToken: false });
    h.deps.snapshot = async () =>
      snapshotWrapped(new FakeSnapshotReader([], {}));
    const sid = await signInWithDiscord(h.req);
    const res = await h.req.get('/host/wrapped').set('Cookie', sid);
    expect(res.text).toContain('href="/host/auth/meetup/start"');
  });
});
