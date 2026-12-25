import { ClientError } from 'graphql-request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import { EventSummary } from '../../../src/lib/client/meetup/types.js';
import { BUILD_LEASE_KEY } from '../../../src/lib/reports/buildLease.js';
import { OrganizerTokenUnavailableError } from '../../../src/lib/reports/organizerMeetup.js';
import { InMemoryMemberRepository } from '../../../src/lib/repositories/inMemoryMemberRepository.js';
import {
  BackfillDeps,
  FRESH_CURRENT_YEAR_MS,
  MEMBER_LEASE_KEY_PREFIX,
  TickOutcome,
  instrumentedClient,
  memoSize,
  resetMemo,
  OrganizerReads,
  QUEUE_MAX_ATTEMPTS,
  RUN_INTERVAL_MS,
  LAST_ERROR_KEY,
  RUN_NOW_KEY,
  STALE_RUN_AFTER_MS,
  alertStaleRunOnce,
  SNAPSHOT_MEMBERS_PER_TICK,
  TICK_CALL_BUDGET,
  forceKey,
  isFresh,
  requestWrappedRebuild,
  runBackfillTick,
  startWrappedBackfillScheduler,
  yearsFor,
} from '../../../src/lib/wrapped/backfill.js';
import { NotThere } from '../../../src/lib/noShows/attendance.js';
import { WrappedMeetup } from '../../../src/lib/wrapped/build.js';
import {
  CachedWrapped,
  WRAPPED_STATS_VERSION,
  buildingKey,
  readWrapped,
  wrappedCacheKey,
} from '../../../src/lib/wrapped/cache.js';
import {
  BACKFILL_TICK_MS,
  MEMBERS_PER_TICK,
  NEXT_TICK_KEY,
} from '../../../src/lib/wrapped/queue.js';
import { FakeCache } from '../../web/fakeCache.js';
import { snapshotWrapped } from '../../../src/lib/snapshot/wrapped.js';
import { FakeSnapshotReader } from '../snapshot/fakes.js';
import { FakeBackfillStore, FakeEntryStore } from './backfillFakes.js';

// The no-show switch as it ships: Off.
vi.mock(
  '../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  async () => (await import('../../fixtures/flagsOff.js')).flagsOff(),
);

/** 2026-12-10, 12:00 Pacific (20:00 UTC: outside the quiet hour). */
const NOW = new Date('2026-12-10T20:00:00Z');
const GROUP = '7595882';

const ev = (id: string, iso: string, title = `Event ${id}`): EventSummary => ({
  id,
  title,
  dateTime: iso,
  eventUrl: `https://www.meetup.com/e/${id}/`,
});

/** The j-th event of a year, spread over the first nine months. */
const dayOf = (year: number, j: number) =>
  `${year}-0${1 + (j % 9)}-${String(1 + (j % 28)).padStart(2, '0')}T19:00:00-08:00`;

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

interface FakeMember {
  discordUserId: string;
  meetupId: string;
  /** The member's own token, when one is stored. */
  token?: string;
  events: EventSummary[];
}

const members: FakeMember[] = [
  {
    discordUserId: '100000000000000001',
    meetupId: 'm1',
    token: 't1',
    events: [
      ev('a1', '2024-03-02T10:00:00-08:00', 'Hike'),
      ev('a2', '2026-05-10T19:00:00-07:00', 'Trivia'),
    ],
  },
  {
    discordUserId: '100000000000000002',
    meetupId: 'm2',
    events: [ev('b1', '2025-07-04T10:00:00-07:00', 'Picnic')],
  },
  {
    discordUserId: '100000000000000003',
    meetupId: 'm3',
    token: 't3',
    events: [ev('c1', '2013-01-04T10:00:00-08:00', 'Ancient')],
  },
];

/** Attendee ids per event id, for the memo and first-page tests; `big` events report a second page. */
const attendeesOf: Record<string, string[]> = {};
const bigEvents = new Set<string>();
/** Every attendee read any client made this test: event id and page cursor. */
let rsvpReads: { eventId: string; after: string | undefined }[] = [];

function meetupFor(
  member: FakeMember | undefined,
  calls: { n: number },
  options: { selfError?: Error } = {},
): WrappedMeetup {
  return {
    getSelfPastRsvpEvents: vi.fn(async () => {
      calls.n += 1;
      if (options.selfError) {
        throw options.selfError;
      }
      return { events: member?.events ?? [], meetupId: member?.meetupId ?? '' };
    }),
    getHostedEvents: vi.fn(async () => {
      calls.n += 1;
      return { groupByUrlname: { id: GROUP, events: page([]) } };
    }),
    getEventRsvps: vi.fn(async (eventId: string, input: { after?: string }) => {
      calls.n += 1;
      rsvpReads.push({ eventId, after: input.after });
      if (input.after !== undefined && input.after !== 'cursor-2') {
        throw new Error(`unknown cursor ${input.after}`);
      }
      const ids = attendeesOf[eventId] ?? [];
      const nodes = ids.map((id) => ({
        status: 'YES' as const,
        member: {
          id,
          name: `Member ${id}`,
          memberUrl: '',
          gender: 'NONE' as never,
        },
      }));
      const more = bigEvents.has(eventId) && !input.after;
      return {
        event: {
          id: eventId,
          rsvps: {
            ...page(input.after ? [] : nodes),
            pageInfo: {
              hasNextPage: more,
              hasPreviousPage: false,
              startCursor: null,
              endCursor: more ? 'cursor-2' : null,
            },
            totalCount: more ? 150 : ids.length,
          },
        },
      };
    }),
  };
}

interface Harness {
  deps: BackfillDeps;
  store: FakeBackfillStore;
  entries: FakeEntryStore;
  cache: FakeCache;
  repo: InMemoryMemberRepository;
  alert: ReturnType<typeof vi.fn>;
  clock: { now: number };
  calls: { n: number };
  organizerCalls: { n: number };
  organizerUsedFor: string[];
  canStart: ReturnType<typeof vi.fn>;
  log: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

async function harness({
  linked = members,
  quiet = false,
  memberFailure,
  organizerFailure,
}: {
  linked?: FakeMember[];
  quiet?: boolean;
  /** Thrown by the member-token history read of this Discord id. */
  memberFailure?: { discordUserId: string; error: Error };
  organizerFailure?: { meetupId: string; error: Error };
} = {}): Promise<Harness> {
  rsvpReads = [];
  const clock = { now: NOW.getTime() };
  const store = new FakeBackfillStore(() => clock.now);
  const entries = new FakeEntryStore();
  const cache = new FakeCache();
  const repo = new InMemoryMemberRepository();
  for (const m of linked) {
    // eslint-disable-next-line no-await-in-loop -- test setup
    await repo.upsert({
      discordUserId: m.discordUserId,
      meetupId: m.meetupId,
      meetupName: null,
      meetupMemberUrl: null,
      onboardMethod: 'self_onboard',
      onboardedBy: null,
    });
  }
  const calls = { n: 0 };
  const organizerCalls = { n: 0 };
  const organizerUsedFor: string[] = [];
  const alert = vi.fn(async (_entry: LogEntry) => true);
  const canStart = vi.fn(async () => !quiet);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps: BackfillDeps = {
    now: () => new Date(clock.now),
    cache: async () => cache,
    store: async () => store,
    entries: async () => entries,
    members: async () => repo,
    memberToken: async (discordUserId) =>
      linked.find((m) => m.discordUserId === discordUserId)?.token,
    memberClient: (token) => {
      const member = linked.find((m) => m.token === token);
      return meetupFor(member, calls, {
        selfError:
          memberFailure?.discordUserId === member?.discordUserId
            ? memberFailure.error
            : undefined,
      });
    },
    withOrganizer: async (fn) => {
      const organizer: OrganizerReads = {
        ...meetupFor(undefined, organizerCalls),
        getMemberRsvpEvents: vi.fn(async (meetupId: string) => {
          organizerCalls.n += 1;
          organizerUsedFor.push(meetupId);
          if (organizerFailure?.meetupId === meetupId) {
            throw organizerFailure.error;
          }
          return linked.find((m) => m.meetupId === meetupId)?.events;
        }),
      };
      return fn(organizer);
    },
    isPresent: async () => true,
    canStart,
    alert,
    newLeaseValue: () => 'lease-1',
    groupId: GROUP,
    log,
  };
  return {
    deps,
    store,
    entries,
    cache,
    repo,
    alert,
    clock,
    calls,
    organizerCalls,
    organizerUsedFor,
    canStart,
    log,
  };
}

/** A run that just finished: the sweep is not due, so a tick only drains the queue. */
async function recentRun(h: Harness): Promise<void> {
  const run = await h.store.startRun('job', 0);
  await h.store.finishRun(run.id);
}

const meetupError = (status: number) =>
  new ClientError(
    { status, headers: new Headers(), body: '', errors: [] },
    { query: 'q' },
  );

/** Years with an entry in Postgres (the durable tier) for the member's current link. */
async function cachedYears(h: Harness, member: FakeMember): Promise<number[]> {
  const years = await Promise.all(
    [2015, 2024, 2025, 2026].map(async (year) => {
      const copy = await h.entries.get(member.discordUserId, year);
      return copy?.meetupId === member.meetupId ? year : undefined;
    }),
  );
  return years.filter((year): year is number => year !== undefined);
}

const pagesReadFor = (eventId: string) =>
  rsvpReads.filter((r) => r.eventId === eventId).map((r) => r.after);

describe('yearsFor', () => {
  it('runs from the first event’s Pacific year to this year, never before 2015', () => {
    expect(yearsFor(members[0].events, NOW)).toEqual([2024, 2025, 2026]);
    expect(yearsFor(members[2].events, NOW)).toEqual([
      2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026,
    ]);
    expect(yearsFor([], NOW)).toEqual([2026]);
  });
});

describe('isFresh', () => {
  const copy = (year: number, builtAt: Date): CachedWrapped => ({
    meetupId: 'm1',
    stats: {
      year,
      firstEvent: null,
      attendedThisYear: 0,
      attendedAllTime: 0,
      topTypes: [],
      hosting: null,
      busiestMonth: null,
      longestStreakMonths: 0,
      activeYears: [],
    },
    companions: { named: [], otherCount: 0 },
    builtAt: builtAt.toISOString(),
    statsVersion: WRAPPED_STATS_VERSION,
  });

  it('a copy built under older stats rules is never fresh', () => {
    const old = copy(2025, new Date('2026-01-01T08:00:00Z'));
    delete old.statsVersion;
    expect(isFresh(old, 'm1', 2025, NOW)).toBe(false);
    expect(
      isFresh(
        { ...old, statsVersion: WRAPPED_STATS_VERSION - 1 },
        'm1',
        2025,
        NOW,
      ),
    ).toBe(false);
  });

  it('a past year is fresh only when it was built after that year ended (Pacific)', () => {
    expect(
      isFresh(copy(2025, new Date('2026-01-01T08:00:00Z')), 'm1', 2025, NOW),
    ).toBe(true);
    // Built on 15 December 2025: the late-December events are missing.
    expect(
      isFresh(copy(2025, new Date('2025-12-15T20:00:00Z')), 'm1', 2025, NOW),
    ).toBe(false);
    // 31 December 2025, 23:30 Pacific is still 2025.
    expect(
      isFresh(copy(2025, new Date('2026-01-01T07:30:00Z')), 'm1', 2025, NOW),
    ).toBe(false);
    expect(isFresh(copy(2025, NOW), 'other', 2025, NOW)).toBe(false);
    expect(isFresh(undefined, 'm1', 2025, NOW)).toBe(false);
  });

  it('the current year is fresh for seven days', () => {
    expect(FRESH_CURRENT_YEAR_MS).toBe(7 * 24 * 60 * 60_000);
    const sixDays = new Date(NOW.getTime() - 6 * 24 * 60 * 60_000);
    const eightDays = new Date(NOW.getTime() - 8 * 24 * 60 * 60_000);
    expect(isFresh(copy(2026, sixDays), 'm1', 2026, NOW)).toBe(true);
    expect(isFresh(copy(2026, eightDays), 'm1', 2026, NOW)).toBe(false);
  });
});

describe('runBackfillTick', () => {
  // The memo is module state (it belongs to the open run): each test starts clean.
  beforeEach(resetMemo);

  it('does nothing in the quiet hour or while the digest runs', async () => {
    const h = await harness({ quiet: true });
    await h.store.enqueue({
      discordUserId: members[0].discordUserId,
      meetupId: 'm1',
      year: 2026,
    });

    expect(await runBackfillTick(h.deps)).toEqual({
      kind: 'skipped',
      reason: 'guard',
    });
    expect(h.calls.n).toBe(0);
    expect(await h.store.queueLength()).toBe(1);
    expect(await h.store.openRun()).toBeUndefined();
  });

  it('drains the queue before the sweep, oldest first, and writes the cache entry readWrapped serves', async () => {
    const h = await harness();
    await h.store.enqueue({
      discordUserId: members[1].discordUserId,
      meetupId: 'm2',
      year: 2025,
    });
    h.clock.now += 1000;
    await h.store.enqueue({
      discordUserId: members[0].discordUserId,
      meetupId: 'm1',
      year: 2026,
    });
    // A recent run: the sweep is not due, so only the queue runs.
    const run = await h.store.startRun('job', 3);
    await h.store.finishRun(run.id);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({
      kind: 'ran',
      queued: 2,
      built: 2,
      members: 0,
    });
    expect(await h.store.queueLength()).toBe(0);
    // A past year lives in Postgres only; the current year has a hot copy too.
    const b = await h.entries.get(members[1].discordUserId, 2025);
    expect(b?.stats).toMatchObject({ year: 2025, attendedThisYear: 1 });
    expect(
      h.cache.values.has(wrappedCacheKey(members[1].discordUserId, 2025)),
    ).toBe(false);
    const a = await readWrapped(h.cache, members[0].discordUserId, 2026, 'm1');
    expect(a?.stats.attendedThisYear).toBe(1);
    expect(await h.entries.get(members[0].discordUserId, 2026)).toEqual(a);
    // The one with a token used it; the other went through the organizer.
    expect(h.organizerUsedFor).toEqual(['m2']);
    expect(
      h.cache.values.has(buildingKey(members[0].discordUserId, 2026)),
    ).toBe(false);
  });

  it('drops a queued row whose copy appeared meanwhile, unbuilt', async () => {
    const h = await harness();
    const m = members[0];
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: m.discordUserId,
      meetupId: 'm1',
      year: 2026,
    });
    const copy = await (async () => {
      const g = await harness();
      await g.store.enqueue({
        discordUserId: m.discordUserId,
        meetupId: 'm1',
        year: 2026,
      });
      await runBackfillTick(g.deps);
      return readWrapped(g.cache, m.discordUserId, 2026, 'm1');
    })();
    await h.entries.put(m.discordUserId, 2026, copy, NOW);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ queued: 1, built: 0, skipped: 1 });
    expect(h.calls.n).toBe(0);
    expect(await h.store.queueLength()).toBe(0);
  });

  it("Leadership's rebuild (requestWrappedRebuild) rebuilds a fresh copy, then clears its mark", async () => {
    const h = await harness();
    const m = members[0];
    await recentRun(h);
    const copy = await (async () => {
      const g = await harness();
      await g.store.enqueue({
        discordUserId: m.discordUserId,
        meetupId: 'm1',
        year: 2026,
      });
      await runBackfillTick(g.deps);
      return readWrapped(g.cache, m.discordUserId, 2026, 'm1');
    })();
    await h.entries.put(m.discordUserId, 2026, copy, NOW);
    h.clock.now += 60_000;

    await expect(
      requestWrappedRebuild(
        h.store,
        h.cache,
        { discordUserId: m.discordUserId, meetupId: 'm1' },
        2026,
      ),
    ).resolves.toEqual({ kind: 'queued' });
    expect(h.cache.values.has(forceKey(m.discordUserId, 2026))).toBe(true);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ queued: 1, built: 1 });
    expect((await h.entries.get(m.discordUserId, 2026))?.builtAt).not.toBe(
      copy?.builtAt,
    );
    expect(h.cache.values.has(forceKey(m.discordUserId, 2026))).toBe(false);
    expect(await h.store.queueLength()).toBe(0);
  });

  it('a rebuild with another year of the member queued marks nothing', async () => {
    const h = await harness();
    const m = members[0];
    await h.store.enqueue({
      discordUserId: m.discordUserId,
      meetupId: 'm1',
      year: 2024,
    });
    await expect(
      requestWrappedRebuild(
        h.store,
        h.cache,
        { discordUserId: m.discordUserId, meetupId: 'm1' },
        2026,
      ),
    ).resolves.toEqual({ kind: 'already', year: 2024 });
    expect(h.cache.values.has(forceKey(m.discordUserId, 2026))).toBe(false);
  });

  it('drops a queued member who is no longer linked', async () => {
    const h = await harness({ linked: [members[0]] });
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: '100000000000000009',
      meetupId: 'gone',
      year: 2026,
    });
    await h.cache.set(forceKey('100000000000000009', 2026), '1', 60);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ queued: 1, built: 0 });
    expect(await h.store.queueLength()).toBe(0);
    // A Leadership refresh of the dropped row goes with it.
    expect(h.cache.values.has(forceKey('100000000000000009', 2026))).toBe(
      false,
    );
    expect(h.calls.n + h.organizerCalls.n).toBe(0);
    const logged = JSON.stringify([
      ...h.log.info.mock.calls,
      ...h.log.warn.mock.calls,
    ]);
    expect(logged).not.toContain('gone');
  });

  it('releases a failed queued build and drops it after three attempts', async () => {
    const m = members[0];
    const h = await harness({
      memberFailure: {
        discordUserId: m.discordUserId,
        error: new Error('rsvps down'),
      },
    });
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: m.discordUserId,
      meetupId: 'm1',
      year: 2026,
    });
    expect(QUEUE_MAX_ATTEMPTS).toBe(3);
    // A Leadership refresh of the failing row: its mark goes with the row.
    await h.cache.set(forceKey(m.discordUserId, 2026), '1', 60);
    await h.store.enqueue({
      discordUserId: members[1].discordUserId,
      meetupId: 'm2',
      year: 2026,
    });

    // The failing head row does not block the row behind it.
    expect(await runBackfillTick(h.deps)).toMatchObject({
      queued: 2,
      failed: 1,
      built: 1,
    });
    expect((await h.store.position(m.discordUserId))?.row.attempts).toBe(1);
    expect(await h.store.position(members[1].discordUserId)).toBeUndefined();
    expect(h.cache.values.has(forceKey(m.discordUserId, 2026))).toBe(true);
    await runBackfillTick(h.deps);
    await runBackfillTick(h.deps);
    expect(await h.store.queueLength()).toBe(0);
    expect(h.cache.values.has(forceKey(m.discordUserId, 2026))).toBe(false);
    const warned = JSON.stringify(h.log.warn.mock.calls);
    expect(warned).toContain('Error');
    expect(warned).not.toContain('rsvps down');
    // The drop is logged, by Discord id.
    expect(warned).toContain(`dropped after ${QUEUE_MAX_ATTEMPTS} attempts`);
  });

  it('starts a run when none finished in 20 hours, sweeps members in Discord-id order, at most four a tick', async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      discordUserId: `10000000000000001${i}`,
      meetupId: `mm${i}`,
      token: `tt${i}`,
      events: [ev(`e${i}`, '2026-02-01T19:00:00-08:00')],
    }));
    const h = await harness({ linked: many });
    expect(RUN_INTERVAL_MS).toBe(20 * 60 * 60_000);

    const first = await runBackfillTick(h.deps);

    expect(first).toMatchObject({
      kind: 'ran',
      members: MEMBERS_PER_TICK,
      built: 4,
      finishedRun: false,
    });
    const run = await h.store.openRun();
    expect(run).toMatchObject({
      trigger: 'job',
      membersTotal: 6,
      membersDone: 4,
      cursor: many[3].discordUserId,
    });

    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ members: 2, built: 2, finishedRun: true });
    expect(await h.store.openRun()).toBeUndefined();
    expect((await h.store.lastFinishedRun())?.membersDone).toBe(6);

    // Not due again for 20 hours.
    expect(await runBackfillTick(h.deps)).toEqual({
      kind: 'skipped',
      reason: 'no-work',
    });
    h.clock.now += RUN_INTERVAL_MS + 1;
    // Due again: every member is fresh, so the run finishes with no call.
    expect(await runBackfillTick(h.deps)).toMatchObject({
      kind: 'ran',
      members: 0,
      calls: 0,
      finishedRun: true,
    });
  });

  it('builds every year from the first event (never before 2015) and skips fresh copies', async () => {
    const h = await harness({ linked: [members[0], members[2]] });

    await runBackfillTick(h.deps);

    expect(await cachedYears(h, members[0])).toEqual([2024, 2025, 2026]);
    const ancient = members[2];
    expect(await h.entries.get(ancient.discordUserId, 2015)).toBeDefined();
    expect(
      h.cache.values.has(wrappedCacheKey(ancient.discordUserId, 2014)),
    ).toBe(false);
    expect(await h.store.lastFinishedRun()).toMatchObject({
      built: 15,
      skipped: 0,
    });

    // A second run: every year is fresh (the past years were built after they
    // ended, this year within the week), so the members are not even read.
    h.clock.now += RUN_INTERVAL_MS + 1;
    const again = await runBackfillTick(h.deps);
    expect(again).toMatchObject({ built: 0, calls: 0, finishedRun: true });
  });

  it('rebuilds a current-year copy older than seven days and leaves a younger one', async () => {
    const h = await harness({ linked: [members[0]] });
    await runBackfillTick(h.deps);
    h.clock.now += 8 * 24 * 60 * 60_000;

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ built: 1, skipped: 2 });
    const copy = await readWrapped(
      h.cache,
      members[0].discordUserId,
      2026,
      'm1',
    );
    expect(copy?.builtAt).toBe(new Date(h.clock.now).toISOString());
  });

  it('stops starting builds once the call budget is spent, and resumes from the cursor next tick', async () => {
    const busy = Array.from({ length: 3 }, (_, i) => ({
      discordUserId: `10000000000000002${i}`,
      meetupId: `mb${i}`,
      token: `tb${i}`,
      // Many events this year: each costs an attendee read.
      events: Array.from({ length: 80 }, (_, j) =>
        ev(
          `b${i}-${j}`,
          `2026-0${1 + (j % 9)}-${String(1 + (j % 28)).padStart(2, '0')}T19:00:00-08:00`,
        ),
      ),
    }));
    const h = await harness({ linked: busy });
    expect(TICK_CALL_BUDGET).toBe(150);

    const first = await runBackfillTick(h.deps);

    expect(first).toMatchObject({ kind: 'ran', finishedRun: false });
    expect(first.kind === 'ran' ? first.members : 0).toBeLessThan(3);
    expect(first.kind === 'ran' ? first.calls : 0).toBeGreaterThanOrEqual(
      TICK_CALL_BUDGET,
    );
    const cursor = (await h.store.openRun())?.cursor;
    expect(cursor).toBeDefined();

    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ kind: 'ran' });
    expect(
      (await h.store.openRun())?.cursor ??
        (await h.store.lastFinishedRun())?.cursor,
    ).not.toBe(cursor);
  });

  it('a member whose build fails is counted and retried next run (cursor moves past them)', async () => {
    const h = await harness({
      memberFailure: {
        discordUserId: members[0].discordUserId,
        error: new Error('boom'),
      },
    });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ members: 3, failed: 1, finishedRun: true });
    expect(await h.store.lastFinishedRun()).toMatchObject({
      failed: 1,
      cursor: members[2].discordUserId,
    });
    expect(await cachedYears(h, members[0])).toEqual([]);
    expect(await cachedYears(h, members[1])).toEqual([2025, 2026]);
  });

  it('stops at the quiet hour and leaves the cursor behind', async () => {
    const h = await harness();
    // The tick's start, member A, A's three years; then the hour starts.
    h.canStart
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({
      kind: 'ran',
      members: 1,
      finishedRun: false,
    });
    expect((await h.store.openRun())?.cursor).toBe(members[0].discordUserId);
    expect(h.cache.values.has(BUILD_LEASE_KEY)).toBe(false);
    for (const year of [2024, 2025, 2026]) {
      expect(
        h.cache.values.has(buildingKey(members[1].discordUserId, year)),
      ).toBe(false);
    }
  });

  it('stops before the next year of a half-built member, with the cursor not advanced', async () => {
    const h = await harness({ linked: [members[0]] });
    // Tick start, member A, year 2024; then the sweep window closes.
    h.canStart
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ kind: 'ran', members: 0, built: 1 });
    expect(await cachedYears(h, members[0])).toEqual([2024]);
    expect((await h.store.openRun())?.cursor).toBeUndefined();
    expect(
      h.cache.values.has(buildingKey(members[0].discordUserId, 2025)),
    ).toBe(false);
  });

  it('skips a member another process is building (a short per-member lease)', async () => {
    const h = await harness({ linked: [members[0], members[1]] });
    await h.cache.exclusive_set(
      `${MEMBER_LEASE_KEY_PREFIX}${members[0].discordUserId}`,
      'other-process',
      600,
    );

    const outcome = await runBackfillTick(h.deps);

    // The other process will advance the cursor past A; this tick stops.
    expect(outcome).toMatchObject({ kind: 'ran', members: 0 });
    expect(h.calls.n).toBe(0);
    expect((await h.store.openRun())?.cursor).toBeUndefined();
  });

  it('reads a shared event’s attendees once per run (an in-process memo of ids), cleared when the run ends', async () => {
    attendeesOf.shared = ['m1', 'm2', 'x'];
    const shared = ev('shared', '2026-03-03T19:00:00-08:00', 'Big Mixer');
    const pair = [
      { ...members[0], events: [shared] },
      { ...members[1], events: [shared] },
    ];
    const h = await harness({ linked: pair });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ finishedRun: true, built: 2 });
    // One attendee read for the shared event across both members.
    expect(pagesReadFor('shared')).toEqual([undefined]);
    // Both saw each other as a companion from the memoized list.
    expect(
      (await h.entries.get(members[1].discordUserId, 2026))?.companions.named,
    ).toMatchObject([
      { discordUserId: members[0].discordUserId, sharedCount: 1 },
    ]);
    expect(memoSize()).toBe(0);
    delete attendeesOf.shared;
  });

  it('reads only the first page of an early event and marks the cohort partial when there was more', async () => {
    attendeesOf.g0 = ['m1', 'old'];
    bigEvents.add('g0');
    const early = Array.from({ length: 3 }, (_, i) =>
      ev(`g${i}`, `${2023 + i}-02-05T19:00:00-08:00`, 'Trivia'),
    );
    const one: FakeMember = {
      ...members[0],
      events: [...early, ev('t26', '2026-02-05T19:00:00-08:00', 'Trivia')],
    };
    attendeesOf.t26 = ['m1', 'old'];
    const h = await harness({ linked: [one] });
    await h.repo.upsert({
      discordUserId: '100000000000000077',
      meetupId: 'old',
      meetupName: null,
      meetupMemberUrl: null,
      onboardMethod: 'self_onboard',
      onboardedBy: null,
    });
    // 2026 alone (a queued year): g0 is read only as an early event. In a
    // sweep it would be 2023's own event, paginated in full, and then the
    // memo's complete list would serve 2026 (not partial).
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: one.discordUserId,
      meetupId: 'm1',
      year: 2026,
    });

    await runBackfillTick(h.deps);

    const copy = await h.entries.get(one.discordUserId, 2026);
    const games = copy?.stats.topTypes.find((t) => t.type === 'games');
    expect(games?.cohort.partial).toBe(true);
    // 'old' was at g0 (first page) and at t26, both among the first events.
    expect(games?.cohort.named).toEqual([
      { discordUserId: '100000000000000077', earlyCount: 2, sharedCount: 1 },
    ]);
    // g0 was read once, first page only (no `after`), even though it had more.
    expect(pagesReadFor('g0')).toEqual([undefined]);
    bigEvents.delete('g0');
    delete attendeesOf.g0;
    delete attendeesOf.t26;
  });

  it('a partial memo entry never feeds a full reader a bogus cursor', async () => {
    // A's first game night X is big (more than one page). A reads X as an
    // early event (first page only). B attended X this year and reads it
    // in full: the memo must not hand B hasNextPage with a made-up cursor.
    attendeesOf.x = ['m1', 'm2', 'p1'];
    bigEvents.add('x');
    const x = ev('x', '2026-02-05T19:00:00-08:00', 'Trivia');
    const a: FakeMember = {
      ...members[0],
      events: [
        ev('ga', '2024-02-05T19:00:00-08:00', 'Trivia'),
        ev('gb', '2025-02-05T19:00:00-08:00', 'Trivia'),
        x,
      ],
    };
    const b: FakeMember = { ...members[1], events: [x] };
    const h = await harness({ linked: [a, b] });
    await recentRun(h);
    // A for 2026 only: X is this year's event for A too, so make X early
    // for A by queueing A's 2024 (X is a first-ten games event, read first
    // page only), then B's 2026 (X in full).
    await h.store.enqueue({
      discordUserId: a.discordUserId,
      meetupId: 'm1',
      year: 2024,
    });
    h.clock.now += 1000;
    await h.store.enqueue({
      discordUserId: b.discordUserId,
      meetupId: 'm2',
      year: 2026,
    });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ queued: 2, built: 2, failed: 0 });
    // Never a cursor Meetup has not issued.
    expect(rsvpReads.map((r) => r.after)).not.toContain('memo');
    expect(pagesReadFor('x')).toEqual([undefined, 'cursor-2']);
    const copy = await h.entries.get(b.discordUserId, 2026);
    expect(copy?.companions.named).toMatchObject([
      { discordUserId: a.discordUserId, sharedCount: 1 },
    ]);
    bigEvents.delete('x');
    delete attendeesOf.x;
  });

  it('an organizer-credential outage ends the tick: no cursor move, no attempt burnt, one alert a day', async () => {
    const h = await harness({ linked: [members[1], members[0]] });
    h.deps.withOrganizer = async () => {
      throw new OrganizerTokenUnavailableError();
    };
    await h.store.enqueue({
      discordUserId: members[1].discordUserId,
      meetupId: 'm2',
      year: 2026,
    });

    const first = await runBackfillTick(h.deps);

    expect(first).toMatchObject({
      kind: 'ran',
      queued: 0,
      members: 0,
      failed: 0,
    });
    expect(
      (await h.store.position(members[1].discordUserId))?.row.attempts,
    ).toBe(0);
    expect(await h.store.openRun()).toBeUndefined();
    expect(h.alert).toHaveBeenCalledTimes(1);
    expect((h.alert.mock.calls[0][0] as LogEntry).title).toBe(
      'Wrapped daily refresh is failing',
    );
    // The sweep: the token-path member builds; the organizer-path member
    // ends the tick with the cursor before them, and no second alert today.
    await h.store.complete(members[1].discordUserId);
    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ kind: 'ran', members: 1, failed: 0 });
    expect((await h.store.openRun())?.cursor).toBe(members[0].discordUserId);
    expect(h.alert).toHaveBeenCalledTimes(1);
  });

  it('a queue-only tick leaves nothing in the memo', async () => {
    attendeesOf.q = ['m1', 'zed'];
    const h = await harness({
      linked: [
        {
          ...members[0],
          events: [ev('q', '2026-02-05T19:00:00-08:00', 'Trivia')],
        },
      ],
    });
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: members[0].discordUserId,
      meetupId: 'm1',
      year: 2026,
    });

    await runBackfillTick(h.deps);

    expect(memoSize()).toBe(0);
    delete attendeesOf.q;
  });

  it("never lets an unlinked attendee's Meetup name or id into Postgres or the Redis hot copy", async () => {
    attendeesOf.pv = ['m1', 'ghost-77', 'm2'];
    const h = await harness({
      linked: [
        {
          ...members[0],
          events: [ev('pv', '2026-02-05T19:00:00-08:00', 'Trivia')],
        },
        {
          ...members[1],
          events: [ev('pv', '2026-02-05T19:00:00-08:00', 'Trivia')],
        },
      ],
    });

    await runBackfillTick(h.deps);

    const stored = JSON.stringify([...h.entries.rows.values()]);
    const hot = JSON.stringify([...h.cache.values.entries()]);
    for (const text of [stored, hot]) {
      expect(text).not.toContain('ghost-77');
      expect(text).not.toContain('Member ghost-77');
      expect(text).not.toContain('Member m2');
    }
    expect(stored).toContain(members[1].discordUserId);
    delete attendeesOf.pv;
  });

  it('records every call of the tick on the run and stops at a year boundary over budget', async () => {
    const busy: FakeMember = {
      ...members[0],
      // 80 events a year for three years: two years cross the budget.
      events: [2024, 2025, 2026].flatMap((year) =>
        Array.from({ length: 80 }, (_, j) =>
          ev(
            `b${year}-${j}`,
            `${year}-0${1 + (j % 9)}-${String(1 + (j % 28)).padStart(2, '0')}T19:00:00-08:00`,
          ),
        ),
      ),
    };
    const h = await harness({ linked: [busy, members[1]] });
    await h.store.enqueue({
      discordUserId: members[1].discordUserId,
      meetupId: 'm2',
      year: 2026,
    });

    const first = await runBackfillTick(h.deps);

    expect(first).toMatchObject({
      kind: 'ran',
      queued: 1,
      members: 0,
      built: 3,
    });
    expect(JSON.stringify(h.log.info.mock.calls)).toContain('call budget');
    const run = await h.store.openRun();
    expect(run?.cursor).toBeUndefined();
    // Every call this tick is on the run: the drain's and the interrupted member's.
    expect(run?.requests).toBe(first.kind === 'ran' ? first.calls : -1);
    expect(await cachedYears(h, busy)).toEqual([2024, 2025]);

    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ kind: 'ran', finishedRun: true });
    expect(await cachedYears(h, busy)).toEqual([2024, 2025, 2026]);
    expect((await h.store.lastFinishedRun())?.requests).toBe(
      (first.kind === 'ran' ? first.calls : 0) +
        (second.kind === 'ran' ? second.calls : 0),
    );
  });

  it('skips a fully fresh member with no Meetup call and no slot', async () => {
    const h = await harness({ linked: [members[0], members[1]] });
    await runBackfillTick(h.deps);
    const after = h.calls.n + h.organizerCalls.n;
    // The previous year is final (built after it ended) and the current year is fresh.
    h.clock.now += RUN_INTERVAL_MS + 1;

    const again = await runBackfillTick(h.deps);

    expect(again).toMatchObject({
      kind: 'ran',
      finishedRun: true,
      calls: 0,
      members: 0,
    });
    expect(h.calls.n + h.organizerCalls.n).toBe(after);
    expect((await h.store.lastFinishedRun())?.membersDone).toBe(2);
  });

  it('two ticks at once never build one queued row twice', async () => {
    const h = await harness({ linked: [members[0]] });
    await recentRun(h);
    await h.store.enqueue({
      discordUserId: members[0].discordUserId,
      meetupId: 'm1',
      year: 2026,
    });

    const [a, b] = await Promise.all([
      runBackfillTick(h.deps),
      runBackfillTick(h.deps),
    ]);

    const built = [a, b].reduce(
      (n, o) => n + (o.kind === 'ran' ? o.built : 0),
      0,
    );
    expect(built).toBe(1);
    expect(await h.store.queueLength()).toBe(0);
  });

  it('a reader that sends the memo cursor after the entry is gone gets a full read, never the sentinel', async () => {
    attendeesOf.race = ['m1', 'm2'];
    bigEvents.add('race');
    const calls = { n: 0 };
    const lists = new Map<string, { ids: string[]; complete: boolean }>();
    const client = instrumentedClient(
      meetupFor(members[0], calls),
      calls,
      lists,
    );

    const second = await client.getEventRsvps('race', {
      first: 100,
      after: 'memo',
    });

    expect(rsvpReads.map((r) => r.after)).not.toContain('memo');
    expect(second.event.rsvps.edges.map((e) => e.node.member.id)).toEqual([
      'm1',
      'm2',
    ]);
    expect(second.event.rsvps.pageInfo.hasNextPage).toBe(false);
    expect(lists.get('race')).toEqual({ ids: ['m1', 'm2'], complete: true });
    bigEvents.delete('race');
    delete attendeesOf.race;
  });

  it('a tick with no run of its own never wipes another process’s open-run memo', async () => {
    const busy: FakeMember = {
      ...members[0],
      events: [2024, 2025, 2026].flatMap((year) =>
        Array.from({ length: 80 }, (_, j) =>
          ev(`k${year}-${j}`, dayOf(year, j)),
        ),
      ),
    };
    const one = await harness({ linked: [busy] });
    // Over budget at the year boundary: the run stays open with its memo filled.
    expect(await runBackfillTick(one.deps)).toMatchObject({
      finishedRun: false,
    });
    expect(await one.store.openRun()).toBeDefined();
    const sizeBefore = memoSize();
    expect(sizeBefore).toBeGreaterThan(0);
    // Another process (its own store, no open run there) drains a queue row.
    attendeesOf.other = ['m2', 'x'];
    const other = await harness({
      linked: [
        {
          ...members[1],
          events: [ev('other', '2026-02-05T19:00:00-08:00', 'Trivia')],
        },
      ],
    });
    await recentRun(other);
    await other.store.enqueue({
      discordUserId: members[1].discordUserId,
      meetupId: 'm2',
      year: 2026,
    });

    expect(await runBackfillTick(other.deps)).toMatchObject({ built: 1 });

    expect(memoSize()).toBe(sizeBefore);
    // Finishing the open run clears it.
    await runBackfillTick(one.deps);
    expect(memoSize()).toBe(0);
    delete attendeesOf.other;
  });

  it('records the run’s Meetup request count', async () => {
    const h = await harness({ linked: [members[0]] });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome.kind === 'ran' ? outcome.calls : -1).toBeGreaterThan(0);
    expect((await h.store.lastFinishedRun())?.requests).toBe(
      outcome.kind === 'ran' ? outcome.calls : -1,
    );
  });

  it('uses the member token when stored and the organizer reads otherwise, under the report lease', async () => {
    const h = await harness({ linked: [members[0], members[1]] });
    const leaseSeen: boolean[] = [];
    const base = { ...h.deps };
    h.deps.withOrganizer = async (fn) => {
      leaseSeen.push(h.cache.values.get(BUILD_LEASE_KEY) === 'lease-1');
      return base.withOrganizer(fn);
    };

    await runBackfillTick(h.deps);

    expect(h.organizerUsedFor).toEqual(['m2']);
    expect(leaseSeen).toEqual([true]);
    expect(h.cache.values.has(BUILD_LEASE_KEY)).toBe(false);
  });

  it('ends the tick when the report lease is held (the report job is reading Meetup)', async () => {
    const h = await harness({ linked: [members[1], members[0]] });
    await h.cache.set(BUILD_LEASE_KEY, 'someone-else');

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ kind: 'ran', members: 1 });
    // The member-token build (members[0], lower id) went ahead; the organizer one waits.
    expect(await cachedYears(h, members[0])).toEqual([2024, 2025, 2026]);
    expect(await cachedYears(h, members[1])).toEqual([]);
    expect((await h.store.openRun())?.cursor).toBe(members[0].discordUserId);
  });

  it('falls back to the organizer path on an account mismatch or a 401', async () => {
    const mismatch: FakeMember = { ...members[0], events: [], token: 'tx' };
    const h = await harness({
      linked: [mismatch, members[2]],
      memberFailure: {
        discordUserId: members[2].discordUserId,
        error: meetupError(401),
      },
    });
    // The stored token for the first member belongs to another Meetup account.
    h.deps.memberClient = (token) => {
      return token === 'tx'
        ? { ...meetupFor({ ...mismatch, meetupId: 'someone-else' }, h.calls) }
        : meetupFor(members[2], h.calls, { selfError: meetupError(401) });
    };

    await runBackfillTick(h.deps);

    expect(h.organizerUsedFor).toEqual(['m1', 'm3']);
    expect(
      await readWrapped(h.cache, mismatch.discordUserId, 2026, 'm1'),
    ).toBeDefined();
    expect(
      h.cache.values.has(wrappedCacheKey(mismatch.discordUserId, 2026)),
    ).toBe(true);
  });

  it('a member the organizer cannot see is skipped, not failed', async () => {
    const h = await harness({ linked: [members[1]] });
    h.deps.withOrganizer = async (fn) =>
      fn({
        ...meetupFor(undefined, h.organizerCalls),
        getMemberRsvpEvents: vi.fn(async () => undefined),
      });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ members: 1, failed: 0, skipped: 1 });
  });

  it('never spends the hourly slot and releases the building lease', async () => {
    const h = await harness({ linked: [members[0]] });
    await h.cache.exclusive_set(
      buildingKey(members[0].discordUserId, 2025),
      'on-demand',
      60,
    );

    const outcome = await runBackfillTick(h.deps);

    // 2025 was being built elsewhere: skipped; the other two built.
    expect(outcome).toMatchObject({ built: 2, skipped: 1 });
    expect(
      h.cache.values.get(buildingKey(members[0].discordUserId, 2025)),
    ).toBe('on-demand');
    expect(
      h.cache.values.has(buildingKey(members[0].discordUserId, 2026)),
    ).toBe(false);
  });

  it('honours Run now: starts a run at once and clears the flag', async () => {
    const h = await harness({ linked: [members[0]] });
    const run = await h.store.startRun('job', 1);
    await h.store.finishRun(run.id);
    await h.cache.set(RUN_NOW_KEY, '200000000000000001', 3600);
    h.clock.now += 1000;

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({
      kind: 'ran',
      members: 1,
      finishedRun: true,
    });
    expect((await h.store.lastFinishedRun())?.trigger).toBe(
      '200000000000000001',
    );
    expect(h.cache.values.has(RUN_NOW_KEY)).toBe(false);
  });

  it('a clean run posts no alert; its numbers go to the process log', async () => {
    const h = await harness();

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ finishedRun: true, failed: 0 });
    expect(h.alert).not.toHaveBeenCalled();
    const line = h.log.info.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.startsWith('Wrapped daily refresh finished'));
    expect(line).toContain('3 members');
    expect(line).toContain('built 17');
    expect(line).toContain('failed 0');
  });

  it('a run with failed members posts one plain alert that says they are retried', async () => {
    const h = await harness({
      memberFailure: {
        discordUserId: members[0].discordUserId,
        error: new Error('boom'),
      },
    });

    const outcome = await runBackfillTick(h.deps);

    expect(outcome).toMatchObject({ finishedRun: true, failed: 1 });
    expect(h.alert).toHaveBeenCalledTimes(1);
    const entry = h.alert.mock.calls[0][0] as LogEntry;
    expect(entry.title).toBe('Wrapped daily refresh finished with failures');
    expect(entry.description).toContain('1 of 3 members');
    expect(entry.description).toContain('retried on the next run');
    expect(entry.description).not.toMatch(/backfill/i);
    expect(entry.description).not.toMatch(/<@/);
    expect(JSON.stringify(entry)).not.toMatch(/boom/);
  });
});

describe('alertStaleRunOnce', () => {
  /** A run that finished `ago` ms before the harness clock. */
  async function finishedAgo(h: Harness, ago: number): Promise<void> {
    const at = h.clock.now;
    h.clock.now = at - ago;
    const run = await h.store.startRun('job', 0);
    await h.store.finishRun(run?.id ?? 0);
    h.clock.now = at;
  }

  it('says nothing while the last run is recent', async () => {
    const h = await harness();
    await finishedAgo(h, STALE_RUN_AFTER_MS - 60_000);

    await alertStaleRunOnce(h.deps, h.log as never);

    expect(h.alert).not.toHaveBeenCalled();
  });

  it('says nothing before any run has finished', async () => {
    const h = await harness();

    await alertStaleRunOnce(h.deps, h.log as never);

    expect(h.alert).not.toHaveBeenCalled();
  });

  it('posts one plain alert a UTC day once the last run is too old', async () => {
    const h = await harness();
    await finishedAgo(h, STALE_RUN_AFTER_MS + 60 * 60_000);

    await alertStaleRunOnce(h.deps, h.log as never);
    await alertStaleRunOnce(h.deps, h.log as never);

    expect(h.alert).toHaveBeenCalledTimes(1);
    const entry = h.alert.mock.calls[0][0] as LogEntry;
    expect(entry.title).toBe('Wrapped daily refresh has not finished a run');
    expect(entry.description).toContain('27 hours ago');
    expect(entry.description).toContain('No run is in progress');
    expect(entry.description).not.toMatch(/backfill/i);
    expect(entry.description).not.toMatch(/<@/);

    // The next UTC day, still stale: once more.
    h.clock.now += 24 * 60 * 60_000;
    await alertStaleRunOnce(h.deps, h.log as never);
    expect(h.alert).toHaveBeenCalledTimes(2);
  });

  it('says how far an open run has got', async () => {
    const h = await harness();
    await finishedAgo(h, STALE_RUN_AFTER_MS + 60_000);
    await h.store.startRun('job', 3);

    await alertStaleRunOnce(h.deps, h.log as never);

    expect((h.alert.mock.calls[0][0] as LogEntry).description).toContain(
      'has done 0 of 3 members',
    );
  });

  it('leaves it to the failing alert while ticks are erroring', async () => {
    const h = await harness();
    await finishedAgo(h, STALE_RUN_AFTER_MS + 60_000);
    await h.cache.set(
      LAST_ERROR_KEY,
      JSON.stringify({ at: NOW.toISOString(), error: 'Error' }),
      60,
    );

    await alertStaleRunOnce(h.deps, h.log as never);

    expect(h.alert).not.toHaveBeenCalled();
  });

  it('asks again later when the post did not go out', async () => {
    const h = await harness();
    await finishedAgo(h, STALE_RUN_AFTER_MS + 60_000);
    h.alert.mockResolvedValueOnce(false);

    await alertStaleRunOnce(h.deps, h.log as never);
    await alertStaleRunOnce(h.deps, h.log as never);

    expect(h.alert).toHaveBeenCalledTimes(2);
  });

  it('never rejects: a store failure is logged by class only', async () => {
    const h = await harness();
    h.deps.store = async () => {
      throw new Error('connection refused to secret-host');
    };

    await expect(
      alertStaleRunOnce(h.deps, h.log as never),
    ).resolves.toBeUndefined();

    expect(h.alert).not.toHaveBeenCalled();
    expect(JSON.stringify(h.log.error.mock.calls)).not.toContain('secret-host');
  });
});

describe('startWrappedBackfillScheduler', () => {
  it('checks for a stale last run after every tick, a skipped one included', async () => {
    const h = await harness();
    const at = h.clock.now;
    h.clock.now = at - STALE_RUN_AFTER_MS - 60_000;
    const run = await h.store.startRun('job', 0);
    await h.store.finishRun(run?.id ?? 0);
    h.clock.now = at;
    startWrappedBackfillScheduler({} as never, async () => h.deps, {
      env: { DATABASE_URL: 'postgres://x' },
      setIntervalFn: (() => 0) as never,
      log: h.log as never,
      runTick: async () => ({ kind: 'skipped', reason: 'guard' }),
    });
    await new Promise((r) => {
      setTimeout(r, 10);
    });

    expect(h.alert).toHaveBeenCalledTimes(1);
    expect((h.alert.mock.calls[0][0] as LogEntry).title).toBe(
      'Wrapped daily refresh has not finished a run',
    );
  });

  it('ticks now and every 5 minutes, records the next tick, and skips while a tick runs', async () => {
    let resolveTick: (() => void) | undefined;
    const cache = new FakeCache();
    const tick = vi.fn(
      () =>
        new Promise<TickOutcome>((resolve) => {
          resolveTick = () => resolve({ kind: 'skipped', reason: 'no-work' });
        }),
    );
    const intervals: { fn: () => void; ms: number }[] = [];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    startWrappedBackfillScheduler(
      {} as never,
      async () => ({ cache: async () => cache, now: () => NOW }) as never,
      {
        env: { DATABASE_URL: 'postgres://x' },
        setIntervalFn: (fn: () => void, ms: number) => {
          intervals.push({ fn, ms });
          return 0 as never;
        },
        log,
        now: () => NOW.getTime(),
        runTick: tick,
      },
    );
    expect(intervals[0].ms).toBe(BACKFILL_TICK_MS);
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    expect(tick).toHaveBeenCalledTimes(1);
    expect(cache.values.get(NEXT_TICK_KEY)).toBe(
      new Date(NOW.getTime() + BACKFILL_TICK_MS).toISOString(),
    );
    intervals[0].fn(); // still running: skipped
    expect(tick).toHaveBeenCalledTimes(1);
    resolveTick?.();
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    intervals[0].fn();
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('alerts once a UTC day when ticks keep failing, by error class only', async () => {
    const cache = new FakeCache();
    const alert = vi.fn(async (_entry: LogEntry) => true);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const intervals: Array<{ fn: () => void }> = [];
    startWrappedBackfillScheduler(
      {} as never,
      async () =>
        ({ cache: async () => cache, now: () => NOW, alert }) as never,
      {
        env: { DATABASE_URL: 'postgres://x' },
        setIntervalFn: ((fn: () => void) => {
          intervals.push({ fn });
          return 0 as never;
        }) as never,
        log,
        now: () => NOW.getTime(),
        runTick: async () => {
          throw new Error('connection refused to secret-host');
        },
      },
    );
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    intervals[0].fn();
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    expect(alert).toHaveBeenCalledTimes(1);
    const entry = alert.mock.calls[0][0];
    expect(entry.title).toBe('Wrapped daily refresh is failing');
    expect(entry.description).toContain('Error');
    expect(entry.description).not.toContain('secret-host');
    expect(entry.description).not.toMatch(/backfill/i);
  });

  it('is off without DATABASE_URL', () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const setIntervalFn = vi.fn();
    startWrappedBackfillScheduler({} as never, async () => ({}) as never, {
      env: {},
      setIntervalFn: setIntervalFn as never,
      log,
    });
    expect(setIntervalFn).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('DATABASE_URL'),
    );
  });
});

describe('the backfill over the group snapshot', () => {
  const crowd = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ({
      discordUserId: `2000000000000${String(10000 + from + i)}`,
      meetupId: `s${from + i}`,
      events: [] as EventSummary[],
    }));
  /** Every crowd member at one 2025 event and one 2026 event. */
  const readerFor = (people: FakeMember[]) =>
    new FakeSnapshotReader(
      [
        ev('x25', '2025-04-01T19:00:00-07:00', 'Picnic'),
        ev('x26', '2026-04-01T19:00:00-07:00', 'Board game night'),
      ],
      {
        x25: people.map((p) => p.meetupId),
        x26: people.map((p) => p.meetupId),
      },
    );

  it(`builds ${SNAPSHOT_MEMBERS_PER_TICK} snapshot members a tick, every year, with no Meetup call`, async () => {
    const people = crowd(SNAPSHOT_MEMBERS_PER_TICK + 1);
    const h = await harness({ linked: people });
    h.deps.snapshot = async () => snapshotWrapped(readerFor(people));

    const first = await runBackfillTick(h.deps);
    expect(first).toMatchObject({
      kind: 'ran',
      members: SNAPSHOT_MEMBERS_PER_TICK,
      built: SNAPSHOT_MEMBERS_PER_TICK * 2,
      calls: 0,
      finishedRun: false,
    });
    expect(h.calls.n + h.organizerCalls.n).toBe(0);
    expect(await cachedYears(h, people[0])).toEqual([2025, 2026]);
    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ members: 1, finishedRun: true });
  });

  it('a member missing from the snapshot takes the token path under the token caps', async () => {
    const people = crowd(3);
    const h = await harness({ linked: [...people, ...members] });
    h.deps.snapshot = async () => snapshotWrapped(readerFor(people));
    await runBackfillTick(h.deps);
    await runBackfillTick(h.deps);
    expect(await cachedYears(h, people[2])).toEqual([2025, 2026]);
    // m1 (own token) and m2 (organizer) were read from Meetup.
    expect(h.calls.n).toBeGreaterThan(0);
    expect(h.organizerUsedFor).toContain('m2');
    expect(await cachedYears(h, members[0])).toEqual([2024, 2025, 2026]);
  });

  it('a current-year copy older than the snapshot is rebuilt; a newer one is left', async () => {
    const people = crowd(2);
    const h = await harness({ linked: people });
    const reader = readerFor(people);
    reader.finishedAt = new Date(NOW.getTime() - 60_000);
    h.deps.snapshot = async () => snapshotWrapped(reader);
    await runBackfillTick(h.deps);
    const builtAt = (await h.entries.get(people[0].discordUserId, 2026))
      ?.builtAt;

    // A day later, the snapshot is newer than the copy: rebuilt.
    h.clock.now += RUN_INTERVAL_MS + 1;
    reader.finishedAt = new Date(h.clock.now - 60_000);
    const rebuilt = await runBackfillTick(h.deps);
    expect(rebuilt).toMatchObject({ built: 2, finishedRun: true });
    const after = await h.entries.get(people[0].discordUserId, 2026);
    expect(after?.builtAt).not.toBe(builtAt);

    // Again, but with no new snapshot: everyone is fresh.
    h.clock.now += RUN_INTERVAL_MS + 1;
    expect(await runBackfillTick(h.deps)).toMatchObject({
      built: 0,
      calls: 0,
    });
  });

  it('a no-show marked on our site, then taken back, rebuilds only the copies it is in', async () => {
    const people = crowd(2);
    const h = await harness({ linked: people });
    const reader = readerFor(people);
    reader.finishedAt = new Date(NOW.getTime() - 60_000);
    h.deps.snapshot = async () => snapshotWrapped(reader);
    let missed: [string, string][] = [];
    h.deps.notThere = async () =>
      new NotThere(
        missed.map(([eventId, memberId]) => ({
          eventId,
          memberId,
          onList: true,
          storedCount: 2,
        })),
      );
    const attended = async (i: number) =>
      (await h.entries.get(people[i].discordUserId, 2026))?.stats
        .attendedThisYear;
    const tomorrow = () => {
      h.clock.now += RUN_INTERVAL_MS + 1;
      return runBackfillTick(h.deps);
    };
    await runBackfillTick(h.deps);
    expect(await attended(0)).toBe(1);

    // Both were at that event, so both copies hold it; 2025 is left alone.
    missed = [['x26', 's0']];
    expect(await tomorrow()).toMatchObject({ built: 2 });
    expect(await attended(0)).toBe(0);
    expect(await attended(1)).toBe(1);
    expect(await tomorrow()).toMatchObject({ built: 0 });

    // Corrected, or the switch turned off again: as before the mark.
    h.deps.notThere = async () => undefined;
    expect(await tomorrow()).toMatchObject({ built: 2 });
    expect(await attended(0)).toBe(1);
  });

  it('our marks unreadable: the tick ends and every copy stays', async () => {
    const people = crowd(1);
    const h = await harness({ linked: people });
    h.deps.snapshot = async () => snapshotWrapped(readerFor(people));
    h.deps.notThere = () => Promise.reject(new Error('marks are down'));
    expect(await runBackfillTick(h.deps)).toMatchObject({
      built: 0,
      finishedRun: false,
    });
    expect(await cachedYears(h, people[0])).toEqual([]);
    expect(h.alert).toHaveBeenCalledTimes(1);
  });

  it('a failing snapshot leaves every member on the token path', async () => {
    const h = await harness();
    h.deps.snapshot = async () => {
      throw new Error('pg down');
    };
    const first = await runBackfillTick(h.deps);
    expect(first).toMatchObject({ kind: 'ran' });
    expect(h.calls.n + h.organizerCalls.n).toBeGreaterThan(0);
  });

  it('isFresh with a snapshot time: the current year is fresh only when built after it', () => {
    const at = new Date('2026-12-10T06:00:00Z');
    const copy = (builtAt: string) => ({
      meetupId: 'm',
      builtAt,
      statsVersion: WRAPPED_STATS_VERSION,
      stats: {} as never,
      companions: { named: [], otherCount: 0 },
    });
    expect(isFresh(copy('2026-12-10T07:00:00Z'), 'm', 2026, NOW, at)).toBe(
      true,
    );
    expect(isFresh(copy('2026-12-10T05:00:00Z'), 'm', 2026, NOW, at)).toBe(
      false,
    );
    // A past year keeps its own rule.
    expect(isFresh(copy('2026-01-02T09:00:00Z'), 'm', 2025, NOW, at)).toBe(
      true,
    );
  });
});

describe('the backfill over the snapshot: per-member path (#156 review)', () => {
  const people = [
    {
      discordUserId: '300000000000000001',
      meetupId: 'p1',
      events: [] as EventSummary[],
    },
  ];
  const reader = () =>
    new FakeSnapshotReader(
      [ev('y26', '2026-04-01T19:00:00-07:00', 'Board game night')],
      { y26: ['p1'] },
    );

  it('a token-only member keeps the 7-day rule: a 1-day-old copy older than the snapshot is not rebuilt', async () => {
    const h = await harness({ linked: [...people, members[1]] });
    const r = reader();
    r.finishedAt = new Date(NOW.getTime() - 60_000);
    h.deps.snapshot = async () => snapshotWrapped(r);
    // m2 (not in the snapshot) has fresh token copies from yesterday.
    for (const year of [2025, 2026]) {
      // eslint-disable-next-line no-await-in-loop -- test setup
      await h.entries.put(
        members[1].discordUserId,
        year,
        {
          meetupId: 'm2',
          builtAt: new Date(NOW.getTime() - 24 * 60 * 60_000).toISOString(),
          statsVersion: WRAPPED_STATS_VERSION,
          stats: { activeYears: [2025] } as never,
          companions: { named: [], otherCount: 0 },
        },
        NOW,
      );
    }
    const outcome = await runBackfillTick(h.deps);
    expect(outcome).toMatchObject({ kind: 'ran', finishedRun: true });
    expect(h.organizerUsedFor).not.toContain('m2');
    expect(h.calls.n + h.organizerCalls.n).toBe(0);
    expect(
      (await h.entries.get(people[0].discordUserId, 2026))?.builtFrom,
    ).toBe('snapshot');
  });

  it('a member flagged as undercounted gets every snapshot-built year rebuilt on the token path', async () => {
    const flagged = { ...members[1], meetupId: 'm2' };
    const h = await harness({ linked: [flagged] });
    const r = new FakeSnapshotReader(
      [ev('b1', '2025-07-04T10:00:00-07:00', 'Picnic')],
      { b1: ['m2'] },
    );
    h.deps.snapshot = async () => snapshotWrapped(r);
    await runBackfillTick(h.deps);
    expect((await h.entries.get(flagged.discordUserId, 2025))?.builtFrom).toBe(
      'snapshot',
    );

    // Their own token counted more than the snapshot holds (an on-demand build).
    await r.flagUndercounted('m2', 1, 9);
    h.clock.now += RUN_INTERVAL_MS + 1;
    await runBackfillTick(h.deps);
    expect(h.organizerUsedFor).toContain('m2');
    const rebuilt = await h.entries.get(flagged.discordUserId, 2025);
    expect(rebuilt?.builtFrom).toBeUndefined();
  });
});

describe('snapshot-first sweep (#156 follow-up)', () => {
  // Interleaved ids: a token-path member (not in the snapshot) first, then
  // snapshot members, then more token-path members.
  const snap = (i: number) => ({
    discordUserId: `40000000000000${String(1000 + i * 2)}`,
    meetupId: `sn${i}`,
    events: [] as EventSummary[],
  });
  const token = (i: number) => ({
    discordUserId: `40000000000000${String(999 + i * 2)}`,
    meetupId: `tk${i}`,
    token: `tok${i}`,
    events: [ev(`t${i}`, '2026-02-01T19:00:00-08:00', 'Trivia')],
  });
  const snapshotMembers = Array.from({ length: 10 }, (_, i) => snap(i));
  const tokenMembers = Array.from({ length: 6 }, (_, i) => token(i));
  const readerFor = () =>
    new FakeSnapshotReader(
      [ev('s26', '2026-04-01T19:00:00-07:00', 'Board game night')],
      { s26: snapshotMembers.map((m) => m.meetupId) },
    );

  it('builds every snapshot member in tick 1 despite token members before them, then drains token members', async () => {
    const h = await harness({ linked: [...tokenMembers, ...snapshotMembers] });
    h.deps.snapshot = async () => snapshotWrapped(readerFor());

    const first = await runBackfillTick(h.deps);
    expect(first).toMatchObject({
      kind: 'ran',
      members: 10 + MEMBERS_PER_TICK,
      deferred: 6,
      finishedRun: false,
    });
    for (const m of snapshotMembers) {
      // eslint-disable-next-line no-await-in-loop -- a few reads
      expect((await h.entries.get(m.discordUserId, 2026))?.builtFrom).toBe(
        'snapshot',
      );
    }
    const builtTokens = await Promise.all(
      tokenMembers.map((m) => h.entries.get(m.discordUserId, 2026)),
    );
    expect(builtTokens.filter(Boolean)).toHaveLength(MEMBERS_PER_TICK);

    const second = await runBackfillTick(h.deps);
    expect(second).toMatchObject({ members: 2, finishedRun: true });
    expect((await h.store.lastFinishedRun())?.membersDone).toBe(16);
  });

  it('a snapshot read error ends the tick: no token-path build, cursor unmoved', async () => {
    const h = await harness({ linked: [...tokenMembers, ...snapshotMembers] });
    const reader = readerFor();
    h.deps.snapshot = async () => snapshotWrapped(reader);
    // Ready and dated, then unreadable for the members.
    const failing = snapshotWrapped(reader);
    h.deps.snapshot = async () => ({
      ...failing,
      sources: async () => {
        throw new TypeError('pg down');
      },
    });
    const outcome = await runBackfillTick(h.deps);
    expect(outcome).toMatchObject({
      kind: 'ran',
      members: 0,
      finishedRun: false,
    });
    expect(h.calls.n + h.organizerCalls.n).toBe(0);
    expect((await h.store.openRun())?.cursor).toBeUndefined();
    // Not silent: the once-a-day alert and the card's last error.
    expect(h.alert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Wrapped daily refresh is failing' }),
    );
    expect(
      JSON.parse((await h.cache.get(LAST_ERROR_KEY)) ?? '{}'),
    ).toMatchObject({ error: 'TypeError' });
    await runBackfillTick(h.deps);
    expect(h.alert).toHaveBeenCalledTimes(1);

    // Readable again: the next tick clears the card's last error.
    h.deps.snapshot = async () => snapshotWrapped(reader);
    await runBackfillTick(h.deps);
    expect(await h.cache.get(LAST_ERROR_KEY)).toBeUndefined();
  });
});
