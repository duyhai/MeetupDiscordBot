import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BanHitSource,
  BanSighting,
  BanWatchEntry,
  isDiscordSource,
} from '../../../../src/lib/bans/types.js';
import {
  BanHit,
  BanReportRun,
  banHitClaim,
  banHitFromClaim,
  reportBanHits,
  storeBanHits,
} from '../../../../src/lib/bans/watch/alert.js';
import {
  BAN_WATCH_DEADLINE_MS,
  BAN_WATCH_PENDING_MS,
  BAN_WATCH_RSVP_LOOKUP_MAX,
  BAN_WATCH_SERVER_LOOKUP_MAX,
  BanWatchDailyDeps,
  lookupWindow,
  runBanWatchDaily,
  runBanWatchDailySafely,
  StoredLink,
} from '../../../../src/lib/bans/watch/daily.js';
import {
  MEMBERSHIP_STATUSES,
  MeetupGroupMember,
} from '../../../../src/lib/client/meetup/types.js';
import {
  BanLiveDeps,
  checkBanLive,
} from '../../../../src/lib/bans/watch/live.js';
import { fakeAlertDeps } from './fakeHitStore.js';

const NOW = new Date('2026-12-23T18:00:00Z');
const DISCORD = '111111111111111111';
const OTHER_DISCORD = '222222222222222222';

const member = (id: string, name: string | null = null): MeetupGroupMember => ({
  id,
  name,
  username: null,
  memberPhoto: null,
  status: 'ACTIVE',
});

const BAN: BanWatchEntry = {
  banId: 7,
  meetupIds: ['1001', '1002'],
  discordIds: [],
  names: ['Test Person'],
};

type RsvpAnswer = Awaited<ReturnType<BanWatchDailyDeps['upcomingRsvpsOf']>>;

/** An RSVP read that went through for every member asked. */
const rsvpsOk =
  (rsvps: { eventId: string; memberId: string }[] = []) =>
  async (ids: readonly string[]): Promise<RsvpAnswer> => ({
    rsvps,
    read: ids,
    failed: [],
  });

type ServerAnswer = Awaited<ReturnType<BanWatchDailyDeps['inServer']>>;

/** A server read that got an answer for everyone asked: these are in it. */
const serverHas =
  (...present: string[]) =>
  async (ids: readonly string[]): Promise<ServerAnswer> => ({
    found: ids.filter((id) => present.includes(id)),
    absent: ids.filter((id) => !present.includes(id)),
    asked: ids,
    failed: 0,
  });

/** An RSVP read that fails for `bad` every time and answers for the rest. */
const rsvpsFailing =
  (...bad: string[]) =>
  async (ids: readonly string[]): Promise<RsvpAnswer> => ({
    rsvps: [],
    read: ids.filter((id) => !bad.includes(id)),
    failed: ids.filter((id) => bad.includes(id)),
  });

function fakeDeps(over: Partial<BanWatchDailyDeps> = {}) {
  const reported: BanHit[][] = [];
  const cursor: { value: string | undefined } = { value: undefined };
  const serverCursor: { value: string | undefined } = { value: undefined };
  const failures = new Map<string, number>();
  const deps = {
    enabled: vi.fn(async () => true),
    watchList: vi.fn(async () => [BAN]),
    clock: vi.fn(async () => NOW),
    upcomingRsvpsOf: vi.fn(rsvpsOk()),
    fetchPending: vi.fn(
      async (): Promise<readonly MeetupGroupMember[] | undefined> => [],
    ),
    linkedAccounts: vi.fn(async (): Promise<StoredLink[]> => []),
    inServer: vi.fn(serverHas()),
    serverCursor: vi.fn(async () => serverCursor.value),
    saveServerCursor: vi.fn(async (id: string) => {
      serverCursor.value = id;
    }),
    noteRsvpReads: vi.fn(
      async (run: { read: readonly string[]; failed: readonly string[] }) => {
        run.read.forEach((id) => failures.delete(id));
        run.failed.forEach((id) =>
          failures.set(id, (failures.get(id) ?? 0) + 1),
        );
        return new Map(run.failed.map((id) => [id, failures.get(id) ?? 0]));
      },
    ),
    rsvpFailures: vi.fn(async () => [...failures.keys()]),
    sightings: vi.fn(async (): Promise<readonly BanSighting[]> => []),
    markLeft: vi.fn(async () => undefined),
    // Whoever is asked about has left, unless a test says otherwise.
    goneFromGroup: vi.fn(
      async (ids: readonly string[]): Promise<readonly string[]> => ids,
    ),
    settle: vi.fn(async () => undefined),
    store: vi.fn(async () => undefined),
    rsvpCursor: vi.fn(async () => cursor.value),
    saveRsvpCursor: vi.fn(async (id: string) => {
      cursor.value = id;
    }),
    unposted: vi.fn(async (): Promise<BanHit[]> => []),
    report: vi.fn(async (hits: readonly BanHit[]) => {
      reported.push([...hits]);
    }),
    now: () => NOW,
    ...over,
  } satisfies BanWatchDailyDeps;
  const hits = () => reported.flat();
  return { deps, hits, cursor, serverCursor, failures };
}

describe('what a daily run gives its alerts for their pictures', () => {
  afterEach(() => vi.useRealTimers());

  const withPhoto = (id: string, name: string, at: string) => ({
    ...member(id, name),
    memberPhoto: { id: 'p', thumbUrl: `${at}/t`, standardUrl: `${at}/s` },
  });

  it('the photo addresses from the roster and the join requests, not on the hit', async () => {
    const report = vi.fn(
      async (
        _hits: readonly BanHit[],
        _signal?: AbortSignal,
        _run?: BanReportRun,
      ) => undefined,
    );
    const waiting = {
      ...member('3001', 'Test Person'),
      memberPhoto: { id: 'q', thumbUrl: 'https://b.test/t' },
    };
    const { deps } = fakeDeps({
      report,
      watchList: vi.fn(async () => [
        { ...BAN, meetupIds: ['2001', '2002', '3001'] },
      ]),
      fetchPending: vi.fn(async () => [waiting]),
    });
    await runBanWatchDaily(deps, [
      withPhoto('2001', 'Test Person', 'https://a.test'),
      member('2002', 'Test Person'),
    ]);
    const hits = report.mock.calls.flatMap(([some]) => some);
    expect(hits).toHaveLength(3);
    const [, , run] = report.mock.calls[0];
    expect(run?.photoUrls?.('2001')).toEqual([
      'https://a.test/s',
      'https://a.test/t',
    ]);
    expect(run?.photoUrls?.('2002')).toEqual([]);
    expect(run?.photoUrls?.('3001')).toEqual(['https://b.test/t']);
    expect(run?.photoUrls?.('9')).toEqual([]);
    expect(
      JSON.stringify([hits, vi.mocked(deps.store).mock.calls]),
    ).not.toMatch(/http/);
  });

  it('30 s from its start for all of them', async () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const runs: (BanReportRun | undefined)[] = [];
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => {
        await vi.advanceTimersByTimeAsync(7000);
        return [BAN];
      }),
      report: vi.fn(async (_hits, _signal, run?: BanReportRun) => {
        runs.push(run);
      }),
    });
    await runBanWatchDaily(deps, [member('1001')]);
    expect(runs[0]?.picturesUntil).toBe(5_030_000);
  });
});

describe('runBanWatchDaily', () => {
  it('alerts for a banned id on the roster, whatever name it has now', async () => {
    const { deps, hits } = fakeDeps();
    const result = await runBanWatchDaily(deps, [
      member('5', 'Other Human'),
      member('1002', 'New Name'),
    ]);
    expect(hits()).toEqual([
      {
        source: 'roster',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1002' },
      },
    ]);
    expect(result).toMatchObject({ roster: 1, rsvp: 0, pending: 0 });
  });

  describe('a name alone, the very same as on the ban', () => {
    const SAME = 'Test Person';
    const alike = member('2001', SAME);
    /** In the server, with a link to a Meetup account of that name. */
    const inServer: Partial<BanWatchDailyDeps> = {
      linkedAccounts: vi.fn(async () => [
        { discordId: OTHER_DISCORD, meetupId: '2001', meetupName: SAME },
      ]),
      inServer: vi.fn(serverHas(DISCORD, OTHER_DISCORD)),
      // An earlier version alerted about them there and in the group.
      sightings: vi.fn(async (): Promise<BanSighting[]> => [
        {
          banId: 7,
          source: 'server-join',
          subjectKey: `d:${OTHER_DISCORD}`,
          reason: 'name',
          otherId: '2001',
          left: true,
        },
        {
          banId: 7,
          source: 'roster',
          subjectKey: 'm:2001',
          reason: 'name',
          left: true,
        },
      ]),
    };

    it.each<
      [string, MeetupGroupMember[] | undefined, Partial<BanWatchDailyDeps>]
    >([
      ['in the group', [alike], {}],
      ['on the roster without a status', [{ ...alike, status: null }], {}],
      [
        'asking to join',
        [member('5')],
        { fetchPending: vi.fn(async () => [alike]) },
      ],
      [
        'asking to join, by the roster',
        [member('5'), { ...alike, status: 'PENDING' }],
        {},
      ],
      [
        'with an RSVP',
        undefined,
        {
          upcomingRsvpsOf: vi.fn(
            rsvpsOk([{ eventId: '501', memberId: '2001' }]),
          ),
        },
      ],
      ['in the server', [member('5')], inServer],
      ['in the server and the group', [alike], inServer],
    ])('%s posts and stores nothing', async (_what, roster, over) => {
      const { deps } = fakeDeps(over);
      const result = await runBanWatchDaily(deps, roster);
      expect(result).toMatchObject({ bans: 1, roster: 0, rsvp: 0, server: 0 });
      expect(result.pending).toBe(0);
      expect(deps.report).not.toHaveBeenCalled();
      expect(deps.store).not.toHaveBeenCalled();
    });
  });

  it('never puts a name in a hit', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [member('1001', 'Test Person')]),
    });
    await runBanWatchDaily(deps, [member('1002', 'Test Person')]);
    expect(hits()).toHaveLength(2);
    expect(JSON.stringify(hits())).not.toMatch(/Test|Person/);
  });

  it('alerts for a banned id with an upcoming RSVP, with the event id', async () => {
    const upcomingRsvpsOf = vi.fn(
      rsvpsOk([{ eventId: '501', memberId: '1001' }]),
    );
    const { deps, hits } = fakeDeps({ upcomingRsvpsOf });
    const result = await runBanWatchDaily(deps, [member('1001')]);
    expect(upcomingRsvpsOf).toHaveBeenCalledWith(['1001'], NOW, undefined);
    expect(hits()).toContainEqual({
      source: 'rsvp',
      match: { banId: 7, reason: 'meetup-id' },
      subject: { meetupId: '1001' },
      eventId: '501',
    });
    expect(result.rsvp).toBe(1);
  });

  it('asks for RSVPs only of banned ids that are on the roster', async () => {
    const { deps } = fakeDeps();
    await runBanWatchDaily(deps, [member('5')]);
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
  });

  it('ignores an RSVP answer for an id that is not banned', async () => {
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf: vi.fn(rsvpsOk([{ eventId: '501', memberId: '5' }])),
    });
    await runBanWatchDaily(deps, [member('1001')]);
    expect(hits().filter((h) => h.source === 'rsvp')).toEqual([]);
  });

  it('matches pending members by id, not by name', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [
        member('1002', 'Whoever'),
        member('3001', 'person test'),
        member('3002', 'Other Human'),
      ]),
    });
    const result = await runBanWatchDaily(deps, []);
    expect(hits()).toEqual([
      {
        source: 'pending',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1002' },
      },
    ]);
    expect(result).toMatchObject({ pending: 1, pendingRead: 'ok' });
  });

  it('drops a pending answer that is already on the roster', async () => {
    // Meetup ignoring the status filter answers with the whole group.
    const roster = [member('1001'), member('2001')];
    const { deps, hits } = fakeDeps({
      watchList: vi.fn(async () => [
        { ...BAN, meetupIds: ['1001', '1002', '2001'] },
      ]),
      fetchPending: vi.fn(async () => [...roster, member('1002')]),
    });
    const result = await runBanWatchDaily(deps, roster);
    expect(hits().map((h) => [h.source, h.subject.meetupId])).toEqual([
      ['roster', '1001'],
      ['roster', '2001'],
      ['pending', '1002'],
    ]);
    expect(result).toMatchObject({ roster: 2, pending: 1, pendingRead: 'ok' });
  });

  it('counts a pending answer that is all roster as empty', async () => {
    const roster = [member('1001')];
    const { deps } = fakeDeps({ fetchPending: vi.fn(async () => roster) });
    const result = await runBanWatchDaily(deps, roster);
    expect(result).toMatchObject({ pending: 0, pendingRead: 'empty' });
  });

  it('stays quiet when the pending read is unavailable', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => undefined),
    });
    const result = await runBanWatchDaily(deps, [member('5')]);
    expect(result.pendingRead).toBe('unavailable');
    expect(hits()).toEqual([]);
  });

  it('stays quiet when the pending read is empty', async () => {
    const { deps, hits } = fakeDeps();
    const result = await runBanWatchDaily(deps, [member('5')]);
    expect(result.pendingRead).toBe('empty');
    expect(hits()).toEqual([]);
  });

  it('a pending read that throws is unavailable, and the roster hits still go out', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => {
        throw new Error('meetup said no');
      }),
    });
    const result = await runBanWatchDaily(deps, [member('1001')]);
    expect(result.pendingRead).toBe('unavailable');
    expect(hits().map((h) => h.source)).toEqual(['roster']);
  });

  it('an RSVP read that throws loses only the RSVP hits', async () => {
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async () => {
        throw new Error('meetup said no');
      }),
    });
    const result = await runBanWatchDaily(deps, [member('1001')]);
    expect(hits().map((h) => h.source)).toEqual(['roster']);
    expect(result).toMatchObject({ rsvp: 0, rsvpRead: 'failed' });
  });

  it('an RSVP read that fails part way keeps the hits it had, and says so', async () => {
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async (): Promise<RsvpAnswer> => ({
        rsvps: [{ eventId: '501', memberId: '1001' }],
        read: ['1001'],
        failed: ['1002'],
      })),
    });
    const result = await runBanWatchDaily(deps, [
      member('1001'),
      member('1002'),
    ]);
    expect(hits().filter((h) => h.source === 'rsvp')).toHaveLength(1);
    expect(result).toMatchObject({ rsvp: 1, rsvpRead: 'partial' });
  });

  it('says ok for a clean RSVP read and skipped when nobody was asked', async () => {
    const asked = fakeDeps();
    expect(
      (await runBanWatchDaily(asked.deps, [member('1001')])).rsvpRead,
    ).toBe('ok');
    const none = fakeDeps();
    expect((await runBanWatchDaily(none.deps, [member('5')])).rsvpRead).toBe(
      'skipped',
    );
  });

  it('runs RSVP and pending when the roster is undefined', async () => {
    const upcomingRsvpsOf = vi.fn(
      rsvpsOk([{ eventId: '501', memberId: '1002' }]),
    );
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf,
      fetchPending: vi.fn(async () => [member('1001')]),
    });
    const result = await runBanWatchDaily(deps, undefined);
    // With no roster to narrow them, every banned id is asked about.
    expect(upcomingRsvpsOf).toHaveBeenCalledWith(
      ['1001', '1002'],
      NOW,
      undefined,
    );
    expect(hits().map((h) => h.source)).toEqual(['rsvp', 'pending']);
    expect(result).toMatchObject({ roster: 0, rsvp: 1, pending: 1 });
  });

  describe('with more banned ids than one run reads RSVPs for', () => {
    const many: BanWatchEntry[] = Array.from({ length: 40 }, (_, i) => ({
      banId: i + 1,
      meetupIds: [String(1001 + i)],
      discordIds: [],
      names: [],
    }));
    const ids = many.map((ban) => ban.meetupIds[0]);

    it(`asks about ${BAN_WATCH_RSVP_LOOKUP_MAX} a run and gets round to every id`, async () => {
      const asked: string[][] = [];
      const { deps, cursor } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          asked.push([...window]);
          return { rsvps: [], read: window, failed: [] };
        }),
      });
      await runBanWatchDaily(deps, undefined);
      expect(asked[0]).toEqual(ids.slice(0, 25));
      expect(cursor.value).toBe('1025');
      await runBanWatchDaily(deps, undefined);
      // The 26th id and every one after it, then round to the start.
      expect(asked[1]).toEqual([...ids.slice(25), ...ids.slice(0, 10)]);
      expect(cursor.value).toBe('1010');
    });

    it('a day whose read failed is asked again the next day before moving on', async () => {
      const asked: string[][] = [];
      let fail = true;
      const { deps, cursor } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          asked.push([...window]);
          if (fail) throw new Error('meetup said no');
          return { rsvps: [], read: window, failed: [] };
        }),
      });
      await runBanWatchDaily(deps, undefined);
      expect(cursor.value).toBeUndefined();
      fail = false;
      await runBanWatchDaily(deps, undefined);
      expect(asked[1]).toEqual(asked[0]);
      expect(cursor.value).toBe('1025');
    });

    it('one member whose read always fails is asked last, and holds up nobody', async () => {
      const bad = ids[10]; // the 11th of 40
      const reached = new Set<string>();
      const windows: string[][] = [];
      const answer = rsvpsFailing(bad);
      const { deps, cursor } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          windows.push([...window]);
          const result = await answer(window);
          result.read.forEach((id) => reached.add(id));
          return result;
        }),
      });
      const first = await runBanWatchDaily(deps, undefined);
      expect(first.rsvpRead).toBe('partial');
      expect(cursor.value).toBe(ids[24]);
      // The very next run gets to everyone else, and to the failing one last.
      await runBanWatchDaily(deps, undefined);
      expect(windows[1].slice(0, 15)).toEqual(ids.slice(25));
      expect(windows[1]).toHaveLength(25);
      expect(windows[1].at(-1)).toBe(bad);
      expect(reached).toEqual(new Set(ids.filter((id) => id !== bad)));
      for (let day = 0; day < 4; day += 1) {
        const before = cursor.value;
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, undefined);
        expect(cursor.value).not.toBe(before);
        expect(windows.at(-1)?.at(-1)).toBe(bad);
      }
    });

    it('many failing members leave most of a run to the others, and take turns', async () => {
      const failing = ids.slice(0, 10);
      const windows: string[][] = [];
      const queue = [...failing];
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => many),
        rsvpFailures: vi.fn(async () => queue),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          windows.push([...window]);
          const answer = await rsvpsFailing(...failing)(window);
          answer.failed.forEach((id) => {
            queue.splice(queue.indexOf(id), 1);
            queue.push(id);
          });
          return answer;
        }),
      });
      await runBanWatchDaily(deps, undefined);
      await runBanWatchDaily(deps, undefined);
      expect(windows[0].slice(0, 20)).toEqual(ids.slice(10, 30));
      expect([...windows[0].slice(20), ...windows[1].slice(20)]).toEqual(
        failing,
      );
    });

    it('a cursor never moves past members whose hits could not be stored', async () => {
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(rsvpsOk([{ eventId: '501', memberId: ids[0] }])),
        store: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      await runBanWatchDaily(deps, undefined);
      expect(deps.saveRsvpCursor).not.toHaveBeenCalled();
      // What was found is still offered now.
      expect(deps.report).toHaveBeenCalled();
    });

    it('a member read again after failing starts its count over', async () => {
      const bad = ids[0];
      let failing = true;
      const { deps, failures } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn((window: readonly string[]) =>
          rsvpsFailing(...(failing ? [bad] : []))(window),
        ),
      });
      await runBanWatchDaily(deps, undefined);
      await runBanWatchDaily(deps, undefined);
      expect(failures.get(bad)).toBe(2);
      failing = false;
      await runBanWatchDaily(deps, undefined);
      expect(failures.has(bad)).toBe(false);
    });

    it('moves on when the failure counts cannot be kept', async () => {
      const { deps, cursor } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(rsvpsFailing(ids[0])),
        noteRsvpReads: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      await runBanWatchDaily(deps, undefined);
      expect(cursor.value).toBe(ids[24]);
    });

    it('a walk cut short goes on where it stopped', async () => {
      const windows: string[][] = [];
      const { deps, cursor } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          windows.push([...window]);
          return { rsvps: [], read: window.slice(0, 3), failed: [] };
        }),
      });
      const result = await runBanWatchDaily(deps, undefined);
      expect(result.rsvpRead).toBe('partial');
      expect(cursor.value).toBe('1003');
      await runBanWatchDaily(deps, undefined);
      expect(windows[1][0]).toBe('1004');
    });

    it('saves no cursor and counts no failure on a cancelled run', async () => {
      const cancel = new AbortController();
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf: vi.fn(async (window: readonly string[]) => {
          cancel.abort();
          return rsvpsFailing(ids[3])(window);
        }),
      });
      await runBanWatchDaily(deps, undefined, cancel.signal);
      expect(deps.saveRsvpCursor).not.toHaveBeenCalled();
      expect(deps.noteRsvpReads).not.toHaveBeenCalled();
    });

    it('goes on from the start when the cursor cannot be read or saved', async () => {
      const upcomingRsvpsOf = vi.fn(rsvpsOk());
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => many),
        upcomingRsvpsOf,
        rsvpCursor: vi.fn(async () => {
          throw new Error('db down');
        }),
        saveRsvpCursor: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      const result = await runBanWatchDaily(deps, undefined);
      expect(upcomingRsvpsOf.mock.calls[0][0]).toEqual(ids.slice(0, 25));
      expect(result.rsvpRead).toBe('ok');
    });
  });

  it('a member whose read fails first of three loses only their own RSVPs', async () => {
    const upcomingRsvpsOf = vi.fn(
      async (window: readonly string[]): Promise<RsvpAnswer> => ({
        ...(await rsvpsFailing('1001')(window)),
        rsvps: [{ eventId: '501', memberId: '1003' }],
      }),
    );
    const { deps, hits } = fakeDeps({
      watchList: vi.fn(async () => [
        { ...BAN, meetupIds: ['1001', '1002', '1003'] },
      ]),
      upcomingRsvpsOf,
    });
    const roster = ['1001', '1002', '1003'].map((id) => member(id));
    for (let day = 0; day < 5; day += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runBanWatchDaily(deps, roster);
      expect(result).toMatchObject({ rsvp: 1, rsvpRead: 'partial' });
      expect([...upcomingRsvpsOf.mock.calls[day][0]].sort()).toEqual([
        '1001',
        '1002',
        '1003',
      ]);
    }
    expect(hits().filter((h) => h.source === 'rsvp')).toHaveLength(5);
  });

  it('an RSVP read nobody answered is failed, not partial', async () => {
    const { deps } = fakeDeps({
      upcomingRsvpsOf: vi.fn(rsvpsFailing('1001')),
    });
    const result = await runBanWatchDaily(deps, [member('1001')]);
    expect(result.rsvpRead).toBe('failed');
  });

  describe('with more banned Discord ids than one run asks about', () => {
    const discordIds = Array.from({ length: 30 }, (_, i) =>
      String(111111111111111100n + BigInt(i)),
    );
    const list: BanWatchEntry[] = [
      { banId: 7, meetupIds: ['1001'], discordIds, names: [] },
    ];

    it(`asks about ${BAN_WATCH_SERVER_LOOKUP_MAX} a run and about all 30 within two`, async () => {
      const inServer = vi.fn(serverHas(discordIds[29]));
      const { deps, hits, serverCursor } = fakeDeps({
        watchList: vi.fn(async () => list),
        inServer,
      });
      await runBanWatchDaily(deps, []);
      expect(inServer.mock.calls[0][0]).toEqual(discordIds.slice(0, 25));
      expect(serverCursor.value).toBe(discordIds[24]);
      expect(hits()).toEqual([]);
      await runBanWatchDaily(deps, []);
      const asked = inServer.mock.calls.flatMap(([ids]) => ids);
      expect(new Set(asked)).toEqual(new Set(discordIds));
      // The 30th is found on the second run.
      expect(hits().map((h) => h.subject.discordId)).toEqual([discordIds[29]]);
    });

    it('goes on past ids Discord failed on, and past where it was cut short', async () => {
      const inServer = vi.fn(
        async (ids: readonly string[]): Promise<ServerAnswer> => ({
          found: [],
          absent: [],
          asked: ids.slice(0, 5),
          failed: 5,
        }),
      );
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => list),
        inServer,
      });
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(inServer.mock.calls[1][0][0]).toBe(discordIds[5]);
    });

    it('starts from the beginning when the cursor cannot be read or saved', async () => {
      const boom = async () => {
        throw new Error('db down');
      };
      const inServer = vi.fn(serverHas(discordIds[0]));
      const { deps, hits } = fakeDeps({
        watchList: vi.fn(async () => list),
        inServer,
        serverCursor: vi.fn(boom),
        saveServerCursor: vi.fn(boom),
      });
      await runBanWatchDaily(deps, []);
      expect(inServer.mock.calls[0][0]).toEqual(discordIds.slice(0, 25));
      expect(hits()).toHaveLength(1);
    });

    it('saves no cursor on a cancelled run', async () => {
      const cancel = new AbortController();
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => list),
        inServer: vi.fn(async (ids: readonly string[]) => {
          cancel.abort();
          return serverHas()(ids);
        }),
      });
      await runBanWatchDaily(deps, [], cancel.signal);
      expect(deps.saveServerCursor).not.toHaveBeenCalled();
    });
  });

  it('never asks Discord about an id that cannot be one', async () => {
    const inServer = vi.fn(serverHas(DISCORD));
    const { deps, hits } = fakeDeps({
      watchList: vi.fn(async () => [
        {
          ...BAN,
          discordIds: [
            '18446744073709551616', // 2^64
            '99999999999999999999',
            '123',
            'not-an-id',
            DISCORD,
            '18446744073709551615', // the largest there is
          ],
        },
      ]),
      inServer,
    });
    await runBanWatchDaily(deps, []);
    expect(inServer.mock.calls[0][0]).toEqual([
      DISCORD,
      '18446744073709551615',
    ]);
    expect(hits()).toHaveLength(1);
  });

  describe('catching what a skipped verify or join check missed', () => {
    const banned: BanWatchEntry = {
      banId: 7,
      meetupIds: ['1001'],
      discordIds: [DISCORD],
      names: ['Test Person'],
    };
    const withList = (over: Partial<BanWatchDailyDeps> = {}) =>
      fakeDeps({ watchList: vi.fn(async () => [banned]), ...over });

    it('a stored link is not a sighting: nobody is alerted who is not in the server', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
          { discordId: OTHER_DISCORD, meetupId: '4004' },
        ]),
      });
      const result = await runBanWatchDaily(deps, []);
      expect(hits()).toEqual([]);
      expect(result).toMatchObject({ links: 1, server: 0 });
      // Nor when Discord does not say.
      deps.inServer = vi.fn(async (ids: readonly string[]) => ({
        found: [],
        absent: [],
        asked: ids,
        failed: ids.length,
      }));
      await runBanWatchDaily(deps, []);
      expect(hits()).toEqual([]);
    });

    it('looks up the Discord account linked to a banned Meetup id, and reports it when it is in the server', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: OTHER_DISCORD, meetupId: '1001' },
          { discordId: '333333333333333333', meetupId: null },
        ]),
        inServer: vi.fn(serverHas(OTHER_DISCORD, '333333333333333333')),
      });
      await runBanWatchDaily(deps, []);
      expect(deps.inServer).toHaveBeenCalledExactlyOnceWith(
        [DISCORD, OTHER_DISCORD],
        undefined,
      );
      expect(hits()).toEqual([
        {
          source: 'server-join',
          match: { banId: 7, reason: 'meetup-id' },
          subject: { discordId: OTHER_DISCORD, meetupId: '1001' },
        },
      ]);
    });

    it('reports a banned Discord id that is in the server', async () => {
      const inServer = vi.fn(serverHas(DISCORD));
      const { deps, hits } = withList({ inServer });
      const result = await runBanWatchDaily(deps, []);
      expect(inServer).toHaveBeenCalledWith([DISCORD], undefined);
      expect(hits()).toEqual([
        {
          source: 'server-join',
          match: { banId: 7, reason: 'discord-id' },
          subject: { discordId: DISCORD },
        },
      ]);
      expect(result.server).toBe(1);
    });

    it('asks Discord about nobody when no ban lists a Discord id', async () => {
      const { deps } = fakeDeps();
      await runBanWatchDaily(deps, []);
      expect(deps.inServer).not.toHaveBeenCalled();
    });

    it('one person linked and in the server is one alert, with both ids', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
        ]),
        inServer: vi.fn(serverHas(DISCORD)),
      });
      await runBanWatchDaily(deps, []);
      expect(hits()).toEqual([
        {
          source: 'server-join',
          match: { banId: 7, reason: 'discord-id' },
          subject: { discordId: DISCORD, meetupId: '3003' },
        },
      ]);
    });

    it('a failing link or server read loses only its own hits', async () => {
      const boom = async () => {
        throw new Error('down');
      };
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(boom),
        inServer: vi.fn(boom),
      });
      await runBanWatchDaily(deps, [member('1001')]);
      expect(hits().map((h) => h.source)).toEqual(['roster']);
    });

    it('a verify whose check was skipped is alerted once by the next daily run, and never again', async () => {
      // The verify: the breaker is open, so the live check does nothing.
      const alerts = fakeAlertDeps();
      const live: BanLiveDeps = {
        enabled: vi.fn(async () => true),
        watchList: vi.fn(async () => [banned]),
        report: (found) => reportBanHits(alerts.deps, found),
        leftServer: async () => undefined,
        breaker: { until: Date.now() + 60_000 },
      };
      await checkBanLive(live, 'verify', {
        meetupId: '3003',
        discordId: DISCORD,
      });
      expect(alerts.posted).toEqual([]);

      // The verify went on and stored the link; they are in the server too.
      const { deps } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
        ]),
        inServer: vi.fn(serverHas(DISCORD)),
        report: (found, signal, run) =>
          reportBanHits(alerts.deps, found, undefined, signal, run),
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
      expect(alerts.posted[0].description).toContain(
        `Discord user ${DISCORD} is in the Discord server.`,
      );
      expect(alerts.posted[0].fields).toContainEqual({
        name: 'Meetup id',
        value: '3003',
        inline: true,
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
    });

    it('found in the server one day and with a stored link the next: one alert', async () => {
      const alerts = fakeAlertDeps();
      const links: { discordId: string; meetupId: string }[] = [];
      const { deps } = withList({
        linkedAccounts: vi.fn(async () => links),
        inServer: vi.fn(serverHas(DISCORD)),
        report: (found, signal, run) =>
          reportBanHits(alerts.deps, found, undefined, signal, run),
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
      links.push({ discordId: DISCORD, meetupId: '3003' });
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
    });

    it('a verify that was alerted live is not alerted again by the daily run', async () => {
      const alerts = fakeAlertDeps();
      const live: BanLiveDeps = {
        enabled: vi.fn(async () => true),
        watchList: vi.fn(async () => [banned]),
        report: (found) => reportBanHits(alerts.deps, found),
        leftServer: async () => undefined,
      };
      await checkBanLive(live, 'verify', {
        meetupId: '3003',
        discordId: DISCORD,
      });
      expect(alerts.posted).toHaveLength(1);
      const { deps } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
        ]),
        inServer: vi.fn(serverHas(DISCORD)),
        report: (found, signal, run) =>
          reportBanHits(alerts.deps, found, undefined, signal, run),
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
    });
  });

  it('posts again what an earlier run or a live check could not post', async () => {
    const stored: BanHit = {
      source: 'verify',
      match: { banId: 7, reason: 'meetup-id' },
      subject: { meetupId: '1001', discordId: DISCORD },
    };
    const seenAt = new Date('2026-12-22T09:00:00Z');
    const { deps, hits } = fakeDeps({
      unposted: vi.fn(async () => [{ ...stored, seenAt }]),
      inServer: vi.fn(async (ids: readonly string[]) => ({
        found: [],
        absent: [],
        asked: ids,
        failed: ids.length,
      })),
    });
    const result = await runBanWatchDaily(deps, [member('1002')]);
    expect(hits()).toEqual([
      {
        source: 'roster',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1002' },
      },
      { ...stored, seenAt },
    ]);
    expect(result.retried).toBe(1);
  });

  it('goes on when the read of unposted hits fails', async () => {
    const { deps, hits } = fakeDeps({
      unposted: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await runBanWatchDaily(deps, [member('1001')]);
    expect(hits().map((h) => h.source)).toEqual(['roster']);
  });

  it('one cap and one summary cover the run, however many parts it reports in', async () => {
    const alerts = fakeAlertDeps();
    const ids = Array.from({ length: 14 }, (_, i) => String(1001 + i));
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => [{ ...BAN, meetupIds: ids }]),
      fetchPending: vi.fn(async () => ids.slice(8).map((id) => member(id))),
      report: vi.fn(
        (found: readonly BanHit[], signal?: AbortSignal, run?: BanReportRun) =>
          reportBanHits(alerts.deps, found, undefined, signal, run),
      ),
    });
    await runBanWatchDaily(
      deps,
      ids.slice(0, 8).map((id) => member(id)),
    );
    expect(alerts.posted).toHaveLength(11);
    expect(alerts.posted[10].title).toBe('Ban watch: more hits than usual');
    expect(alerts.posted[10].description).toContain('4 more');
  });

  it('reads nothing when the flag is off', async () => {
    const { deps } = fakeDeps({ enabled: vi.fn(async () => false) });
    const result = await runBanWatchDaily(deps, [member('1001')]);
    expect(result).toEqual({
      roster: 0,
      rsvp: 0,
      pending: 0,
      pendingRead: 'skipped',
      rsvpRead: 'skipped',
      links: 0,
      server: 0,
      retried: 0,
      dropped: 0,
      kept: 0,
      bans: 0,
    });
    expect(deps.watchList).not.toHaveBeenCalled();
    expect(deps.unposted).not.toHaveBeenCalled();
    expect(deps.sightings).not.toHaveBeenCalled();
    expect(deps.markLeft).not.toHaveBeenCalled();
    expect(deps.goneFromGroup).not.toHaveBeenCalled();
    expect(deps.rsvpFailures).not.toHaveBeenCalled();
    expect(deps.store).not.toHaveBeenCalled();
    expect(deps.linkedAccounts).not.toHaveBeenCalled();
    expect(deps.inServer).not.toHaveBeenCalled();
    expect(deps.rsvpCursor).not.toHaveBeenCalled();
    expect(deps.serverCursor).not.toHaveBeenCalled();
    expect(deps.noteRsvpReads).not.toHaveBeenCalled();
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('asks Meetup nothing and reports nothing when there are no bans', async () => {
    const { deps } = fakeDeps({ watchList: vi.fn(async () => []) });
    const result = await runBanWatchDaily(deps, [
      member('1001', 'Test Person'),
    ]);
    expect(result.pendingRead).toBe('skipped');
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('stops reading and posts nothing once it is cancelled', async () => {
    const cancel = new AbortController();
    const { deps } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async (ids: readonly string[]) => {
        cancel.abort();
        return rsvpsOk([{ eventId: '501', memberId: '1001' }])(ids);
      }),
    });
    await runBanWatchDaily(deps, [member('1001')], cancel.signal);
    expect(deps.upcomingRsvpsOf).toHaveBeenCalledWith(
      ['1001'],
      NOW,
      cancel.signal,
    );
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.linkedAccounts).not.toHaveBeenCalled();
    expect(deps.inServer).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('hands the reporter the same signal, so a cancel just before the report posts nothing', async () => {
    const cancel = new AbortController();
    const alerts = fakeAlertDeps();
    const { deps } = fakeDeps({
      unposted: vi.fn(async () => {
        // The deadline lands after the last read, before the report.
        cancel.abort();
        return [];
      }),
      report: (found, signal, run) =>
        reportBanHits(alerts.deps, found, undefined, signal, run),
    });
    await runBanWatchDaily(deps, [member('1001')], cancel.signal);
    expect(alerts.deps.claimHit).not.toHaveBeenCalled();
    expect(alerts.posted).toEqual([]);
  });

  it('a cancel while alerts are being posted stops the rest of them', async () => {
    const cancel = new AbortController();
    const alerts = fakeAlertDeps({
      postOk: () => {
        cancel.abort();
        return true;
      },
    });
    const { deps } = fakeDeps({
      report: (found, signal, run) =>
        reportBanHits(alerts.deps, found, undefined, signal, run),
    });
    const roster = [member('1001'), member('1002')];
    await runBanWatchDaily(deps, roster, cancel.signal);
    expect(alerts.posted).toHaveLength(1);
    expect(alerts.deps.claimHit).toHaveBeenCalledTimes(1);
  });
});

describe('lookupWindow', () => {
  const ids = Array.from({ length: 60 }, (_, i) => String(1001 + i));

  it('is everyone when they fit, starting after the cursor', () => {
    expect(lookupWindow(['3', '1', '2'], undefined, 25)).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(lookupWindow(['3', '1', '2'], '2', 25)).toEqual(['3', '1', '2']);
    expect(lookupWindow([], '2', 25)).toEqual([]);
  });

  it('starts at the beginning without a cursor, and after the cursor with one', () => {
    expect(lookupWindow([...ids].reverse(), undefined, 25)).toEqual(
      ids.slice(0, 25),
    );
    expect(lookupWindow(ids, '1025', 25)).toEqual(ids.slice(25, 50));
  });

  it('wraps round, and a cursor that is no longer on the list still finds its place', () => {
    expect(lookupWindow(ids, '1050', 25)).toEqual([
      ...ids.slice(50),
      ...ids.slice(0, 15),
    ]);
    expect(lookupWindow(ids, '1060', 25)).toEqual(ids.slice(0, 25));
    const without = ids.filter((id) => id !== '1025');
    expect(lookupWindow(without, '1025', 25)[0]).toBe('1026');
  });
});

/** A daily run posting through the real reporter over a fake hit store. */
describe('the daily run with the real reporter', () => {
  const tenBans: BanWatchEntry[] = Array.from({ length: 10 }, (_, i) => ({
    banId: i + 1,
    meetupIds: [String(1001 + i)],
    discordIds: [],
    names: [],
  }));
  const namedBan: BanWatchEntry = {
    banId: 99,
    meetupIds: ['9001'],
    discordIds: [],
    names: ['Test Person'],
  };

  function wired(list: BanWatchEntry[]) {
    const alerts = fakeAlertDeps();
    const state = { list };
    const { store } = alerts;
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => state.list),
      unposted: vi.fn(async () =>
        (await store.unposted())
          .filter((claim) => state.list.some((b) => b.banId === claim.banId))
          .map(banHitFromClaim),
      ),
      clock: vi.fn(store.clock),
      sightings: vi.fn(store.sightings),
      markLeft: vi.fn(store.markLeft),
      settle: vi.fn(store.settle),
      store: vi.fn((hits: readonly BanHit[], seenAt: Date) =>
        storeBanHits(
          { ...alerts.deps, storeHits: store.storeHits },
          hits,
          seenAt,
        ),
      ),
      report: vi.fn(
        (hits: readonly BanHit[], signal?: AbortSignal, run?: BanReportRun) =>
          reportBanHits(alerts.deps, hits, undefined, signal, run),
      ),
    });
    /** The first line of every alert since the last look. */
    const news = (): string[] =>
      alerts.posted
        .splice(0)
        .map((entry) => entry.description?.split('\n')[0] ?? '');
    return { deps, alerts, state, news };
  }

  describe('someone who left and came back', () => {
    const IN_GROUP = 'Meetup member 1001 is in the Meetup group.';
    const IN_SERVER = `Discord user ${DISCORD} is in the Discord server.`;
    const ban: BanWatchEntry = {
      banId: 7,
      meetupIds: ['1001'],
      discordIds: [DISCORD],
      names: [],
    };
    const here = [member('5'), member('1001')];
    const gone = [member('5')];

    it('the Meetup group: a complete roster without them re-arms, and their return alerts once', async () => {
      const { deps, news } = wired([ban]);
      await runBanWatchDaily(deps, here);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
      await runBanWatchDaily(deps, gone);
      expect(deps.goneFromGroup).toHaveBeenCalledWith(['1001']);
      expect(news()).toEqual([]);
      await runBanWatchDaily(deps, here);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
    });

    it.each([
      ['failed', undefined],
      ['empty', []],
    ])('a %s roster read is not leaving', async (_what, roster) => {
      const { deps, news } = wired([ban]);
      await runBanWatchDaily(deps, here);
      news();
      await runBanWatchDaily(deps, roster);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([]);
      expect(deps.markLeft).not.toHaveBeenCalled();
      expect(deps.goneFromGroup).not.toHaveBeenCalled();
    });

    it('a roster that misses them now and then is not leaving while Meetup says they are in it', async () => {
      const { deps, news } = wired([ban]);
      deps.goneFromGroup = vi.fn(async () => []);
      await runBanWatchDaily(deps, here);
      news();
      for (const roster of [gone, here, gone, here]) {
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, roster);
      }
      expect(news()).toEqual([]);
    });

    it('no clear answer about someone missing from the roster is not leaving', async () => {
      const { deps, news } = wired([ban]);
      deps.goneFromGroup = vi.fn(async () => {
        throw new Error('meetup said no');
      });
      await runBanWatchDaily(deps, here);
      news();
      await runBanWatchDaily(deps, gone);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([]);
    });

    it('someone the by-id answer does not cover has not left, whoever else it covers', async () => {
      const two = { ...ban, meetupIds: ['1001', '1002'] };
      const { deps, news } = wired([two]);
      const both = [...here, member('1002')];
      await runBanWatchDaily(deps, both);
      news();
      deps.goneFromGroup = vi.fn(async () => ['1002']);
      await runBanWatchDaily(deps, gone);
      expect(deps.markLeft).toHaveBeenCalledExactlyOnceWith(
        'group',
        ['1002'],
        expect.any(Date),
      );
      await runBanWatchDaily(deps, both);
      expect(news()).toEqual(['Meetup member 1002 is in the Meetup group.']);
    });

    it('a by-id question that is never answered is given up on, and marks nobody', async () => {
      const { deps, news } = wired([ban]);
      await runBanWatchDaily(deps, here);
      news();
      vi.useFakeTimers();
      try {
        deps.goneFromGroup = vi.fn(
          () => new Promise<string[]>(() => undefined),
        );
        const run = runBanWatchDaily(deps, [
          ...gone,
          member('1001x', 'Other Human'),
        ]);
        await vi.advanceTimersByTimeAsync(BAN_WATCH_PENDING_MS);
        await run;
        expect(deps.markLeft).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('someone back in the server is not reported on an id the ban no longer lists', async () => {
      const { deps, news, state } = wired([ban]);
      const banned = [{ discordId: DISCORD, meetupId: '1001' }];
      state.list = [{ ...ban, discordIds: [] }];
      deps.linkedAccounts = vi.fn(async () => banned);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      expect(news()).toHaveLength(1);
      deps.inServer = vi.fn(serverHas());
      await runBanWatchDaily(deps, []);
      state.list = [{ ...ban, meetupIds: ['7007'], discordIds: [] }];
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([]);
    });

    describe('a join request', () => {
      const ASKED = 'Meetup member 1001 has asked to join the Meetup group.';
      const waiting = (...ids: string[]) =>
        vi.fn(async () => ids.map((id) => member(id)));

      it('that disappeared from a full read and is made again alerts again', async () => {
        const { deps, news } = wired([ban]);
        deps.fetchPending = waiting('1001', '6');
        await runBanWatchDaily(deps, gone);
        await runBanWatchDaily(deps, gone);
        expect(news()).toEqual([ASKED]);
        deps.fetchPending = waiting('6');
        await runBanWatchDaily(deps, gone);
        expect(deps.markLeft).toHaveBeenCalledExactlyOnceWith(
          'pending',
          ['1001'],
          expect.any(Date),
        );
        deps.fetchPending = waiting('1001', '6');
        await runBanWatchDaily(deps, gone);
        await runBanWatchDaily(deps, gone);
        expect(news()).toEqual([ASKED]);
      });

      it.each<[string, BanWatchDailyDeps['fetchPending']]>([
        ['refused', async () => undefined],
        ['empty', async () => []],
        ['only people in the group', async () => gone],
        [
          'an error',
          async () => {
            throw new Error('meetup said no');
          },
        ],
      ])('is not gone when the read between was %s', async (_what, between) => {
        const { deps, news } = wired([ban]);
        deps.fetchPending = waiting('1001', '6');
        await runBanWatchDaily(deps, gone);
        news();
        deps.fetchPending = vi.fn(between);
        await runBanWatchDaily(deps, gone);
        deps.fetchPending = waiting('1001', '6');
        await runBanWatchDaily(deps, gone);
        expect(news()).toEqual([]);
        expect(deps.markLeft).not.toHaveBeenCalled();
      });
    });

    it('asking to join again after leaving is a return', async () => {
      const { deps, news } = wired([ban]);
      deps.fetchPending = vi.fn(async () => [member('1001')]);
      await runBanWatchDaily(deps, gone);
      deps.fetchPending = vi.fn(async () => []);
      await runBanWatchDaily(deps, here);
      expect(news()).toHaveLength(2);
      deps.fetchPending = vi.fn(async () => [member('1001')]);
      await runBanWatchDaily(deps, gone);
      await runBanWatchDaily(deps, gone);
      expect(news()).toEqual([
        'Meetup member 1001 has asked to join the Meetup group.',
      ]);
    });

    it('the server: a clear not-in-the-server re-arms, and their return alerts once', async () => {
      const { deps, news } = wired([ban]);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([IN_SERVER]);
      deps.inServer = vi.fn(serverHas());
      await runBanWatchDaily(deps, []);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([IN_SERVER]);
    });

    it('a server lookup that failed, was not reached or threw is not leaving', async () => {
      const { deps, news } = wired([ban]);
      const answers: BanWatchDailyDeps['inServer'][] = [
        async (ids) => ({ found: [], absent: [], asked: ids, failed: 1 }),
        async () => ({ found: [], absent: [], asked: [], failed: 0 }),
        async () => {
          throw new Error('discord down');
        },
      ];
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      news();
      for (const answer of answers) {
        deps.inServer = vi.fn(answer);
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, []);
        deps.inServer = vi.fn(serverHas(DISCORD));
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, []);
      }
      expect(news()).toEqual([]);
      expect(deps.markLeft).not.toHaveBeenCalled();
    });

    it('leaving one place does not re-arm the other', async () => {
      const { deps, news } = wired([ban]);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP, IN_SERVER]);
      // Leaves the group only, then the server only.
      await runBanWatchDaily(deps, gone);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
      deps.inServer = vi.fn(serverHas());
      await runBanWatchDaily(deps, here);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_SERVER]);
    });

    it('a stored link of someone who left alerts nobody until they are back', async () => {
      // Banned by Meetup id only: the Discord account is known from the link.
      const { deps, news } = wired([{ ...ban, discordIds: [] }]);
      deps.linkedAccounts = vi.fn(async () => [
        { discordId: DISCORD, meetupId: '1001' },
      ]);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([IN_SERVER]);
      deps.inServer = vi.fn(serverHas());
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([]);
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(news()).toEqual([IN_SERVER]);
    });

    it('past alerts that cannot be read hold back the links, and mark nobody', async () => {
      const { deps, news } = wired([ban]);
      deps.linkedAccounts = vi.fn(async () => [
        { discordId: DISCORD, meetupId: '1001' },
      ]);
      deps.sightings = vi.fn(async () => {
        throw new Error('db down');
      });
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
      expect(deps.markLeft).not.toHaveBeenCalled();
    });

    it('an RSVP alert stays once per event, whoever left and came back', async () => {
      const { deps, news } = wired([ban]);
      deps.upcomingRsvpsOf = vi.fn(
        rsvpsOk([{ eventId: '501', memberId: '1001' }]),
      );
      await runBanWatchDaily(deps, here);
      news();
      await runBanWatchDaily(deps, gone);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
    });

    it('a ban lifted and issued again alerts on its own, and the old one stays quiet', async () => {
      const { deps, news, state } = wired([ban]);
      await runBanWatchDaily(deps, here);
      state.list = [];
      await runBanWatchDaily(deps, here);
      news();
      state.list = [{ ...ban, banId: 8 }];
      await runBanWatchDaily(deps, here);
      await runBanWatchDaily(deps, here);
      expect(news()).toEqual([IN_GROUP]);
    });
  });

  describe('a match on a name that an earlier version stored', () => {
    const DAY = 24 * 60 * 60_000;
    const SAME = 'Test Person';
    const inGroup = [member('5'), member('2001', SAME)];
    const linked = async () => [{ discordId: DISCORD, meetupId: '2001' }];

    /** The row as it was left there, a day ago. */
    async function left(source: BanHitSource, alerted: boolean) {
      const made = wired([namedBan]);
      const { store } = made.alerts;
      const claim = banHitClaim({
        source,
        match: { banId: 99, reason: 'name' },
        subject: isDiscordSource(source)
          ? { discordId: DISCORD, meetupId: '2001' }
          : { meetupId: '2001' },
      });
      await store.storeHits([claim]);
      if (alerted) {
        await store.markPosted(claim, await store.claimHit(claim));
      }
      expect(store.postedCount()).toBe(alerted ? 1 : 0);
      store.advance(DAY);
      return made;
    }

    const silent = async (ids: readonly string[]): Promise<ServerAnswer> => ({
      found: [],
      absent: [],
      asked: ids,
      failed: ids.length,
    });
    const days: [
      string,
      MeetupGroupMember[] | undefined,
      Partial<BanWatchDailyDeps>,
    ][] = [
      ['they are in the group', inGroup, {}],
      ['the roster was not read', undefined, {}],
      ['the roster is empty', [], {}],
      [
        'nobody on the roster is known to be in the group',
        [{ ...member('5'), status: 'REMOVED' }],
        {},
      ],
      [
        'their status is not known',
        [member('5'), { ...member('2001', SAME), status: null }],
        {},
      ],
      ['nobody has a status', [{ ...member('2001', SAME), status: null }], {}],
      [
        'the join requests were not read',
        [member('5')],
        { fetchPending: vi.fn(async () => undefined) },
      ],
      [
        'they are asking to join',
        [member('5')],
        { fetchPending: vi.fn(async () => [member('2001', SAME)]) },
      ],
      [
        'they are in the server',
        [member('5')],
        {
          linkedAccounts: vi.fn(linked),
          inServer: vi.fn(serverHas(DISCORD)),
        },
      ],
      [
        'Discord does not answer',
        [member('5')],
        { linkedAccounts: vi.fn(linked), inServer: vi.fn(silent) },
      ],
    ];
    const sources = [
      'roster',
      'pending',
      'verify',
      'link',
      'server-join',
    ] as const;

    it.each(
      days.flatMap(([what, roster, over]) =>
        sources.map((source) => [source, what, roster, over] as const),
      ),
    )(
      'for a %s is dropped, never posted, when %s',
      async (source, _what, roster, over) => {
        const { deps, alerts } = await left(source, false);
        Object.assign(deps, over);
        expect(await runBanWatchDaily(deps, roster)).toMatchObject({
          retried: 0,
          dropped: 1,
          kept: 0,
        });
        expect(await alerts.store.unposted()).toEqual([]);
        await runBanWatchDaily(deps, roster);
        await runBanWatchDaily(deps, inGroup);
        expect(alerts.posted).toEqual([]);
        expect(alerts.deps.claimHit).not.toHaveBeenCalled();
      },
    );

    const URGENT = ['URGENT: possible banned member'];
    const titles = (posted: { title: string }[]) =>
      posted.map((entry) => entry.title);
    const byId = { ...namedBan, meetupIds: ['9001', '2001'] };

    it.each([true, false])(
      'in the group: an id added to the ban later gets through, once (alerted: %s)',
      async (alerted) => {
        const { deps, alerts, state } = await left('roster', alerted);
        await runBanWatchDaily(deps, inGroup);
        expect(alerts.posted).toEqual([]);
        state.list = [byId];
        await runBanWatchDaily(deps, inGroup);
        await runBanWatchDaily(deps, inGroup);
        state.list = [namedBan];
        await runBanWatchDaily(deps, inGroup);
        expect(titles(alerts.posted)).toEqual(URGENT);
      },
    );

    it.each([true, false])(
      'on a join request: the same (alerted: %s)',
      async (alerted) => {
        // Once alerted, also while their status is missing: an old alert on a
        // name does not stand in for the one on the id.
        for (const status of alerted ? ['PENDING', null] : ['PENDING']) {
          // eslint-disable-next-line no-await-in-loop
          const { deps, alerts, state } = await left('pending', alerted);
          const roster = [member('5'), { ...member('2001', SAME), status }];
          state.list = [byId];
          // eslint-disable-next-line no-await-in-loop
          await runBanWatchDaily(deps, roster);
          // eslint-disable-next-line no-await-in-loop
          await runBanWatchDaily(deps, roster);
          expect(titles(alerts.posted)).toEqual(URGENT);
        }
      },
    );

    it('on a join request, never posted: one id alert when nobody on the roster is known to be in the group', async () => {
      const { deps, alerts, state } = await left('pending', false);
      state.list = [byId];
      const nobody = [{ ...member('2001', SAME), status: null }];
      expect(await runBanWatchDaily(deps, nobody)).toMatchObject({
        retried: 0,
        kept: 1,
      });
      expect(alerts.posted.map((entry) => entry.description)).toEqual([
        expect.stringContaining('Meetup member 2001 is in the Meetup group.'),
      ]);
    });

    it.each([true, false])(
      'on Discord: the banned Meetup account linked since gets through, once (alerted: %s)',
      async (alerted) => {
        const { deps, alerts } = await left('verify', alerted);
        deps.linkedAccounts = vi.fn(async () => [
          { discordId: DISCORD, meetupId: '9001' },
        ]);
        deps.inServer = vi.fn(serverHas(DISCORD));
        await runBanWatchDaily(deps, []);
        await runBanWatchDaily(deps, []);
        expect(titles(alerts.posted)).toEqual(URGENT);
      },
    );

    it('on Discord, without a link: who was alerted is still looked up by their ids', async () => {
      const { deps, alerts, state } = await left('verify', true);
      state.list = [byId];
      deps.inServer = vi.fn(serverHas(DISCORD));
      await runBanWatchDaily(deps, []);
      await runBanWatchDaily(deps, []);
      expect(titles(alerts.posted)).toEqual(URGENT);
    });
  });

  describe('an alert held from an earlier run', () => {
    const ban: BanWatchEntry = {
      banId: 7,
      meetupIds: ['1001'],
      discordIds: [DISCORD],
      names: ['Test Person'],
    };
    const DAY = 24 * 60 * 60_000;
    const others = [member('5')];

    /** One run whose posts all fail, then a day passes. */
    async function heldFrom(
      setup: (deps: ReturnType<typeof wired>['deps']) => void,
      roster?: MeetupGroupMember[],
    ) {
      const made = wired([ban]);
      setup(made.deps);
      made.alerts.state.postOk = false;
      await runBanWatchDaily(made.deps, roster);
      expect(made.alerts.store.rows.size).toBe(1);
      made.alerts.state.postOk = true;
      made.alerts.store.advance(DAY);
      // The day after: nobody anywhere, and every read answers.
      const calm = fakeDeps().deps;
      made.deps.fetchPending = vi.fn(async () => [member('6')]);
      made.deps.inServer = vi.fn(serverHas());
      made.deps.upcomingRsvpsOf = calm.upcomingRsvpsOf;
      return made;
    }
    const inGroup = () => heldFrom(() => undefined, [member('1001')]);

    it('is dropped when the ban no longer lists the id, whatever else can be checked', async () => {
      const { deps, alerts, state } = await inGroup();
      state.list = [{ ...ban, meetupIds: ['7007'] }];
      for (const roster of [undefined, [member('1001')], others]) {
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, roster);
      }
      expect(alerts.posted).toEqual([]);
      expect(await alerts.store.unposted()).toEqual([]);
    });

    it('is dropped when a complete roster does not have the person, and their return alerts', async () => {
      const { deps, alerts, news } = await inGroup();
      const result = await runBanWatchDaily(deps, others);
      expect(result).toMatchObject({ retried: 0, dropped: 1 });
      expect(news()).toEqual([]);
      await runBanWatchDaily(deps, undefined);
      expect(news()).toEqual([]);
      await runBanWatchDaily(deps, [member('1001')]);
      await runBanWatchDaily(deps, [member('1001')]);
      expect(news()).toEqual(['Meetup member 1001 is in the Meetup group.']);
      expect(alerts.store.postedCount()).toBe(1);
    });

    it.each([
      ['failed', undefined],
      ['empty', []],
      ['nobody-in-it', [{ ...member('5'), status: 'REMOVED' }]],
    ])(
      'waits, neither posted nor dropped, on a day of a %s roster',
      async (_what, roster) => {
        const { deps, alerts, news } = await inGroup();
        const result = await runBanWatchDaily(deps, roster);
        expect(result).toMatchObject({ retried: 0, dropped: 0, kept: 1 });
        expect(result.people === undefined).toBe(roster?.length !== 0);
        expect(alerts.posted).toEqual([]);
        // Not lost: posted on the first day the group is read again.
        await runBanWatchDaily(deps, [member('1001')]);
        expect(news()).toEqual(['Meetup member 1001 is in the Meetup group.']);
      },
    );

    it('found again today is today’s alert', async () => {
      const { deps, news } = await inGroup();
      const result = await runBanWatchDaily(deps, [member('1001')]);
      expect(result).toMatchObject({ retried: 0, dropped: 0 });
      expect(news()).toEqual(['Meetup member 1001 is in the Meetup group.']);
    });

    describe('for an RSVP', () => {
      const RSVP = {
        source: 'rsvp',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1001' },
        eventId: '501',
      } as const satisfies BanHit;
      const heldRsvp = async () => {
        const made = wired([ban]);
        await made.deps.store([RSVP], await made.deps.clock());
        made.alerts.store.advance(DAY);
        return made;
      };
      const rsvpNews = (news: string[]) =>
        news.filter((line) => line.includes('RSVP'));

      it('is dropped when their RSVPs were read and it is not among them', async () => {
        const { deps, news } = await heldRsvp();
        deps.upcomingRsvpsOf = vi.fn(
          rsvpsOk([{ eventId: '777', memberId: '1001' }]),
        );
        await runBanWatchDaily(deps, [member('1001')]);
        const RSVPD = 'Meetup member 1001 has an RSVP for an upcoming event.';
        expect(rsvpNews(news())).toEqual([RSVPD]);
        expect(await deps.unposted()).toEqual([]);
        // They take the spot again later: that is news.
        deps.upcomingRsvpsOf = vi.fn(
          rsvpsOk([{ eventId: '501', memberId: '1001' }]),
        );
        await runBanWatchDaily(deps, [member('1001')]);
        expect(rsvpNews(news())).toEqual([RSVPD]);
      });

      it('is dropped when they are not in the group any more', async () => {
        const { deps, news } = await heldRsvp();
        await runBanWatchDaily(deps, others);
        expect(news()).toEqual([]);
        expect(await deps.unposted()).toEqual([]);
      });

      it('says when it was seen when their RSVPs could not be read', async () => {
        const { deps, news } = await heldRsvp();
        deps.upcomingRsvpsOf = vi.fn(rsvpsFailing('1001'));
        await runBanWatchDaily(deps, [member('1001')]);
        expect(rsvpNews(news())).toEqual([
          'Meetup member 1001 had an RSVP for an upcoming event on 20 December 2026 (UTC).',
        ]);
      });
    });

    describe('for a join request', () => {
      const asked = () =>
        heldFrom((deps) => {
          deps.fetchPending = vi.fn(async () => [member('1001')]);
        }, others);

      it('is dropped when the requests were read and it is gone, or when they are in the group', async () => {
        const first = await asked();
        await runBanWatchDaily(first.deps, others);
        expect(first.news()).toEqual([]);
        const second = await asked();
        second.deps.fetchPending = vi.fn(async () => undefined);
        await runBanWatchDaily(second.deps, [member('1001')]);
        expect(second.news()).toEqual([
          'Meetup member 1001 is in the Meetup group.',
        ]);
      });

      it.each<[string, MeetupGroupMember[] | undefined]>([
        ['refused', undefined],
        ['empty', []],
      ])(
        'says when it was seen when the read of the requests was %s',
        async (_what, answer) => {
          const { deps, news } = await asked();
          deps.fetchPending = vi.fn(async () => answer);
          await runBanWatchDaily(deps, others);
          expect(news()).toEqual([
            'Meetup member 1001 had asked to join the Meetup group on 20 December 2026 (UTC).',
          ]);
        },
      );
    });

    describe('for Discord', () => {
      const verify: BanHit = {
        source: 'verify',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1001', discordId: OTHER_DISCORD },
      };
      /** Discord answering for nobody. */
      const silent = async (ids: readonly string[]) => ({
        found: [],
        absent: [],
        asked: ids,
        failed: ids.length,
      });
      const heldVerify = async (hit = verify) => {
        const made = wired([ban]);
        await made.deps.store([hit], await made.deps.clock());
        made.alerts.store.advance(DAY);
        return made;
      };

      it('is dropped when Discord says they are not in the server, also with a stored link', async () => {
        const { deps, news } = await heldVerify();
        deps.linkedAccounts = vi.fn(async () => [
          { discordId: OTHER_DISCORD, meetupId: '1001' },
        ]);
        await runBanWatchDaily(deps, []);
        await runBanWatchDaily(deps, []);
        expect(news()).toEqual([]);
        deps.inServer = vi.fn(serverHas(OTHER_DISCORD));
        await runBanWatchDaily(deps, []);
        await runBanWatchDaily(deps, []);
        expect(news()).toEqual([
          `Discord user ${OTHER_DISCORD} is in the Discord server.`,
        ]);
      });

      it('is today’s news when they are in the server, and has its day when Discord does not say', async () => {
        const { deps, news } = await heldVerify();
        deps.inServer = vi.fn(serverHas(OTHER_DISCORD));
        await runBanWatchDaily(deps, []);
        await runBanWatchDaily(deps, []);
        expect(news()).toEqual([
          `Discord user ${OTHER_DISCORD} is in the Discord server.`,
        ]);
        const failed = await heldVerify();
        failed.deps.inServer = vi.fn(silent);
        await runBanWatchDaily(failed.deps, []);
        await runBanWatchDaily(failed.deps, []);
        expect(failed.news()).toEqual([
          `Discord user ${OTHER_DISCORD} tried to verify with a Meetup account on 20 December 2026 (UTC).`,
        ]);
      });

      it('a match in the server is posted before the join requests are read, and the cursor moves after', async () => {
        const made = wired([ban]);
        made.deps.inServer = vi.fn(serverHas(DISCORD));
        made.deps.fetchPending = vi.fn(async () => {
          expect(made.alerts.posted).toHaveLength(1);
          expect(made.deps.saveServerCursor).not.toHaveBeenCalled();
          return [];
        });
        await runBanWatchDaily(made.deps, others);
        expect(made.deps.fetchPending).toHaveBeenCalledTimes(1);
        expect(made.deps.saveServerCursor).toHaveBeenCalledTimes(1);

        // Cancelled before: the same people are asked about again.
        const cut = wired([ban]);
        const cancel = new AbortController();
        cut.deps.inServer = vi.fn(serverHas(DISCORD));
        cut.deps.fetchPending = vi.fn(async () => {
          cancel.abort();
          return [];
        });
        await runBanWatchDaily(cut.deps, others, cancel.signal);
        expect(cut.alerts.posted).toHaveLength(1);
        expect(cut.deps.saveServerCursor).not.toHaveBeenCalled();
      });

      it('someone looked up for one ban is not matched on the name of another', async () => {
        const made = wired([]);
        made.state.list = [
          { ...ban, names: [] },
          { ...namedBan, banId: 8 },
        ];
        made.deps.linkedAccounts = vi.fn(async () => [
          { discordId: OTHER_DISCORD, meetupId: '1001' },
        ]);
        made.deps.inServer = vi.fn(serverHas(OTHER_DISCORD));
        const result = await runBanWatchDaily(made.deps, [
          member('1001', 'Test Person'),
        ]);
        expect(result).toMatchObject({ roster: 1, server: 1 });
        expect(made.alerts.posted).toHaveLength(2);
        expect(
          made.alerts.posted.every(({ fields }) => fields?.[0].value === '#7'),
        ).toBe(true);
      });

      it('at most ten of them take a place, so the others keep their turn', async () => {
        const made = wired([ban]);
        const ids = Array.from({ length: 14 }, (_, i) =>
          String(444444444444444000n + BigInt(i)),
        );
        const many = Array.from({ length: 30 }, (_, i) =>
          String(333333333333333000n + BigInt(i)),
        );
        await made.deps.store(
          ids.map((discordId) => ({
            ...verify,
            subject: { meetupId: '1001', discordId },
          })),
          await made.deps.clock(),
        );
        made.alerts.store.advance(DAY);
        made.state.list = [{ ...ban, discordIds: many }];
        const asked: (readonly string[])[] = [];
        made.deps.inServer = vi.fn(async (some: readonly string[]) => {
          asked.push(some);
          return serverHas()(some);
        });
        await runBanWatchDaily(made.deps, []);
        expect(asked).toHaveLength(1);
        expect(asked[0]).toHaveLength(BAN_WATCH_SERVER_LOOKUP_MAX);
        expect(asked[0].slice(0, 10)).toEqual(ids.slice(0, 10));
        expect(asked[0].slice(10)).toEqual(many.slice(0, 15));
      });

      it('they are asked about first, and do not move the cursor of the others', async () => {
        const many = Array.from({ length: 30 }, (_, i) =>
          String(333333333333333000n + BigInt(i)),
        );
        const { deps, state } = await heldVerify();
        state.list = [{ ...ban, discordIds: many }];
        const asked: (readonly string[])[] = [];
        deps.inServer = vi.fn(async (ids: readonly string[]) => {
          asked.push(ids);
          return serverHas()(ids);
        });
        await runBanWatchDaily(deps, []);
        expect(asked[0]).toEqual([OTHER_DISCORD, ...many.slice(0, 24)]);
        expect(deps.saveServerCursor).toHaveBeenCalledExactlyOnceWith(many[23]);
        // Only one was reached: the cursor stays where it was.
        const other = await heldVerify();
        other.state.list = [{ ...ban, discordIds: many }];
        other.deps.inServer = vi.fn(async (ids: readonly string[]) => ({
          found: [],
          absent: [],
          asked: ids.slice(0, 1),
          failed: 1,
        }));
        await runBanWatchDaily(other.deps, []);
        expect(other.deps.saveServerCursor).not.toHaveBeenCalled();
      });
    });

    it('today’s id matches go before held ones, within the one limit', async () => {
      const { deps, alerts } = wired([
        { ...ban, banId: 50 },
        ...tenBans.map((b, i) => ({ ...b, meetupIds: [String(8001 + i)] })),
      ]);
      await deps.store(
        [
          {
            source: 'verify',
            match: { banId: 50, reason: 'meetup-id' },
            subject: { meetupId: '1001', discordId: OTHER_DISCORD },
          },
        ],
        await deps.clock(),
      );
      alerts.store.advance(DAY);
      // Discord answers for nobody, so the held one cannot be checked. Nine
      // are in the group, and the last read finds one more waiting to join.
      deps.inServer = vi.fn(async (ids: readonly string[]) => ({
        found: [],
        absent: [],
        asked: ids,
        failed: ids.length,
      }));
      deps.fetchPending = vi.fn(async () => [member('8010')]);
      const roster = Array.from({ length: 9 }, (_, i) =>
        member(String(8001 + i)),
      );
      await runBanWatchDaily(deps, roster);
      const lines = alerts.posted.map((entry) => entry.description ?? '');
      expect(lines).toHaveLength(11);
      expect(lines[9]).toContain('Meetup member 8010 has asked to join');
      expect(lines[10]).toContain('1 more');
      expect(lines.join()).not.toContain(OTHER_DISCORD);
      alerts.posted.length = 0;
      await runBanWatchDaily(deps, roster);
      expect(alerts.posted).toHaveLength(1);
      expect(alerts.posted[0].description).toContain(OTHER_DISCORD);
    });

    it('after the flag was Off for days, nothing old is posted as current', async () => {
      const { deps, alerts, state } = wired([
        ban,
        { ...namedBan, banId: 8, meetupIds: ['1002'] },
      ]);
      alerts.state.postOk = false;
      deps.upcomingRsvpsOf = vi.fn(
        rsvpsOk([{ eventId: '501', memberId: '1001' }]),
      );
      await runBanWatchDaily(deps, [member('1001'), member('1002')]);
      expect(alerts.store.rows.size).toBe(3);
      alerts.state.postOk = true;
      deps.enabled = vi.fn(async () => false);
      alerts.store.advance(30 * DAY);
      await runBanWatchDaily(deps, others);
      expect(alerts.store.rows.size).toBe(3);
      deps.enabled = vi.fn(async () => true);
      // Meetup is down on the first day back.
      deps.upcomingRsvpsOf = vi.fn(async () => {
        throw new Error('meetup down');
      });
      state.list = [ban];
      expect(await runBanWatchDaily(deps, undefined)).toMatchObject({
        retried: 0,
        kept: 2,
      });
      expect(alerts.posted).toEqual([]);
      // Then the group is read, and only their RSVPs are not: that one says so.
      await runBanWatchDaily(deps, [member('1001')]);
      const lines = alerts.posted.map((entry) => entry.description ?? '');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('is in the Meetup group.');
      expect(lines[1]).toMatch(/had an RSVP .* on 20 December 2026 \(UTC\)\./);
    });

    it('of a ban that is not in this run’s list waits for the next run', async () => {
      const { deps, alerts, state, news } = await inGroup();
      // The ban was recorded after the run had read the list.
      const held = await deps.unposted();
      deps.unposted = vi.fn(async () => held);
      state.list = [{ ...ban, banId: 8, meetupIds: ['7007'], discordIds: [] }];
      const result = await runBanWatchDaily(deps, others);
      expect(result).toMatchObject({ retried: 0, dropped: 0 });
      expect(news()).toEqual([]);
      expect(await alerts.store.unposted()).toHaveLength(1);
      state.list = [ban];
      expect(await runBanWatchDaily(deps, undefined)).toMatchObject({
        kept: 1,
      });
    });

    it('is left as it is by a run that was cut short', async () => {
      const { deps, alerts } = await inGroup();
      const cancel = new AbortController();
      deps.fetchPending = vi.fn(async () => {
        cancel.abort();
        return [];
      });
      await runBanWatchDaily(deps, others, cancel.signal);
      expect(alerts.posted).toEqual([]);
      expect(await alerts.store.unposted()).toHaveLength(1);
    });

    it('that cannot be dropped is not posted either', async () => {
      const { deps, alerts } = await inGroup();
      deps.settle = vi.fn(async () => {
        throw new Error('db down');
      });
      await runBanWatchDaily(deps, others);
      expect(alerts.posted).toEqual([]);
    });
  });

  describe('hits are stored before their cursor moves and before they are posted', () => {
    /** What happened, in order, in a run with one hit of each kind. */
    async function order(over: Partial<BanWatchDailyDeps> = {}) {
      const steps: string[] = [];
      const note = (what: string) => (hits: readonly BanHit[]) => {
        hits.forEach((hit) => steps.push(`${what} ${hit.source}`));
      };
      const { deps } = fakeDeps({
        watchList: vi.fn(async () => [{ ...BAN, discordIds: [DISCORD] }]),
        inServer: vi.fn(serverHas(DISCORD)),
        fetchPending: vi.fn(async () => [member('1002')]),
        saveServerCursor: vi.fn(async () => {
          steps.push('cursor');
        }),
        store: vi.fn(async (hits: readonly BanHit[]) => note('store')(hits)),
        report: vi.fn(async (hits: readonly BanHit[]) => note('post')(hits)),
        ...over,
      });
      await runBanWatchDaily(deps, [member('5')]);
      return steps;
    }

    it('for the server and for join requests', async () => {
      expect(await order()).toEqual([
        'store server-join',
        'post server-join',
        'cursor',
        'store pending',
        'post pending',
      ]);
    });

    it('the server cursor stays when its hits could not be stored', async () => {
      const steps = await order({
        store: vi.fn(async () => {
          throw new Error('db down');
        }),
      });
      expect(steps).toEqual(['post server-join', 'post pending']);
    });
  });

  it('the alert cap: what is over it waits for the group to be read, and all arrive in the end', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => String(2001 + i));
    const { deps, alerts } = wired([
      { ...namedBan, meetupIds: ['9001', ...ids] },
    ]);
    const roster = ids.map((id) => member(id));
    deps.fetchPending = vi.fn(async () => [member('9001')]);
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted).toHaveLength(11);
    expect(alerts.posted[10].description).toContain('3 more');
    // The next day the roster read fails: nobody can say who is still in the
    // group, so the stored ones wait one more day.
    deps.fetchPending = vi.fn(async () => []);
    await runBanWatchDaily(deps, undefined);
    expect(alerts.store.postedCount()).toBe(10);
    await runBanWatchDaily(deps, roster);
    expect(alerts.store.postedCount()).toBe(13);
  });

  it('one person with many RSVPs does not use up the cap, and every event is alerted once', async () => {
    const { deps, alerts } = wired([
      { ...namedBan, meetupIds: ['9001', '9002', '2001'] },
    ]);
    const roster = [member('9001'), member('9002')];
    // Found by a later read than the RSVPs.
    deps.fetchPending = vi.fn(async () => [member('2001')]);
    const events = Array.from({ length: 15 }, (_, i) => ({
      eventId: String(501 + i),
      memberId: '9001',
    }));
    deps.upcomingRsvpsOf = vi.fn(
      rsvpsOk([...events, { eventId: '501', memberId: '9002' }]),
    );
    await runBanWatchDaily(deps, roster);
    const first = alerts.posted.map((entry) => entry.description ?? '');
    expect(first.filter((d) => d.includes('9001 has an RSVP'))).toHaveLength(3);
    expect(first.filter((d) => d.includes('9002 has an RSVP'))).toHaveLength(1);
    expect(first.filter((d) => d.includes('2001 has asked'))).toHaveLength(1);
    for (let day = 0; day < 6; day += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runBanWatchDaily(deps, roster);
    }
    // 2 in the group, 1 asking to join, 15 and 1 RSVPs.
    expect(alerts.store.postedCount()).toBe(19);
    const seen = alerts.posted
      .filter((entry) => entry.description?.includes('has an RSVP'))
      .map((entry) => JSON.stringify(entry));
    expect(new Set(seen).size).toBe(16);
    expect(seen).toHaveLength(16);
  });

  it('a pending read that hangs costs neither the hits before it nor the rest of the run', async () => {
    vi.useFakeTimers();
    try {
      const { deps, alerts } = wired([
        { ...namedBan, meetupIds: ['9001', '2001'] },
      ]);
      let stop: AbortSignal | undefined;
      deps.fetchPending = vi.fn((signal?: AbortSignal) => {
        stop = signal;
        return new Promise<undefined>(() => undefined);
      });
      deps.upcomingRsvpsOf = vi.fn(
        rsvpsOk([{ eventId: '501', memberId: '9001' }]),
      );
      const run = runBanWatchDaily(deps, [
        member('9001'),
        { ...member('2001'), status: null },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      // Already out while the read hangs. The one without a status, who may be
      // asking to join, is stored.
      expect(alerts.store.postedCount()).toBe(2);
      expect(alerts.store.rows.size).toBe(3);
      await vi.advanceTimersByTimeAsync(BAN_WATCH_PENDING_MS);
      expect((await run).pendingRead).toBe('unavailable');
      expect(stop?.aborted).toBe(true);
      expect(alerts.store.postedCount()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a run stopped part way leaves its hits stored for the next', async () => {
    const { deps, alerts } = wired([namedBan]);
    const cancel = new AbortController();
    const rsvps = deps.upcomingRsvpsOf;
    deps.upcomingRsvpsOf = vi.fn(async (ids: readonly string[]) => {
      cancel.abort();
      return rsvpsOk()(ids);
    });
    await runBanWatchDaily(deps, [member('9001')], cancel.signal);
    expect(alerts.posted).toEqual([]);
    deps.upcomingRsvpsOf = rsvps;
    await runBanWatchDaily(deps, [member('9001')]);
    expect(alerts.posted).toHaveLength(1);
  });

  it('eleven hits: the last one arrives on the second day', async () => {
    const { deps, alerts } = wired([...tenBans, namedBan]);
    const roster = [
      ...tenBans.map((ban) => member(ban.meetupIds[0])),
      member('9001'),
    ];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.title)).toEqual([
      ...Array.from({ length: 10 }, () => 'URGENT: possible banned member'),
      'Ban watch: more hits than usual',
    ]);
    expect(alerts.posted[10].description).toContain('1 more');

    alerts.posted.length = 0;
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.description)).toEqual([
      expect.stringContaining('Meetup member 9001 is in the Meetup group.'),
    ]);

    alerts.posted.length = 0;
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted).toEqual([]);
  });

  it('a ban added later is compared with members who were already checked', async () => {
    const { deps, alerts, state } = wired(tenBans);
    const roster = [member('9001')];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted).toEqual([]);
    state.list = [...tenBans, namedBan];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.title)).toEqual([
      'URGENT: possible banned member',
    ]);
  });

  it('a rerun after a failed post posts it once', async () => {
    const { deps, alerts } = wired([namedBan]);
    alerts.state.postOk = false;
    await runBanWatchDaily(deps, [member('9001')]);
    expect(alerts.posted).toEqual([]);
    alerts.state.postOk = true;
    await runBanWatchDaily(deps, [member('9001')]);
    await runBanWatchDaily(deps, [member('9001')]);
    expect(alerts.posted).toHaveLength(1);
    expect(alerts.store.rows.get('99|roster|m:9001')?.posted).toBe(true);
  });
});

describe('who counts as in the group', () => {
  const as = (
    id: string,
    status: string | null | undefined,
    name: string | null = null,
  ): MeetupGroupMember => ({ ...member(id, name), status });
  const OUT = MEMBERSHIP_STATUSES.filter(
    (s) => !['ACTIVE', 'LEADER', 'PENDING', 'UNAPPROVED'].includes(s),
  );

  it.each(['ACTIVE', 'LEADER'])(
    'a member who is %s alerts by id, not by name',
    async (status) => {
      const { deps, hits } = fakeDeps();
      const result = await runBanWatchDaily(deps, [
        as('1001', status),
        as('2001', status, 'Test Person'),
      ]);
      expect(hits().map((h) => [h.source, h.match.reason])).toEqual([
        ['roster', 'meetup-id'],
      ]);
      expect(result.people).toMatchObject({ total: 2, leftOut: 0, unknown: 0 });
    },
  );

  it.each(OUT)(
    'someone on the roster who is %s does not, nor are their RSVPs read',
    async (status) => {
      const { deps, hits } = fakeDeps();
      const roster = [
        member('5'),
        as('1001', status),
        as('2001', status, 'Test Person'),
      ];
      // Also when Meetup answers the read of join requests with everyone.
      deps.fetchPending = vi.fn(async () => roster);
      const result = await runBanWatchDaily(deps, roster);
      expect(hits()).toEqual([]);
      expect(deps.store).not.toHaveBeenCalled();
      expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
      expect(result.people).toEqual({
        total: 3,
        byStatus: { ACTIVE: 1, [status]: 2 },
        leftOut: 2,
        unknown: 0,
      });
    },
  );

  it.each(['PENDING', 'UNAPPROVED'])(
    'someone the roster has as %s has asked to join, once, whatever the other read says',
    async (status) => {
      const asking = as('1001', status);
      for (const answer of [undefined, [], [asking]]) {
        const { deps, hits } = fakeDeps({
          fetchPending: vi.fn(async () => answer),
        });
        // eslint-disable-next-line no-await-in-loop
        const result = await runBanWatchDaily(deps, [member('5'), asking]);
        expect(hits()).toEqual([
          {
            source: 'pending',
            match: { banId: 7, reason: 'meetup-id' },
            subject: { meetupId: '1001' },
          },
        ]);
        expect(result).toMatchObject({ roster: 0, pending: 1 });
      }
    },
  );

  it.each([undefined, null, '', 'active', 'SOMETHING_NEW'])(
    'with the status %j an id still alerts, a name does not, and both are counted',
    async (status) => {
      const { deps, hits } = fakeDeps();
      const result = await runBanWatchDaily(deps, [
        member('5'),
        as('1001', status),
        as('2001', status, 'Test Person'),
      ]);
      expect(hits().map((h) => [h.match.reason, h.subject.meetupId])).toEqual([
        ['meetup-id', '1001'],
      ]);
      expect(deps.upcomingRsvpsOf).toHaveBeenCalledWith(
        ['1001'],
        NOW,
        undefined,
      );
      expect(result.people).toEqual({
        total: 3,
        byStatus: { ACTIVE: 1, UNKNOWN: 2 },
        leftOut: 0,
        unknown: 2,
      });
    },
  );

  it('should Meetup give nobody a status, every banned id still alerts', async () => {
    const { deps, hits } = fakeDeps();
    await runBanWatchDaily(deps, [as('1001', null), as('1002', undefined)]);
    expect(hits().map((h) => h.subject.meetupId)).toEqual(['1001', '1002']);
  });

  it.each([
    ['REMOVED only', ['REMOVED']],
    ['one unknown among them', ['REMOVED', null]],
    ['one asking among them', ['REMOVED', 'PENDING']],
    ['nothing but unknown', [null, 'SOMETHING_NEW']],
  ])('a roster of %s counts as not read', async (_what, statuses) => {
    const waits: BanHit = {
      source: 'roster',
      match: { banId: 7, reason: 'meetup-id' },
      subject: { meetupId: '1002' },
      seenAt: new Date('2026-12-22T09:00:00Z'),
    };
    const { deps } = fakeDeps({
      unposted: vi.fn(async () => [waits]),
      sightings: vi.fn(async () => [
        {
          banId: 7,
          source: 'roster' as const,
          subjectKey: 'm:1001',
          reason: 'meetup-id' as const,
          left: false,
        },
      ]),
    });
    const result = await runBanWatchDaily(
      deps,
      statuses.map((status, i) => as(String(5001 + i), status)),
    );
    // As on a day without a roster: RSVPs are asked for every banned id, what
    // waits is kept, and nobody has left.
    expect(deps.upcomingRsvpsOf).toHaveBeenCalledWith(
      ['1001', '1002'],
      NOW,
      undefined,
    );
    expect(result).toMatchObject({ dropped: 0, kept: 1 });
    expect(result.people).toBeUndefined();
    expect(deps.goneFromGroup).not.toHaveBeenCalled();
    expect(deps.markLeft).not.toHaveBeenCalled();
  });

  describe('when the join requests say otherwise than the roster', () => {
    const PENDING_HIT = {
      source: 'pending',
      match: { banId: 7, reason: 'meetup-id' },
      subject: { meetupId: '1001' },
    };
    const members = [member('5'), member('6'), member('7')];

    it.each([...OUT, null, 'SOMETHING_NEW'])(
      'a banned id the roster has as %s and that asks to join is alerted for that, once',
      async (status) => {
        const { deps, hits } = fakeDeps({
          fetchPending: vi.fn(async () => [
            member('1001'),
            member('2001', 'Test Person'),
          ]),
        });
        const result = await runBanWatchDaily(deps, [
          ...members,
          as('1001', status),
          as('2001', status, 'Test Person'),
        ]);
        expect(hits()).toEqual([PENDING_HIT]);
        expect(result).toMatchObject({ roster: 0, pending: 1 });
      },
    );

    it('an answer that has the group itself in it says nothing about who asks', async () => {
      const { deps, hits } = fakeDeps({
        fetchPending: vi.fn(async () => [...members, member('1001')]),
      });
      await runBanWatchDaily(deps, [...members, as('1001', 'REMOVED')]);
      expect(hits()).toEqual([]);
    });
  });

  it('logs counts by status and what was left out, and no name or id', async () => {
    const info = vi.spyOn(Logger.prototype, 'info').mockReturnValue(undefined);
    try {
      const { deps } = fakeDeps();
      await runBanWatchDailySafely(deps, [
        member('5'),
        as('1001', 'BLOCKED', 'Test Person'),
        as('2001', 'SOMETHING_NEW', 'Test Person'),
      ]);
      const line = info.mock.calls.map(([text]) => String(text)).at(-1);
      expect(line).toMatch(
        /roster of 3 \(ACTIVE 1, BLOCKED 1, UNKNOWN 1\), 1 not members left out, 1 of unknown status$/,
      );
      expect(line).not.toMatch(/1001|2001|Test|SOMETHING/);
    } finally {
      info.mockRestore();
    }
  });
});

describe('runBanWatchDailySafely', () => {
  afterEach(() => vi.useRealTimers());

  it('swallows a thrown error', async () => {
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await expect(
      runBanWatchDailySafely(deps, [member('1001')]),
    ).resolves.toBeUndefined();
  });

  it('swallows a failing report', async () => {
    const { deps } = fakeDeps({
      report: vi.fn(async () => {
        throw new Error('discord down');
      }),
    });
    await expect(
      runBanWatchDailySafely(deps, [member('1001')]),
    ).resolves.toBeUndefined();
  });

  it('gives up at its deadline', async () => {
    vi.useFakeTimers();
    const { deps } = fakeDeps({
      watchList: vi.fn(() => new Promise<BanWatchEntry[]>(() => undefined)),
    });
    let done = false;
    const run = runBanWatchDailySafely(deps, [member('1001')]).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(BAN_WATCH_DEADLINE_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(done).toBe(true);
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('cancels the run at its deadline, so a slow walk stops and nothing is posted late', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const { deps } = fakeDeps({
      upcomingRsvpsOf: vi.fn(
        (_ids: readonly string[], _now: Date, signal?: AbortSignal) => {
          seen = signal;
          return new Promise<RsvpAnswer>((resolve) => {
            release = () =>
              resolve({
                rsvps: [{ eventId: '501', memberId: '1001' }],
                read: ['1001'],
                failed: [],
              });
          });
        },
      ),
    });
    const run = runBanWatchDailySafely(deps, [member('1001')]);
    await vi.advanceTimersByTimeAsync(BAN_WATCH_DEADLINE_MS);
    await run;
    expect(seen?.aborted).toBe(true);
    // The slow read finally answers: the run does not go on to post.
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });
});
