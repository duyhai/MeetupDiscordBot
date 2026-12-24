import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanWatchEntry } from '../../../../src/lib/bans/types.js';
import { BanHit, reportBanHits } from '../../../../src/lib/bans/watch/alert.js';
import {
  BAN_WATCH_DEADLINE_MS,
  BAN_WATCH_RSVP_LOOKUP_MAX,
  BanWatchDailyDeps,
  rsvpLookupWindow,
  runBanWatchDaily,
  runBanWatchDailySafely,
} from '../../../../src/lib/bans/watch/daily.js';
import { MeetupGroupMember } from '../../../../src/lib/client/meetup/types.js';
import { fakeAlertDeps } from './fakeHitStore.js';

const NOW = new Date('2026-12-23T18:00:00Z');
const DAY_MS = 86_400_000;
const DISCORD = '111111111111111111';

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
    unposted: vi.fn(async (): Promise<BanHit[]> => []),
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

  it('a common first name on a ban does not match the members who share it', async () => {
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
    const upcomingRsvpsOf = vi.fn(async () => [
      { eventId: '501', memberId: '1001' },
    ]);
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
      upcomingRsvpsOf: vi.fn(async () => [{ eventId: '501', memberId: '5' }]),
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

  it(`asks about at most ${BAN_WATCH_RSVP_LOOKUP_MAX} ids' RSVPs in one run, and gets round to every id`, async () => {
    const many: BanWatchEntry[] = Array.from({ length: 40 }, (_, i) => ({
      banId: i + 1,
      meetupIds: [String(1001 + i)],
      discordIds: [],
      names: [],
    }));
    const asked = new Set<string>();
    let now = NOW;
    const upcomingRsvpsOf = vi.fn(async (ids: readonly string[]) => {
      expect(ids).toHaveLength(BAN_WATCH_RSVP_LOOKUP_MAX);
      ids.forEach((id) => asked.add(id));
      return [];
    });
    const { deps } = fakeDeps({
      watchList: vi.fn(async () => many),
      upcomingRsvpsOf,
      now: () => now,
    });
    await runBanWatchDaily(deps, undefined);
    expect(asked.size).toBe(BAN_WATCH_RSVP_LOOKUP_MAX);
    now = new Date(NOW.getTime() + DAY_MS);
    await runBanWatchDaily(deps, undefined);
    // The 26th id and every one after it had their turn on the second day.
    expect(asked.size).toBe(40);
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
      upcomingRsvpsOf: vi.fn(async () => [
        { eventId: '501', memberId: '1001' },
      ]),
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
      retried: 0,
      bans: 0,
    });
    expect(deps.watchList).not.toHaveBeenCalled();
    expect(deps.unposted).not.toHaveBeenCalled();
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
      upcomingRsvpsOf: vi.fn(async () => {
        cancel.abort();
        return [{ eventId: '501', memberId: '1001' }];
      }),
    });
    await runBanWatchDaily(deps, [member('1001')], cancel.signal);
    expect(deps.upcomingRsvpsOf).toHaveBeenCalledWith(
      ['1001'],
      NOW,
      cancel.signal,
    );
    expect(deps.fetchPending).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
  });
});

describe('rsvpLookupWindow', () => {
  const ids = Array.from({ length: 60 }, (_, i) => String(1001 + i));

  it('is everyone when they fit', () => {
    expect(rsvpLookupWindow(['3', '1', '2'], NOW)).toEqual(['1', '2', '3']);
  });

  it('is the same on a rerun the same day and moves on the next', () => {
    const today = rsvpLookupWindow(ids, NOW);
    expect(today).toHaveLength(BAN_WATCH_RSVP_LOOKUP_MAX);
    expect(rsvpLookupWindow([...ids].reverse(), NOW)).toEqual(today);
    const tomorrow = rsvpLookupWindow(ids, new Date(NOW.getTime() + DAY_MS));
    expect(tomorrow.filter((id) => today.includes(id))).toEqual([]);
  });

  it('reaches every id within a few days', () => {
    const asked = new Set<string>();
    for (let day = 0; day < 3; day += 1) {
      rsvpLookupWindow(ids, new Date(NOW.getTime() + day * DAY_MS)).forEach(
        (id) => asked.add(id),
      );
    }
    expect(asked.size).toBe(60);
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
          return new Promise<{ eventId: string; memberId: string }[]>(
            (resolve) => {
              release = () => resolve([{ eventId: '501', memberId: '1001' }]);
            },
          );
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
