import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanWatchEntry } from '../../../../src/lib/bans/types.js';
import { BanHit, reportBanHits } from '../../../../src/lib/bans/watch/alert.js';
import {
  BAN_WATCH_DEADLINE_MS,
  BAN_WATCH_RSVP_LOOKUP_MAX,
  BAN_WATCH_SERVER_LOOKUP_MAX,
  BanWatchDailyDeps,
  lookupWindow,
  runBanWatchDaily,
  runBanWatchDailySafely,
} from '../../../../src/lib/bans/watch/daily.js';
import { MeetupGroupMember } from '../../../../src/lib/client/meetup/types.js';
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
    upcomingRsvpsOf: vi.fn(rsvpsOk()),
    fetchPending: vi.fn(
      async (): Promise<readonly MeetupGroupMember[] | undefined> => [],
    ),
    linkedAccounts: vi.fn(
      async (): Promise<{ discordId: string; meetupId: string | null }[]> => [],
    ),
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

  it('compares the name of every member on the roster, new or not', async () => {
    const { deps, hits } = fakeDeps();
    await runBanWatchDaily(deps, [
      member('2001', 'Test Person'),
      member('2002', 'person test'),
      member('2003', 'Other Human'),
    ]);
    expect(hits().map((h) => [h.match.reason, h.subject.meetupId])).toEqual([
      ['name', '2001'],
      ['name', '2002'],
    ]);
  });

  it('never puts a name in a hit', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [member('3001', 'Test Person')]),
    });
    await runBanWatchDaily(deps, [member('2002', 'Test Person')]);
    expect(hits()).toHaveLength(2);
    expect(JSON.stringify(hits())).not.toMatch(/Test|Person/);
  });

  it('a common first name on a ban does not match the members who have more to their name', async () => {
    const { deps, hits } = fakeDeps({
      watchList: vi.fn(async () => [
        { banId: 3, meetupIds: ['1001'], discordIds: [], names: ['Test'] },
      ]),
    });
    const roster = Array.from({ length: 50 }, (_, i) =>
      member(String(2000 + i), `Test Human${i}`),
    );
    await runBanWatchDaily(deps, roster);
    expect(hits()).toEqual([]);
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

  it('matches pending members by id and by name', async () => {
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
      {
        source: 'pending',
        match: { banId: 7, reason: 'name' },
        subject: { meetupId: '3001' },
      },
    ]);
    expect(result).toMatchObject({ pending: 2, pendingRead: 'ok' });
  });

  it('drops a pending answer that is already on the roster', async () => {
    // Meetup ignoring the status filter answers with the whole group.
    const roster = [member('1001'), member('2001', 'Test Person')];
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [...roster, member('1002')]),
    });
    const result = await runBanWatchDaily(deps, roster);
    expect(hits().map((h) => [h.source, h.subject.meetupId])).toEqual([
      ['roster', '1001'],
      ['pending', '1002'],
      ['roster', '2001'],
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

    it('one member whose read always fails holds up nobody for long', async () => {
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
      // The members after the failing one were read the same day.
      expect(reached).toEqual(
        new Set(ids.slice(0, 25).filter((id) => id !== bad)),
      );
      expect(first.rsvpRead).toBe('partial');
      // It is asked first again, twice more, and then passed.
      expect(cursor.value).toBe(ids[9]);
      await runBanWatchDaily(deps, undefined);
      expect(windows[1][0]).toBe(bad);
      expect(cursor.value).toBe(ids[9]);
      await runBanWatchDaily(deps, undefined);
      expect(windows[2][0]).toBe(bad);
      expect(cursor.value).toBe(ids[34]);
      await runBanWatchDaily(deps, undefined);
      expect(reached).toEqual(new Set(ids.filter((id) => id !== bad)));
      // Still failing on later laps, it no longer holds the cursor at all.
      for (let day = 0; day < 4; day += 1) {
        const before = cursor.value;
        // eslint-disable-next-line no-await-in-loop
        await runBanWatchDaily(deps, undefined);
        expect(cursor.value).not.toBe(before);
      }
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

    it('reports a stored link of a banned Discord id as the verify it came from', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
          { discordId: OTHER_DISCORD, meetupId: '4004' },
        ]),
      });
      const result = await runBanWatchDaily(deps, []);
      expect(hits()).toEqual([
        {
          source: 'verify',
          match: { banId: 7, reason: 'discord-id' },
          subject: { discordId: DISCORD, meetupId: '3003' },
        },
      ]);
      expect(result.links).toBe(1);
    });

    it('reports a stored link of a banned Meetup id, with the Discord account behind it', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: OTHER_DISCORD, meetupId: '1001' },
          { discordId: '333333333333333333', meetupId: null },
        ]),
      });
      await runBanWatchDaily(deps, []);
      expect(hits()).toEqual([
        {
          source: 'verify',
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

    it('one person linked and in the server is one alert, not two', async () => {
      const { deps, hits } = withList({
        linkedAccounts: vi.fn(async () => [
          { discordId: DISCORD, meetupId: '3003' },
        ]),
        inServer: vi.fn(serverHas(DISCORD)),
      });
      await runBanWatchDaily(deps, []);
      expect(hits().map((h) => h.source)).toEqual(['verify']);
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
        report: (found) => reportBanHits(alerts.deps, found),
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
      expect(alerts.posted[0].description).toContain(
        `Discord user ${DISCORD} tried to verify with a Meetup account.`,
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
        report: (found) => reportBanHits(alerts.deps, found),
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
        report: (found) => reportBanHits(alerts.deps, found),
      });
      await runBanWatchDaily(deps, []);
      expect(alerts.posted).toHaveLength(1);
    });
  });

  it('puts id hits ahead of name hits, so the alert cap keeps the urgent ones', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [member('1001')]),
    });
    await runBanWatchDaily(deps, [member('2002', 'Test Person')]);
    expect(hits().map((h) => h.match.reason)).toEqual(['meetup-id', 'name']);
  });

  it('posts again what an earlier run or a live check could not post', async () => {
    const stored: BanHit = {
      source: 'verify',
      match: { banId: 7, reason: 'meetup-id' },
      subject: { meetupId: '1001', discordId: DISCORD },
    };
    const { deps, hits } = fakeDeps({ unposted: vi.fn(async () => [stored]) });
    const result = await runBanWatchDaily(deps, [
      member('2002', 'Test Person'),
    ]);
    expect(hits()).toEqual([
      stored,
      {
        source: 'roster',
        match: { banId: 7, reason: 'name' },
        subject: { meetupId: '2002' },
      },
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

  it('reports all of a run in one call, so one cap covers the run', async () => {
    const { deps } = fakeDeps({
      upcomingRsvpsOf: vi.fn(rsvpsOk([{ eventId: '501', memberId: '1001' }])),
      fetchPending: vi.fn(async () => [member('1002')]),
    });
    await runBanWatchDaily(deps, [member('1001')]);
    expect(deps.report).toHaveBeenCalledTimes(1);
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
      bans: 0,
    });
    expect(deps.watchList).not.toHaveBeenCalled();
    expect(deps.unposted).not.toHaveBeenCalled();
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
      report: (found, signal) =>
        reportBanHits(alerts.deps, found, undefined, signal),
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
      report: (found, signal) =>
        reportBanHits(alerts.deps, found, undefined, signal),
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
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => state.list),
      unposted: async () => [],
      report: (hits) => reportBanHits(alerts.deps, hits),
    });
    return { deps, alerts, state };
  }

  it('ten id hits and one near name: the name alert arrives on the second day', async () => {
    const { deps, alerts } = wired([...tenBans, namedBan]);
    const roster = [
      member('2001', 'Test Person'),
      ...tenBans.map((ban) => member(ban.meetupIds[0])),
    ];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.title)).toEqual([
      ...Array.from({ length: 10 }, () => 'URGENT: possible banned member'),
      'Ban watch: more hits than usual',
    ]);
    expect(alerts.posted[10].description).toContain('1 more');

    alerts.posted.length = 0;
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.title)).toEqual([
      'Check: name close to a ban record',
    ]);

    alerts.posted.length = 0;
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted).toEqual([]);
  });

  it('a ban added later is compared with members who were already checked', async () => {
    const { deps, alerts, state } = wired(tenBans);
    const roster = [member('2001', 'Test Person')];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted).toEqual([]);
    state.list = [...tenBans, namedBan];
    await runBanWatchDaily(deps, roster);
    expect(alerts.posted.map((entry) => entry.title)).toEqual([
      'Check: name close to a ban record',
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
