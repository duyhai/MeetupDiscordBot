import { afterEach, describe, expect, it, vi } from 'vitest';

import { BanWatchEntry } from '../../../../src/lib/bans/types.js';
import { BanHit, reportBanHits } from '../../../../src/lib/bans/watch/alert.js';
import {
  BAN_LIVE_CACHE_MS,
  BAN_LIVE_CEILING_MS,
  BanLiveDeps,
  checkBanLive,
  noteServerLeave,
  rememberFor,
} from '../../../../src/lib/bans/watch/live.js';

import { fakeAlertDeps } from './fakeHitStore.js';

const DISCORD = '111111111111111111';
const OTHER_DISCORD = '222222222222222222';

const BAN: BanWatchEntry = {
  banId: 7,
  meetupIds: ['1001'],
  discordIds: [DISCORD],
  names: ['Test Person'],
};

function fakeDeps(over: Partial<BanLiveDeps> = {}) {
  const reported: BanHit[][] = [];
  const deps = {
    enabled: vi.fn(async () => true),
    watchList: vi.fn(async () => [BAN]),
    report: vi.fn(async (hits: readonly BanHit[]) => {
      reported.push([...hits]);
    }),
    leftServer: vi.fn(async () => undefined),
    ...over,
  } satisfies BanLiveDeps;
  return { deps, reported };
}

afterEach(() => vi.useRealTimers());

describe('checkBanLive', () => {
  it('reports a banned Meetup id with the source, and no name', async () => {
    const { deps, reported } = fakeDeps();
    await checkBanLive(deps, 'verify', {
      meetupId: '1001',
      discordId: OTHER_DISCORD,
      name: 'Someone Else',
    });
    expect(reported).toEqual([
      [
        {
          source: 'verify',
          match: { banId: 7, reason: 'meetup-id' },
          subject: { meetupId: '1001', discordId: OTHER_DISCORD },
        },
      ],
    ]);
  });

  it('reports a banned Discord id at a server join', async () => {
    const { deps, reported } = fakeDeps();
    await checkBanLive(deps, 'server-join', { discordId: DISCORD });
    expect(reported[0]).toEqual([
      {
        source: 'server-join',
        match: { banId: 7, reason: 'discord-id' },
        subject: { discordId: DISCORD },
      },
    ]);
  });

  it('reports a near name at an account link, without the name', async () => {
    const { deps, reported } = fakeDeps();
    await checkBanLive(deps, 'link', {
      meetupId: '3001',
      discordId: OTHER_DISCORD,
      name: 'person TEST',
    });
    expect(reported[0][0].match).toEqual({ banId: 7, reason: 'name' });
    expect(JSON.stringify(reported)).not.toMatch(/person|TEST/i);
  });

  it.each(['verify', 'link', 'server-join'] as const)(
    'at a %s a one-word name on a ban says nothing, an id still does',
    async (source) => {
      const { deps, reported } = fakeDeps({
        watchList: vi.fn(async () => [{ ...BAN, names: ['Sample'] }]),
      });
      await checkBanLive(deps, source, { meetupId: '3001', name: 'Sample' });
      expect(reported).toEqual([]);
      await checkBanLive(deps, source, { meetupId: '1001', name: 'Sample' });
      expect(reported.flat().map((h) => h.match.reason)).toEqual(['meetup-id']);
    },
  );

  it('reports nothing for someone who matches no ban', async () => {
    const { deps } = fakeDeps();
    await checkBanLive(deps, 'link', {
      meetupId: '3001',
      discordId: OTHER_DISCORD,
      name: 'Other Human',
    });
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('reports nothing when there are no bans', async () => {
    const { deps } = fakeDeps({ watchList: vi.fn(async () => []) });
    await checkBanLive(deps, 'verify', {
      meetupId: '1001',
      name: 'Test Person',
    });
    expect(deps.report).not.toHaveBeenCalled();
  });

  it('with the flag off reads nothing, reports nothing and waits for nothing', async () => {
    vi.useFakeTimers();
    const { deps } = fakeDeps({ enabled: vi.fn(async () => false) });
    // Resolves with no timer advanced: nothing in the path waits.
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    expect(deps.watchList).not.toHaveBeenCalled();
    expect(deps.report).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never throws: a failing flag read, list read or report is swallowed', async () => {
    const boom = async () => {
      throw new Error('db down');
    };
    for (const over of [
      { enabled: vi.fn(boom) },
      { watchList: vi.fn(boom) },
      { report: vi.fn(boom) },
    ]) {
      const { deps } = fakeDeps(over);
      // eslint-disable-next-line no-await-in-loop
      await expect(
        checkBanLive(deps, 'verify', { meetupId: '1001' }),
      ).resolves.toBeUndefined();
    }
  });

  it('gives up at its ceiling when the list read is slow', async () => {
    vi.useFakeTimers();
    const { deps } = fakeDeps({
      watchList: vi.fn(
        () =>
          new Promise<BanWatchEntry[]>((resolve) => {
            setTimeout(() => resolve([BAN]), 3000);
          }),
      ),
    });
    let done = false;
    const run = checkBanLive(deps, 'verify', { meetupId: '1001' }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(BAN_LIVE_CEILING_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(done).toBe(true);
    expect(BAN_LIVE_CEILING_MS).toBe(2000);
  });

  it('gives up at its ceiling when the flag read hangs', async () => {
    vi.useFakeTimers();
    const { deps } = fakeDeps({
      enabled: vi.fn(() => new Promise<boolean>(() => undefined)),
    });
    const run = checkBanLive(deps, 'link', { meetupId: '1001' });
    await vi.advanceTimersByTimeAsync(BAN_LIVE_CEILING_MS);
    await expect(run).resolves.toBeUndefined();
    expect(deps.watchList).not.toHaveBeenCalled();
  });
});

describe('someone who left the server', () => {
  const USER = OTHER_DISCORD;

  it('is noted when they leave, and by nothing at all with the flag off', async () => {
    const { deps } = fakeDeps();
    await noteServerLeave(deps, USER);
    expect(deps.leftServer).toHaveBeenCalledExactlyOnceWith(USER);
    const off = fakeDeps({ enabled: vi.fn(async () => false) }).deps;
    await noteServerLeave(off, USER);
    await checkBanLive(off, 'server-join', { discordId: USER });
    expect(off.leftServer).not.toHaveBeenCalled();
  });

  it('is noted when a join added them, before the join is reported; not at a verify or a link', async () => {
    const steps: string[] = [];
    const { deps } = fakeDeps({
      report: vi.fn(async () => steps.push('report')),
      leftServer: vi.fn(async () => {
        steps.push('left');
      }),
    });
    await checkBanLive(deps, 'verify', { discordId: DISCORD });
    await checkBanLive(deps, 'link', { discordId: DISCORD });
    expect(deps.leftServer).not.toHaveBeenCalled();
    steps.length = 0;
    await checkBanLive(deps, 'server-join', { discordId: DISCORD });
    expect(deps.leftServer).toHaveBeenCalledExactlyOnceWith(DISCORD);
    expect(steps).toEqual(['left', 'report']);
    // Also for someone no ban lists by Discord id: a verify may follow.
    await checkBanLive(deps, 'server-join', { discordId: USER });
    expect(deps.leftServer).toHaveBeenLastCalledWith(USER);
  });

  it('never throws, and a join is still reported when it cannot be noted', async () => {
    const boom = vi.fn(async () => {
      throw new Error('db down');
    });
    const { deps } = fakeDeps({ leftServer: boom });
    await expect(noteServerLeave(deps, USER)).resolves.toBeUndefined();
    await checkBanLive(deps, 'server-join', { discordId: DISCORD });
    expect(deps.report).toHaveBeenCalledTimes(1);
    const down = fakeDeps({ enabled: boom }).deps;
    await expect(noteServerLeave(down, USER)).resolves.toBeUndefined();
  });

  it('alert, kick, rejoin and verify on the same day: alerted again, once', async () => {
    const alerts = fakeAlertDeps();
    const { deps } = fakeDeps({
      report: vi.fn((hits: readonly BanHit[]) =>
        reportBanHits(alerts.deps, hits),
      ),
      leftServer: vi.fn((id: string) => alerts.store.markLeft('server', [id])),
    });
    // Banned by Meetup id only, so the join itself says nothing.
    const verify = () =>
      checkBanLive(deps, 'verify', { meetupId: '1001', discordId: USER });
    await verify();
    await verify();
    expect(alerts.posted).toHaveLength(1);
    await noteServerLeave(deps, USER);
    await checkBanLive(deps, 'server-join', { discordId: USER });
    await verify();
    await verify();
    expect(alerts.posted).toHaveLength(2);
    // The same when the bot missed them leaving: the join says so.
    await checkBanLive(deps, 'server-join', { discordId: USER });
    await verify();
    expect(alerts.posted).toHaveLength(3);
  });
});

describe('checkBanLive, after a check that ran out of time', () => {
  const hung = () => new Promise<boolean>(() => undefined);

  it('later callers go straight on, without waiting or reading, for a minute', async () => {
    vi.useFakeTimers();
    const breaker = { until: 0 };
    const enabled = vi.fn(hung);
    const { deps } = fakeDeps({ enabled, breaker });
    const first = checkBanLive(deps, 'verify', { meetupId: '1001' });
    await vi.advanceTimersByTimeAsync(BAN_LIVE_CEILING_MS);
    await first;
    expect(deps.enabled).toHaveBeenCalledTimes(1);

    // No timer is advanced here: these return at once.
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    await checkBanLive(deps, 'server-join', { discordId: DISCORD });
    expect(deps.enabled).toHaveBeenCalledTimes(1);
    expect(deps.watchList).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(BAN_LIVE_CACHE_MS);
    enabled.mockResolvedValue(true);
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    expect(deps.enabled).toHaveBeenCalledTimes(2);
    expect(deps.report).toHaveBeenCalledTimes(1);
  });

  it('a slow list read trips it too', async () => {
    vi.useFakeTimers();
    const breaker = { until: 0 };
    const { deps } = fakeDeps({
      watchList: vi.fn(() => new Promise<BanWatchEntry[]>(() => undefined)),
      breaker,
    });
    const first = checkBanLive(deps, 'verify', { meetupId: '1001' });
    await vi.advanceTimersByTimeAsync(BAN_LIVE_CEILING_MS);
    await first;
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    expect(deps.watchList).toHaveBeenCalledTimes(1);
  });

  it('a slow post does not: the next person is still checked', async () => {
    vi.useFakeTimers();
    const breaker = { until: 0 };
    const report = vi
      .fn<BanLiveDeps['report']>()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValue(undefined);
    const { deps } = fakeDeps({ breaker, report });
    const first = checkBanLive(deps, 'verify', { meetupId: '1001' });
    await vi.advanceTimersByTimeAsync(BAN_LIVE_CEILING_MS);
    await first;
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    expect(deps.report).toHaveBeenCalledTimes(2);
  });

  it('a failure that is not a timeout does not trip it', async () => {
    const breaker = { until: 0 };
    const enabled = vi
      .fn<BanLiveDeps['enabled']>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(true);
    const { deps } = fakeDeps({ breaker, enabled });
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    await checkBanLive(deps, 'verify', { meetupId: '1001' });
    expect(deps.report).toHaveBeenCalledTimes(1);
  });
});

describe('rememberFor', () => {
  it('reads once within the window and again after it', async () => {
    let now = 1_000;
    const read = vi.fn(async () => 'value');
    const cached = rememberFor(BAN_LIVE_CACHE_MS, read, () => now);
    expect(await cached()).toBe('value');
    now += BAN_LIVE_CACHE_MS - 1;
    expect(await cached()).toBe('value');
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    await cached();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('shares one read between callers that arrive together', async () => {
    const read = vi.fn(async () => 'value');
    const cached = rememberFor(BAN_LIVE_CACHE_MS, read, () => 0);
    await Promise.all([cached(), cached(), cached()]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not remember a failure', async () => {
    const read = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue('value');
    const cached = rememberFor(BAN_LIVE_CACHE_MS, read, () => 0);
    await expect(cached()).rejects.toThrow('db down');
    expect(await cached()).toBe('value');
  });
});
