import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanWatchEntry } from '../../../../src/lib/bans/types.js';
import { BanHit } from '../../../../src/lib/bans/watch/alert.js';
import {
  BAN_WATCH_DEADLINE_MS,
  BAN_WATCH_FIRST_SEEN_MAX,
  BAN_WATCH_RSVP_LOOKUP_MAX,
  BanWatchDailyDeps,
  runBanWatchDaily,
  runBanWatchDailySafely,
} from '../../../../src/lib/bans/watch/daily.js';
import { MeetupGroupMember } from '../../../../src/lib/client/meetup/types.js';

const NOW = new Date('2026-12-23T18:00:00Z');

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

function fakeDeps(over: Partial<BanWatchDailyDeps> = {}) {
  const reported: BanHit[][] = [];
  const deps = {
    enabled: vi.fn(async () => true),
    watchList: vi.fn(async () => [BAN]),
    upcomingRsvpsOf: vi.fn(
      async (): Promise<{ eventId: string; memberId: string }[]> => [],
    ),
    fetchPending: vi.fn(
      async (): Promise<readonly MeetupGroupMember[] | undefined> => [],
    ),
    report: vi.fn(async (hits: readonly BanHit[]) => {
      reported.push([...hits]);
    }),
    now: () => NOW,
    ...over,
  } satisfies BanWatchDailyDeps;
  const hits = () => reported.flat();
  return { deps, hits };
}

describe('runBanWatchDaily', () => {
  it('alerts for a banned id on the roster, whatever name it has now', async () => {
    const { deps, hits } = fakeDeps();
    const result = await runBanWatchDaily(
      deps,
      [member('5', 'Other Human'), member('1002', 'New Name')],
      new Set(),
    );
    expect(hits()).toEqual([
      {
        source: 'roster',
        match: { banId: 7, reason: 'meetup-id' },
        subject: { meetupId: '1002' },
      },
    ]);
    expect(result).toMatchObject({ roster: 1, rsvp: 0, pending: 0 });
  });

  it('name-matches first sightings only', async () => {
    const { deps, hits } = fakeDeps();
    await runBanWatchDaily(
      deps,
      [member('2001', 'Test Person'), member('2002', 'person test')],
      new Set(['2002']),
    );
    expect(hits()).toEqual([
      {
        source: 'roster',
        match: { banId: 7, reason: 'name' },
        subject: { meetupId: '2002' },
      },
    ]);
  });

  it('never puts a name in a hit', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [member('3001', 'Test Person')]),
    });
    await runBanWatchDaily(
      deps,
      [member('2002', 'Test Person')],
      new Set(['2002']),
    );
    expect(hits()).toHaveLength(2);
    expect(JSON.stringify(hits())).not.toMatch(/Test|Person/);
  });

  it(`skips the name pass when more than ${BAN_WATCH_FIRST_SEEN_MAX} first sightings (a backfill)`, async () => {
    const { deps, hits } = fakeDeps();
    const roster = Array.from({ length: 201 }, (_, i) =>
      member(String(2000 + i), 'Test Person'),
    );
    roster.push(member('1001', 'Test Person'));
    const result = await runBanWatchDaily(
      deps,
      roster,
      new Set(roster.map((m) => m.id)),
    );
    // The id match still alerts; none of the 201 same-name members do.
    expect(hits().map((h) => h.match.reason)).toEqual(['meetup-id']);
    expect(result.namePass).toBe(false);
  });

  it('runs the name pass at exactly the limit', async () => {
    const { deps, hits } = fakeDeps();
    const roster = Array.from({ length: BAN_WATCH_FIRST_SEEN_MAX }, (_, i) =>
      member(String(2000 + i), i === 0 ? 'Test Person' : 'Other Human'),
    );
    await runBanWatchDaily(deps, roster, new Set(roster.map((m) => m.id)));
    expect(hits().map((h) => h.match.reason)).toEqual(['name']);
  });

  it('skips the name pass when first sightings are unknown', async () => {
    const { deps, hits } = fakeDeps();
    await runBanWatchDaily(deps, [member('2002', 'Test Person')], undefined);
    expect(hits()).toEqual([]);
  });

  it('a common first name on a ban does not match the members who share it', async () => {
    const { deps, hits } = fakeDeps({
      watchList: vi.fn(async () => [
        { banId: 3, meetupIds: ['1001'], discordIds: [], names: ['Test'] },
      ]),
    });
    const roster = Array.from({ length: 50 }, (_, i) =>
      member(String(2000 + i), `Test Human${i}`),
    );
    await runBanWatchDaily(deps, roster, new Set(roster.map((m) => m.id)));
    expect(hits()).toEqual([]);
  });

  it('alerts for a banned id with an upcoming RSVP, with the event id', async () => {
    const upcomingRsvpsOf = vi.fn(async () => [
      { eventId: '501', memberId: '1001' },
    ]);
    const { deps, hits } = fakeDeps({ upcomingRsvpsOf });
    const result = await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(upcomingRsvpsOf).toHaveBeenCalledWith(['1001'], NOW);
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
    await runBanWatchDaily(deps, [member('5')], new Set());
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
  });

  it('ignores an RSVP answer for an id that is not banned', async () => {
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async () => [{ eventId: '501', memberId: '5' }]),
    });
    await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(hits().filter((h) => h.source === 'rsvp')).toEqual([]);
  });

  it('matches pending members by id and by name', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [
        member('1002', 'Whoever'),
        member('3001', 'Test Persn'),
        member('3002', 'Other Human'),
      ]),
    });
    const result = await runBanWatchDaily(deps, [], new Set());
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

  it('stays quiet when the pending read is unavailable', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => undefined),
    });
    const result = await runBanWatchDaily(deps, [member('5')], new Set());
    expect(result.pendingRead).toBe('unavailable');
    expect(hits()).toEqual([]);
  });

  it('stays quiet when the pending read is empty', async () => {
    const { deps, hits } = fakeDeps();
    const result = await runBanWatchDaily(deps, [member('5')], new Set());
    expect(result.pendingRead).toBe('empty');
    expect(hits()).toEqual([]);
  });

  it('a pending read that throws is unavailable, and the roster hits still go out', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => {
        throw new Error('meetup said no');
      }),
    });
    const result = await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(result.pendingRead).toBe('unavailable');
    expect(hits().map((h) => h.source)).toEqual(['roster']);
  });

  it('an RSVP read that throws loses only the RSVP hits', async () => {
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async () => {
        throw new Error('meetup said no');
      }),
    });
    const result = await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(hits().map((h) => h.source)).toEqual(['roster']);
    expect(result.rsvp).toBe(0);
  });

  it('runs RSVP and pending when the roster is undefined', async () => {
    const upcomingRsvpsOf = vi.fn(async () => [
      { eventId: '501', memberId: '1002' },
    ]);
    const { deps, hits } = fakeDeps({
      upcomingRsvpsOf,
      fetchPending: vi.fn(async () => [member('1001')]),
    });
    const result = await runBanWatchDaily(deps, undefined, undefined);
    // With no roster to narrow them, every banned id is asked about.
    expect(upcomingRsvpsOf).toHaveBeenCalledWith(['1001', '1002'], NOW);
    expect(hits().map((h) => h.source)).toEqual(['rsvp', 'pending']);
    expect(result).toMatchObject({ roster: 0, rsvp: 1, pending: 1 });
  });

  it(`asks about at most ${BAN_WATCH_RSVP_LOOKUP_MAX} ids' RSVPs in one run`, async () => {
    const many: BanWatchEntry[] = Array.from({ length: 40 }, (_, i) => ({
      banId: i + 1,
      meetupIds: [String(1001 + i)],
      discordIds: [],
      names: [],
    }));
    const upcomingRsvpsOf = vi.fn(
      async (_ids: readonly string[], _now: Date) => [],
    );
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => many),
      upcomingRsvpsOf,
    });
    await runBanWatchDaily(deps, undefined, undefined);
    expect(upcomingRsvpsOf.mock.calls[0][0]).toHaveLength(
      BAN_WATCH_RSVP_LOOKUP_MAX,
    );
  });

  it('puts id hits ahead of name hits, so the alert cap keeps the urgent ones', async () => {
    const { deps, hits } = fakeDeps({
      fetchPending: vi.fn(async () => [member('1001')]),
    });
    await runBanWatchDaily(
      deps,
      [member('2002', 'Test Person')],
      new Set(['2002']),
    );
    expect(hits().map((h) => h.match.reason)).toEqual(['meetup-id', 'name']);
  });

  it('reports all of a run in one call, so one cap covers the run', async () => {
    const { deps } = fakeDeps({
      upcomingRsvpsOf: vi.fn(async () => [
        { eventId: '501', memberId: '1001' },
      ]),
      fetchPending: vi.fn(async () => [member('1002')]),
    });
    await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(deps.report).toHaveBeenCalledTimes(1);
  });

  it('reads nothing when the flag is off', async () => {
    const { deps } = fakeDeps({ enabled: vi.fn(async () => false) });
    const result = await runBanWatchDaily(deps, [member('1001')], new Set());
    expect(result).toEqual({
      roster: 0,
      rsvp: 0,
      pending: 0,
      pendingRead: 'skipped',
      namePass: false,
      bans: 0,
    });
    expect(deps.watchList).not.toHaveBeenCalled();
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('asks Meetup nothing and reports nothing when there are no bans', async () => {
    const { deps } = fakeDeps({ watchList: vi.fn(async () => []) });
    const result = await runBanWatchDaily(
      deps,
      [member('1001', 'Test Person')],
      new Set(['1001']),
    );
    expect(result.pendingRead).toBe('skipped');
    expect(deps.upcomingRsvpsOf).not.toHaveBeenCalled();
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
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
      runBanWatchDailySafely(deps, [member('1001')], new Set()),
    ).resolves.toBeUndefined();
  });

  it('swallows a failing report', async () => {
    const { deps } = fakeDeps({
      report: vi.fn(async () => {
        throw new Error('discord down');
      }),
    });
    await expect(
      runBanWatchDailySafely(deps, [member('1001')], new Set()),
    ).resolves.toBeUndefined();
  });

  it('gives up at its deadline', async () => {
    vi.useFakeTimers();
    const { deps } = fakeDeps({
      watchList: vi.fn(() => new Promise<BanWatchEntry[]>(() => undefined)),
    });
    let done = false;
    const run = runBanWatchDailySafely(deps, [member('1001')], new Set()).then(
      () => {
        done = true;
      },
    );
    await vi.advanceTimersByTimeAsync(BAN_WATCH_DEADLINE_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(done).toBe(true);
    expect(deps.report).not.toHaveBeenCalled();
  });
});
