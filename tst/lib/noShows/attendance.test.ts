import { afterEach, describe, expect, it, vi } from 'vitest';

import { GqlMeetupClient } from '../../../src/lib/client/meetup/gqlClient.js';
import { Event, Rsvp } from '../../../src/lib/client/meetup/types.js';
import { FEATURES } from '../../../src/lib/features/flags.js';
import { PostgresFeatureFlagRepository } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresNoShowSourcesRepository } from '../../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { getBadgeCounts } from '../../../src/lib/helpers/badgeCounts.js';
import {
  WhereHaveWeMetDeps,
  findSharedEvents,
} from '../../../src/lib/helpers/whereHaveWeMet.js';
import { attendedCount } from '../../../src/lib/hostingPath/progress.js';
import {
  LeaderboardView,
  createLeaderboardLoader,
} from '../../../src/lib/leaderboard/leaderboard.js';
import {
  AttendanceFact,
  NOT_THERE_DEADLINE_MS,
  NotThere,
  SHARED_READ_GIVE_UP_MS,
  notThereFrom,
  notThereOrNone,
  readNotThere,
  wasNotThere,
  withoutNoShows,
} from '../../../src/lib/noShows/attendance.js';
import {
  NoShowFactsDeps,
  openAttendanceFacts,
  openNoShowSiteFacts,
} from '../../../src/lib/noShows/facts.js';
import { Known } from '../../../src/lib/noShows/merge.js';
import { buildHallOfFameReport } from '../../../src/lib/reports/hallOfFameReport.js';
import { MonthData } from '../../../src/lib/reports/meetupMonth.js';
import { notThereInMonth } from '../../../src/lib/reports/noShowSources.js';
import { SnapshotRun } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import {
  RetentionAggregates,
  createRetentionLoader,
} from '../../../src/lib/retention/retention.js';
import {
  buildWrappedYear,
  noShowPrint,
} from '../../../src/lib/wrapped/build.js';
import { fakeSiteFacts } from '../../fixtures/meetup/siteFacts.js';

// The no-show switch as it ships: Off.
vi.mock(
  '../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  async () => (await import('../../fixtures/flagsOff.js')).flagsOff(),
);

const SINCE = new Date('2026-09-01T00:00:00Z');
const at = { eventId: 'e1', memberId: 'm1' };
const decided = (counts: boolean, over: object = {}) => ({
  ...at,
  counts,
  meetupSaid: 'attended' as const,
  siteSaid: 'no-show' as const,
  ...over,
});
const forgiveness = (forgiven: boolean) => ({
  ...at,
  forgiven,
  role: 'host' as const,
});

const fact = (over: Partial<AttendanceFact> = {}): AttendanceFact => ({
  ...at,
  title: 'Board games',
  status: 'PAST',
  dateTime: new Date('2026-09-10T02:00:00Z'),
  storedCount: 5,
  meetup: 'yes',
  site: 'no-show',
  ...over,
});
/** These pairs were marked a no-show, each still on Meetup's list. */
const missing = (...pairs: [string, string][]) =>
  notThereFrom(
    SINCE,
    pairs.map(([eventId, memberId]) => fact({ eventId, memberId })),
  );
const reads = (notThere: NotThere | undefined) => async () => notThere;
const down = () => Promise.reject(new Error('marks are down'));

const ev = (id: string, dateTime = '2026-09-09T19:00:00-07:00') => ({
  id,
  title: `Sample ${id}`,
  dateTime,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
});

describe('wasNotThere', () => {
  it.each<[string, Known, boolean]>([
    ['nothing said', { meetup: 'yes' }, false],
    ['checked in', { meetup: 'yes', site: 'here' }, false],
    ['not sure', { meetup: 'yes', site: 'not-sure' }, false],
    ['marked a no-show here', { meetup: 'yes', site: 'no-show' }, true],
    ['on no Meetup list', { site: 'no-show' }, true],
    ['forgiven by a host', { meetup: 'yes', site: 'forgiven' }, true],
    [
      'forgiven by leadership',
      { meetup: 'yes', site: 'no-show', forgiveness: forgiveness(true) },
      true,
    ],
    [
      'Meetup says they came, undecided',
      { meetup: 'attended', site: 'no-show' },
      true,
    ],
    [
      'Meetup says they came, leadership counts it',
      { meetup: 'attended', site: 'no-show', decision: decided(true) },
      true,
    ],
    [
      'Meetup says they came, leadership agrees',
      { meetup: 'attended', site: 'no-show', decision: decided(false) },
      false,
    ],
    [
      'Meetup says they came, forgiven but never counted',
      { meetup: 'attended', site: 'forgiven' },
      true,
    ],
    [
      'Meetup says they came, counted and then forgiven',
      {
        meetup: 'attended',
        site: 'no-show',
        decision: decided(true),
        forgiveness: forgiveness(true),
      },
      true,
    ],
    [
      'Meetup says they came, they were there, then forgiven at check-in',
      { meetup: 'attended', site: 'forgiven', decision: decided(false) },
      false,
    ],
    [
      'only a late drop-out, Meetup says they came, forgiven',
      {
        meetup: 'attended',
        drop: { ...at, timing: 'inside', eventMoved: false, isHost: false },
        forgiveness: forgiveness(true),
      },
      false,
    ],
  ])('%s', (_name, known, expected) => {
    expect(wasNotThere(known)).toBe(expected);
  });
});

describe('notThereFrom', () => {
  it.each<[string, Partial<AttendanceFact>, boolean]>([
    ['a held event after the switch', {}, true],
    ['before the switch was first on', { dateTime: SINCE }, false],
    [
      'held, but not past in the daily snapshot yet',
      { status: 'ACTIVE' },
      true,
    ],
    ['cancelled on Meetup', { status: 'CANCELLED' }, false],
    ['renamed cancelled', { title: 'CANCELLED: Hike' }, false],
  ])('%s', (_name, over, expected) => {
    expect(notThereFrom(SINCE, [fact(over)]).has('e1', 'm1')).toBe(expected);
  });
});

describe('NotThere', () => {
  it('takes each listed person out of a count once, and nobody Meetup already took out', () => {
    // The snapshot holds 5; two of them are marked here.
    const two = notThereFrom(SINCE, [
      fact(),
      fact({ memberId: 'm2' }),
      // On no list: in none of Meetup's totals.
      fact({ memberId: 'm3', meetup: undefined }),
    ]);
    expect(two.countAt('e1', 5)).toBe(3);
    // Meetup's newer total has lost one, then both.
    expect(two.countAt('e1', 4)).toBe(3);
    expect(two.countAt('e1', 3)).toBe(3);
    // It grew: a late yes.
    expect(two.countAt('e1', 6)).toBe(4);
    expect(two.countAt('e1', 0)).toBe(0);
    expect(two.countAt('other', 7)).toBe(7);
    expect(two.missedBy('m1')).toEqual(['e1']);
    expect(two.missedBy('m9')).toEqual([]);
  });

  it('prints another value whenever who is out changes, in any order, and nothing for nobody', () => {
    const a = missing(['e1', 'm1'], ['e2', 'm1']);
    expect(a.print()).toBe(missing(['e2', 'm1'], ['e1', 'm1']).print());
    expect(a.print()).not.toBe(missing(['e1', 'm1']).print());
    expect(a.print(new Set(['e1']))).toBe(missing(['e1', 'm1']).print());
    expect(missing().print()).toBe('');
  });

  it('leaves an unknown attendance unknown, and everything as it is with the switch off', () => {
    const events = [{ id: 'e1', attendance: 5 }, { id: 'e1' }];
    expect(withoutNoShows(events, missing(['e1', 'm1']))).toEqual([
      { id: 'e1', attendance: 4 },
      { id: 'e1' },
    ]);
    expect(withoutNoShows(events, undefined)).toBe(events);
  });
});

describe('reading our marks', () => {
  const feature = FEATURES['no-shows-both-sources'] as { built: boolean };
  afterEach(() => {
    feature.built = true;
  });
  const deps = (stages: Record<string, string>) => {
    const forAttendance = vi.fn(async () => [fact()]);
    const sources = vi.fn(async () => ({ forAttendance }));
    const made = {
      flags: async () => ({
        get: async (key: string) => ({
          stage: stages[key] ?? 'off',
          percent: 100,
        }),
        firstOnAt: async () => SINCE,
      }),
      sources,
    } as unknown as NoShowFactsDeps;
    return { made, sources, forAttendance };
  };
  const ON = { 'no-shows-both-sources': 'on', 'check-in': 'on' };

  it('taken back to not built: nothing is read, whatever is stored', async () => {
    feature.built = false;
    const { made, sources } = deps(ON);
    expect(await openAttendanceFacts(undefined, made)).toBeUndefined();
    expect(sources).not.toHaveBeenCalled();
    expect(await readNotThere()).toBeUndefined();
  });

  it.each([
    ['the switch off', { 'check-in': 'on' }],
    [
      'the switch on for some',
      { ...ON, 'no-shows-both-sources': 'leadership' },
    ],
    ['check-in off again', { ...ON, 'check-in': 'off' }],
  ])('%s: none of our tables is read', async (_name, stages) => {
    const { made, sources } = deps(stages);
    expect(await openAttendanceFacts(undefined, made)).toBeUndefined();
    expect(sources).not.toHaveBeenCalled();
  });

  it('on: one read, whoever is asked about', async () => {
    const { made, forAttendance } = deps(ON);
    expect(await openAttendanceFacts(undefined, made)).toEqual({
      since: SINCE,
      about: [fact()],
    });
    expect(forAttendance).toHaveBeenCalledTimes(1);
  });

  it('puts its limit on every read; a staff report reads the switches without one', async () => {
    const limit = { timeoutMs: 1_000 };
    const { made, forAttendance } = deps(ON);
    const flags = await made.flags();
    const get = vi.spyOn(flags, 'get');
    const firstOnAt = vi.spyOn(flags, 'firstOnAt');
    const same = { ...made, flags: async () => flags };
    await openAttendanceFacts(limit, same);
    expect(get.mock.calls).toEqual([
      ['no-shows-both-sources', limit],
      ['check-in', limit],
    ]);
    expect(firstOnAt).toHaveBeenCalledWith('no-shows-both-sources', limit);
    expect(forAttendance).toHaveBeenCalledWith(limit);

    get.mockClear();
    firstOnAt.mockClear();
    expect(await openNoShowSiteFacts(same)).toBeDefined();
    for (const [, given] of [...get.mock.calls, ...firstOnAt.mock.calls]) {
      expect(given).toBeUndefined();
    }
    // A switch that cannot be read still stops the report.
    get.mockRejectedValue(new Error('no answer'));
    await expect(openNoShowSiteFacts(same)).rejects.toThrow('no answer');
  });

  describe('shared by the pages', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    /** `flagsRead` answers each time a read asks for the switches. */
    const production = (flagsRead: () => Promise<unknown>) => {
      vi.useFakeTimers();
      vi.spyOn(PostgresNoShowSourcesRepository, 'instance').mockResolvedValue({
        forAttendance: async () => [fact()],
      } as unknown as PostgresNoShowSourcesRepository);
      return vi
        .spyOn(PostgresFeatureFlagRepository, 'instance')
        .mockImplementation(
          flagsRead as () => Promise<PostgresFeatureFlagRepository>,
        );
    };
    const flags = {
      get: async () => ({ stage: 'on', percent: 100 }),
      firstOnAt: async () => SINCE,
    };
    /** One page: it stops waiting after its own second. */
    const page = async () => {
      const answer = notThereOrNone();
      await vi.advanceTimersByTimeAsync(NOT_THERE_DEADLINE_MS);
      return answer;
    };

    it('a read that never answers is given up on, and a later page gets our marks', async () => {
      let late: (value: unknown) => void = () => undefined;
      const asked = production(() => Promise.resolve(flags));
      asked.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      );
      expect(await page()).toBeUndefined();
      // Still the same read: nobody starts another one yet.
      expect(await page()).toBeUndefined();
      expect(asked).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SHARED_READ_GIVE_UP_MS);
      expect((await page())?.has('e1', 'm1')).toBe(true);
      // Its late answer changes nothing for the pages after it.
      late({ ...flags, get: async () => ({ stage: 'off', percent: 0 }) });
      expect((await page())?.has('e1', 'm1')).toBe(true);
    });

    it('while nothing answers, at most one new read starts per give-up', async () => {
      const asked = production(() => new Promise(() => {}));
      const pages: Promise<unknown>[] = [];
      for (let ms = 0; ms < 3 * SHARED_READ_GIVE_UP_MS; ms += 100) {
        pages.push(notThereOrNone());
        // eslint-disable-next-line no-await-in-loop
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(asked).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(SHARED_READ_GIVE_UP_MS);
      await Promise.all(pages);
    });
  });

  it('a failed read leaves a page with Meetup’s numbers', async () => {
    expect(await notThereOrNone(down)).toBeUndefined();
  });
});

describe('the three-event bar', () => {
  const store = {
    isReady: async () => true,
    memberEvents: async () => [ev('e1'), ev('e2'), ev('e3')],
  } as unknown as Parameters<typeof attendedCount>[0];

  it('does not count an event they were marked a no-show at', async () => {
    const out = missing(['e1', 'm1'], ['e2', 'm2']);
    expect(await attendedCount(store, 'm1', reads(out))).toBe(2);
    expect(await attendedCount(store, 'm3', reads(out))).toBe(3);
  });

  it('is today’s number with the switch off and when our marks cannot be read, never 0', async () => {
    expect(await attendedCount(store, 'm1')).toBe(3);
    expect(await attendedCount(store, 'm1', down)).toBe(3);
  });
});

describe('where have we met', () => {
  const deps = (notThere?: () => Promise<NotThere | undefined>) =>
    ({
      myPastEvents: async () => ({
        meetupId: 'm1',
        events: [ev('e1'), ev('e2'), ev('e3')],
      }),
      attendeeIds: async () => ['m1', 'm2'],
      notThere,
    }) as unknown as WhereHaveWeMetDeps;
  const ids = async (notThere?: () => Promise<NotThere | undefined>) => {
    const found = await findSharedEvents(deps(notThere), 'm2');
    return found.kind === 'found' ? found.shared.map((e) => e.id) : found;
  };

  it('leaves out an event either of them missed', async () => {
    expect(
      await ids(reads(missing(['e1', 'm1'], ['e2', 'm2'], ['e3', 'm9']))),
    ).toEqual(['e3']);
    expect(await ids()).toEqual(['e1', 'e2', 'e3']);
    expect(await ids(down)).toEqual(['e1', 'e2', 'e3']);
  });

  it('says so only when it did: not with the switch off, nor when it cannot be read', async () => {
    const found = (read?: () => Promise<NotThere | undefined>) =>
      findSharedEvents(deps(read), 'm2');
    expect(await found(reads(missing()))).toHaveProperty(
      'withoutNoShows',
      true,
    );
    expect(await found()).not.toHaveProperty('withoutNoShows');
    expect(await found(down)).not.toHaveProperty('withoutNoShows');
  });
});

describe('badges', () => {
  /** `live`: the member's own past events as Meetup has them now. */
  const setup = (live: string[] | Error) => {
    const listed = vi.fn(async () => {
      if (live instanceof Error) {
        throw live;
      }
      return { meetupId: 'm1', events: live.map((id) => ev(id)) };
    });
    const client = {
      getUserInfo: async () => ({ self: { id: 'm1' } }),
      getSelfPastRsvpCount: async () => {
        return live instanceof Error ? 5 : live.length;
      },
      getSelfPastRsvpEvents: listed,
      getGroupEvents: async () => ({
        groupByUrlname: {
          id: 'g',
          events: {
            edges: [],
            pageInfo: { hasNextPage: false, endCursor: null },
            totalCount: 0,
          },
        },
      }),
    } as unknown as GqlMeetupClient;
    return { client, listed };
  };
  const FIVE = ['e1', 'e2', 'e3', 'e4', 'e5'];
  const out = missing(['e1', 'm1'], ['e2', 'm2']);

  it('leaves out their own no-shows, and says what Meetup counts', async () => {
    const { client } = setup(FIVE);
    expect(await getBadgeCounts(client, reads(out))).toMatchObject({
      attendedCount: 4,
      attendedOnMeetup: 5,
    });
  });

  it('takes nobody out twice when Meetup already did', async () => {
    const { client } = setup(FIVE.slice(1));
    const counts = await getBadgeCounts(client, reads(out));
    expect(counts.attendedCount).toBe(4);
    expect(counts).not.toHaveProperty('attendedOnMeetup');
  });

  it('counts a mark at an event the daily snapshot does not have as past yet', async () => {
    const { client } = setup(FIVE);
    const early = notThereFrom(SINCE, [
      fact({ status: 'ACTIVE', meetup: undefined, storedCount: 0 }),
    ]);
    expect((await getBadgeCounts(client, reads(early))).attendedCount).toBe(4);
  });

  it('asks Meetup nothing more for someone without a mark, or with the switch off', async () => {
    const { client, listed } = setup(FIVE);
    const others = missing(['e1', 'm2']);
    for (const read of [reads(others), undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const counts = await getBadgeCounts(client, read);
      expect(counts.attendedCount).toBe(5);
      expect(counts).not.toHaveProperty('attendedOnMeetup');
      expect(counts).not.toHaveProperty('marksUnread');
    }
    expect(listed).not.toHaveBeenCalled();
  });

  it('our marks unreadable: Meetup’s count, and it says that it is not checked', async () => {
    const { client, listed } = setup(FIVE);
    expect(await getBadgeCounts(client, down)).toEqual({
      attendedCount: 5,
      hostedCount: 0,
      marksUnread: true,
    });
    expect(listed).not.toHaveBeenCalled();
  });

  it('their events unreadable: the lowest it can be, so no badge is given, and none is taken', async () => {
    const { client } = setup(new Error('Meetup is down'));
    expect(await getBadgeCounts(client, reads(out))).toMatchObject({
      attendedCount: 4,
      attendedOnMeetup: 5,
    });
  });
});

const run: SnapshotRun = {
  id: 1,
  trigger: 'job',
  kind: 'incremental',
  startedAt: new Date('2026-11-17T08:00:00Z'),
  finishedAt: new Date('2026-11-17T09:00:00Z'),
  listedAt: new Date('2026-11-17T08:00:00Z'),
  eventsListed: 1,
  eventsFetched: 1,
  rsvpsStored: 1,
  failed: 0,
  requests: 1,
  lastError: undefined,
};
const snapshot = async () => ({
  hasFinishedFull: async () => true,
  lastFinishedRun: async () => run,
  lastCompleteListing: async () => run.listedAt,
});
const now = () => new Date('2026-11-17T18:00:00Z');

describe('the leaderboard', () => {
  const load = async (notThere?: () => Promise<NotThere | undefined>) =>
    (await createLeaderboardLoader({
      store: async () => ({
        hostedEvents: async () => [
          {
            id: 'e1',
            title: 'Games',
            status: 'PAST' as const,
            hostIds: ['h1'],
            day: '2026-09-09',
            attendance: 5,
          },
        ],
        hostNames: async () => new Map<string, string>(),
        medals: async () => [],
        awardedMonths: async () => new Set<string>(),
        award: async () => undefined,
      }),
      snapshot,
      now,
      notThere,
    }).load()) as LeaderboardView;

  it('counts attendees without them, and the event itself still counts as hosted', async () => {
    const out = await load(reads(missing(['e1', 'm1'])));
    const off = await load();
    expect(out.events.map((e) => e.attendance)).toEqual([4]);
    expect(off.events.map((e) => e.attendance)).toEqual([5]);
    expect((await load(down)).events).toEqual(off.events);
  });
});

describe('retention', () => {
  const setup = () => {
    const state: { read: () => Promise<NotThere | undefined> } = {
      read: reads(undefined),
    };
    const aggregates = vi.fn(
      async (_pairs?: { eventIds: string[]; memberIds: string[] }) =>
        ({ cohorts: [] }) as unknown as RetentionAggregates,
    );
    const loader = createRetentionLoader({
      store: async () => ({ aggregates }),
      snapshot,
      now,
      notThere: () => state.read(),
    });
    return { state, aggregates, loader };
  };

  it('a mark made or corrected shows at once, without a new snapshot', async () => {
    const { state, aggregates, loader } = setup();
    await loader.load();
    expect(aggregates).toHaveBeenLastCalledWith(undefined);
    state.read = reads(missing(['e1', 'm1']));
    await loader.load();
    await loader.load();
    expect(aggregates).toHaveBeenCalledTimes(2);
    expect(aggregates).toHaveBeenLastCalledWith({
      eventIds: ['e1'],
      memberIds: ['m1'],
    });
    state.read = reads(missing());
    await loader.load();
    expect(aggregates).toHaveBeenCalledTimes(3);
    expect(aggregates).toHaveBeenLastCalledWith({
      eventIds: [],
      memberIds: [],
    });
  });

  it('says whether our no-shows are left out, also when nobody is marked', async () => {
    const { state, loader } = setup();
    expect(await loader.load()).not.toHaveProperty('withoutNoShows');
    state.read = reads(missing());
    expect(await loader.load()).toHaveProperty('withoutNoShows', true);
    state.read = reads(undefined);
    expect(await loader.load()).not.toHaveProperty('withoutNoShows');

    const unread = setup();
    unread.state.read = down;
    expect(await unread.loader.load()).not.toHaveProperty('withoutNoShows');
  });

  it('when our marks cannot be read, the page keeps its last numbers, or shows Meetup’s', async () => {
    const { state, aggregates, loader } = setup();
    state.read = reads(missing(['e1', 'm1']));
    const before = await loader.load();
    state.read = down;
    expect(await loader.load()).toBe(before);
    expect(aggregates).toHaveBeenCalledTimes(1);

    const first = setup();
    first.state.read = down;
    expect(await first.loader.load()).toMatchObject({ ready: true });
    first.state.read = reads(missing(['e1', 'm1']));
    await first.loader.load();
    expect(first.aggregates).toHaveBeenCalledTimes(2);
  });
});

describe('Wrapped', () => {
  const sources = {
    events: [ev('e1'), ev('e2'), ev('e3')],
    hosted: [{ ...ev('h1'), attendance: 5 }],
  };
  const lists: Record<string, string[]> = {
    e1: ['m1', 'm2'],
    e2: ['m1', 'm2'],
    e3: ['m1', 'm2'],
  };
  const build = (notThere?: () => Promise<NotThere | undefined>) =>
    buildWrappedYear(
      {
        attendees: async (events) => ({
          byEvent: Object.fromEntries(
            events.map((e) => [e.id, lists[e.id] ?? []]),
          ),
          partial: new Set<string>(),
        }),
        findByMeetupId: async (id: string) => {
          return id === 'm2' ? ({ discordUserId: 'd2' } as never) : undefined;
        },
        isPresent: async () => true,
        now: () => new Date('2026-12-10T20:00:00Z'),
        notThere,
      },
      'm1',
      2026,
      sources,
    );

  it('leaves out events they missed, people who missed one of theirs, and guests who did not come', async () => {
    const off = await build();
    expect(off.stats.attendedThisYear).toBe(3);
    expect(off.companions.named).toEqual([
      expect.objectContaining({ discordUserId: 'd2', sharedCount: 3 }),
    ]);
    expect(off.stats.hosting?.topThisYear[0].attendance).toBe(5);
    expect(off).not.toHaveProperty('noShows');

    const out = missing(['e1', 'm1'], ['e2', 'm2'], ['h1', 'm7']);
    const on = await build(reads(out));
    expect(on.stats.attendedThisYear).toBe(2);
    expect(on.companions.named).toEqual([
      expect.objectContaining({ discordUserId: 'd2', sharedCount: 1 }),
    ]);
    // They hosted it all the same: one guest fewer.
    expect(on.stats.hosting).toMatchObject({ thisYear: 1 });
    expect(on.stats.hosting?.topThisYear[0].attendance).toBe(4);
    expect(on.noShows).toBe(noShowPrint(sources, 2026, out));

    // Shown, but marked as not to be stored.
    expect(off).not.toHaveProperty('marksUnread');
    expect(on).not.toHaveProperty('marksUnread');
    expect(await build(down)).toEqual({ ...off, marksUnread: true });
  });

  it('a year’s copy does not depend on later no-shows, nor on other people’s events', () => {
    const out = missing(['e1', 'm1'], ['elsewhere', 'm9']);
    expect(noShowPrint(sources, 2025, out)).toBe('');
    expect(noShowPrint(sources, 2026, out)).toBe(missing(['e1', 'm1']).print());
    expect(noShowPrint(sources, 2026, undefined)).toBe('');
  });
});

describe('the staff Hall of Fame', () => {
  const event = {
    ...ev('e1', '2026-09-09T19:00:00-07:00'),
    maxTickets: 10,
    status: 'PAST',
    eventHosts: [{ member: { id: 'h1', name: 'Sample host', memberUrl: '' } }],
  } as unknown as Event;
  const rsvp = (id: string, status: string) =>
    ({ member: { id, name: `Sample ${id}`, memberUrl: '' }, status }) as Rsvp;
  const data: MonthData = {
    events: [event],
    rsvps: new Map([
      [
        'e1',
        [
          rsvp('m1', 'YES'),
          rsvp('m2', 'ATTENDED'),
          rsvp('m3', 'ATTENDED'),
          rsvp('m4', 'NO_SHOW'),
          rsvp('m5', 'YES'),
        ],
      ],
    ]),
  };
  const asOf = new Date('2026-10-01T07:00:00Z');
  const client = {
    getGroupEvents: async () => ({
      groupByUrlname: {
        events: {
          edges: [],
          pageInfo: { hasNextPage: false, endCursor: '' },
          totalCount: 0,
        },
      },
    }),
  } as unknown as GqlMeetupClient;
  const attendance = async (notThere?: ReadonlySet<string>) =>
    (
      await buildHallOfFameReport(
        client,
        { year: 2026, month: 9 },
        data,
        asOf,
        notThere,
      )
    ).hosts[0].events[0].attendance;

  it('counts by the same rule, and as Meetup does without our side', async () => {
    const out = await notThereInMonth(
      data,
      fakeSiteFacts({
        marks: [
          ['e1', 'm1', 'no-show'],
          // Meetup says attended: one undecided, one leadership cleared.
          ['e1', 'm2', 'no-show'],
          ['e1', 'm3', 'no-show'],
          ['e1', 'm4', 'no-show'],
        ],
        decisions: [decided(false, { memberId: 'm3' })],
      }),
      asOf,
    );
    expect(await attendance()).toBe(4);
    expect(await attendance(out)).toBe(2);
  });

  it('nothing before the switch was first on', async () => {
    const out = await notThereInMonth(
      data,
      fakeSiteFacts({
        since: new Date('2026-09-20T00:00:00Z'),
        marks: [['e1', 'm1', 'no-show']],
      }),
      asOf,
    );
    expect(await attendance(out)).toBe(4);
  });
});
