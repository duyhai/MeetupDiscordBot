import { Logger } from 'tslog';
import { describe, expect, it, vi } from 'vitest';

import {
  FEEDBACK_LEASE_KEY,
  FEEDBACK_PURGE_KEY,
  MAX_MESSAGES_PER_TICK,
  FeedbackTickDeps,
  asksFor,
  runFeedbackTick,
  startFeedbackScheduler,
} from '../../../src/lib/hostingPath/feedbackTick.js';
import {
  HostRecord,
  HostedWith,
  isNewHost,
} from '../../../src/lib/hostingPath/newHost.js';
import type { FeedbackAsk } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { ClockedCache, FakeCache } from '../../web/fakeCache.js';
import { memoryFeedbackStore } from './feedbackFakes.js';

const DAY = 24 * 60 * 60 * 1000;
// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
const STARTED = new Date('2026-12-01T00:00:00Z');
const at = (iso: string) => new Date(iso);
/** 7 PM Pacific the evening before NOW. */
const LAST_NIGHT = '2026-12-23T03:00:00.000Z';

let nextId = 0;
const event = (hostIds: string[], over: Partial<HostedWith> = {}) => {
  nextId += 1;
  return {
    eventId: `e${nextId}`,
    title: 'Sample noodle night',
    dateTime: LAST_NIGHT,
    hostIds,
    ...over,
  };
};

/** Records as hostRecords would make them from these events. */
const recordsOf = (events: HostedWith[]) => {
  const ids = [...new Set(events.flatMap((e) => e.hostIds))];
  return new Map<string, HostRecord>(
    ids.map((id) => {
      const hosted = events.filter((e) => e.hostIds.includes(id));
      return [id, { newHost: isNewHost(id, hosted), hosted }];
    }),
  );
};
/** A solo event long ago: whoever hosted it is not new. */
const veteran = (id: string) =>
  event([id], { dateTime: '2026-06-01T03:00:00.000Z' });
const pairs = (asks: { aboutId: string; askedId: string }[]) =>
  asks.map((a) => `${a.askedId} about ${a.aboutId}`).sort();

describe('asksFor', () => {
  const ask = (events: HostedWith[], now = NOW, started = STARTED) =>
    asksFor(
      events.filter((e) => e.dateTime >= '2026-12-01'),
      recordsOf(events),
      started,
      now,
    );

  it('asks every other host about a New host', () => {
    const night = event(['1', '2', '3']);
    const asks = ask([veteran('1'), veteran('2'), night]);
    expect(pairs(asks)).toEqual(['1 about 3', '2 about 3']);
    expect(asks[0]).toMatchObject({
      eventId: night.eventId,
      eventTitle: 'Sample noodle night',
      eventAt: at(LAST_NIGHT),
      closesAt: new Date(at(LAST_NIGHT).getTime() + 14 * DAY),
    });
  });

  it('asks again after their second co-hosted event', () => {
    const first = event(['1', '3'], { dateTime: '2026-12-20T03:00:00.000Z' });
    const second = event(['1', '3']);
    expect(ask([veteran('1'), first, second]).map((a) => a.eventId)).toEqual([
      first.eventId,
      second.eventId,
    ]);
  });

  it('stops once they hosted alone, or hosted 3', () => {
    expect(ask([veteran('1'), event(['3']), event(['1', '3'])])).toEqual([]);
    const three = [0, 1, 2].map(() => event(['1', '3']));
    expect(ask([veteran('1'), ...three])).toEqual([]);
  });

  it('asks two New hosts about each other', () => {
    expect(pairs(ask([event(['3', '4'])]))).toEqual(['3 about 4', '4 about 3']);
  });

  it('asks nobody about an event with one host', () => {
    expect(ask([event(['3'])])).toEqual([]);
  });

  it('waits for the next Pacific day', () => {
    const night = event(['1', '3']);
    // 11:59 PM Pacific the same evening, then 10 AM the next morning.
    expect(ask([veteran('1'), night], at('2026-12-23T07:59:00Z'))).toEqual([]);
    expect(ask([veteran('1'), night], at('2026-12-23T18:00:00Z'))).toHaveLength(
      1,
    );
  });

  it('leaves out events before the start, or over 7 days old', () => {
    const night = event(['1', '3']);
    expect(ask([veteran('1'), night], NOW, at('2026-12-23T04:00:00Z'))).toEqual(
      [],
    );
    expect(
      ask([veteran('1'), night], new Date(NOW.getTime() + 7 * DAY)),
    ).toEqual([]);
    expect(
      ask([veteran('1'), night], new Date(NOW.getTime() + 6 * DAY)),
    ).toHaveLength(1);
  });

  it('leaves out cancelled events and Open Houses', () => {
    expect(
      ask([
        veteran('1'),
        event(['1', '3'], { title: 'CANCELLED: Dinner' }),
        event(['1', '3'], { title: '[Open House] Games' }),
      ]),
    ).toEqual([]);
  });

  it('asks nobody about someone it has no record for', () => {
    const night = event(['1', '3']);
    expect(asksFor([night], new Map(), STARTED, NOW)).toEqual([]);
  });
});

describe('runFeedbackTick', () => {
  function setup(
    events: HostedWith[],
    over: Partial<FeedbackTickDeps> & { seed?: Partial<FeedbackAsk>[] } = {},
  ) {
    const { seed, ...deps } = over;
    const memory = memoryFeedbackStore(STARTED, seed);
    let now = NOW;
    const cache = new ClockedCache(() => now.getTime());
    const purge = vi.fn(async (_now: Date) => 0);
    const told: { news: string; asks: FeedbackAsk[] }[] = [];
    const tick = () =>
      runFeedbackTick({
        now: () => now,
        cache: async () => cache,
        store: async () => memory.store,
        recentEvents: async (since) =>
          events.filter((e) => new Date(e.dateTime) >= since),
        records: async () => recordsOf(events),
        included: async () => true,
        active: async () => true,
        tell: async (news, asks) => {
          told.push({ news, asks });
        },
        purge,
        ...deps,
      });
    return {
      ...memory,
      cache,
      told,
      purge,
      tick,
      at: (date: Date) => {
        now = date;
      },
    };
  }
  const NIGHT = () => event(['1', '3']);

  it('asks, tells once, and does neither again on the next tick', async () => {
    const t = setup([veteran('1'), NIGHT()]);
    expect(await t.tick()).toEqual({ asked: 1, reminded: 0, skipped: false });
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].toldAt).toEqual(NOW);
    expect(t.told.map((m) => m.news)).toEqual(['feedback-asked']);
    expect(await t.tick()).toEqual({ asked: 0, reminded: 0, skipped: false });
    expect(t.rows).toHaveLength(1);
    expect(t.told).toHaveLength(1);
    expect(t.cache.values.has(FEEDBACK_LEASE_KEY)).toBe(false);
  });

  it('leaves out a host the flag does not include, and asks once it does', async () => {
    let on = false;
    const t = setup([veteran('1'), NIGHT()], { included: async () => on });
    expect((await t.tick()).asked).toBe(0);
    expect(t.rows).toEqual([]);
    on = true;
    expect((await t.tick()).asked).toBe(1);
  });

  it('sends one message for two New hosts at one event', async () => {
    const t = setup([veteran('1'), event(['1', '3', '4'])]);
    await t.tick();
    // 1 is asked about 3 and 4; 3 and 4 are asked about each other.
    expect(t.rows).toHaveLength(4);
    const toOne = t.told.filter((m) => m.asks[0].askedId === '1');
    expect(toOne).toHaveLength(1);
    expect(pairs(toOne[0].asks)).toEqual(['1 about 3', '1 about 4']);
    expect(t.told).toHaveLength(3);
  });

  it('sends a capped number of messages a tick, and the rest on the next ones', async () => {
    // One new host and 29 others: 29 people to ask, plus the new host is
    // asked about nobody.
    const hosts = Array.from({ length: 30 }, (_, i) => String(i + 1));
    const t = setup([...hosts.slice(1).map(veteran), event(hosts)]);
    expect(MAX_MESSAGES_PER_TICK).toBe(20);
    expect((await t.tick()).asked).toBe(20);
    expect(t.told).toHaveLength(20);
    // The rest are stored, not told, and not claimed.
    expect(t.rows).toHaveLength(29);
    expect(t.rows.filter((r) => r.toldAt === null)).toHaveLength(9);
    expect((await t.tick()).asked).toBe(9);
    expect(new Set(t.told.map((m) => m.asks[0].askedId)).size).toBe(29);
    expect((await t.tick()).asked).toBe(0);
  });

  it('counts reminders against the same cap, after the asks', async () => {
    const seed = Array.from({ length: 25 }, (_, i) => ({
      askedId: String(100 + i),
      toldAt: new Date(NOW.getTime() - 4 * DAY),
    }));
    const t = setup([], {
      seed: [...seed, { askedId: '500' }, { askedId: '501' }],
    });
    expect(await t.tick()).toEqual({ asked: 2, reminded: 18, skipped: false });
    expect(await t.tick()).toEqual({ asked: 0, reminded: 7, skipped: false });
  });

  it('sends nothing for a claim that another process took', async () => {
    const t = setup([veteran('1'), NIGHT()]);
    const { claim } = t.store;
    t.store.claim = vi.fn<typeof claim>(async (ids, what, now) => {
      await claim(ids, what, now);
      return [];
    });
    await t.tick();
    expect(t.told).toEqual([]);
  });

  it('does not send again after a failed send, and still sends the rest', async () => {
    const sent: string[] = [];
    const t = setup([veteran('1'), veteran('2'), event(['1', '2', '3'])], {
      tell: async (_news, asks) => {
        if (asks[0].askedId === '1') {
          throw new Error('discord down');
        }
        sent.push(asks[0].askedId);
      },
    });
    await t.tick();
    await t.tick();
    expect(sent).toEqual(['2']);
    expect(t.rows.every((a) => a.toldAt !== null)).toBe(true);
  });

  it('reminds once, 3 days after telling, never after an answer', async () => {
    const t = setup([veteran('1'), veteran('2'), event(['1', '2', '3'])]);
    await t.tick();
    t.rows[1].answer = 'yes';
    t.at(new Date(NOW.getTime() + 3 * DAY - 60_000));
    expect((await t.tick()).reminded).toBe(0);
    t.at(new Date(NOW.getTime() + 3 * DAY));
    expect((await t.tick()).reminded).toBe(1);
    expect((await t.tick()).reminded).toBe(0);
    const reminders = t.told.filter((m) => m.news === 'feedback-reminder');
    expect(reminders).toHaveLength(1);
    expect(reminders[0].asks[0].askedId).toBe('1');
  });

  it.each([
    ['09:59 Pacific', '2026-12-23T17:59:00Z'],
    ['20:00 Pacific', '2026-12-24T04:00:00Z'],
  ])('does nothing at %s', async (_what, time) => {
    const t = setup([veteran('1'), NIGHT()]);
    t.at(at(time));
    expect(await t.tick()).toEqual({ asked: 0, reminded: 0, skipped: false });
    expect(t.rows).toEqual([]);
  });

  it('does nothing with the flag Off, even for an ask already stored', async () => {
    const t = setup([veteran('1'), NIGHT()], {
      active: async () => false,
      seed: [{}],
    });
    await t.tick();
    expect(t.rows).toHaveLength(1);
    expect(t.told).toEqual([]);
  });

  it('writes nothing when the snapshot cannot be read, and still tells what is stored', async () => {
    const t = setup([veteran('1'), NIGHT()], {
      records: async () => {
        throw new Error('the event snapshot is not ready');
      },
      seed: [{}],
    });
    expect(await t.tick()).toEqual({ asked: 1, reminded: 0, skipped: false });
    expect(t.rows).toHaveLength(1);
    expect(t.told).toHaveLength(1);
  });

  it('skips while another process holds the lease', async () => {
    const t = setup([veteran('1'), NIGHT()]);
    await t.cache.set(FEEDBACK_LEASE_KEY, 'someone-else');
    expect(await t.tick()).toEqual({ asked: 0, reminded: 0, skipped: true });
    expect(t.rows).toEqual([]);
    expect(t.purge).not.toHaveBeenCalled();
  });

  describe('deleting old feedback', () => {
    const HOUR = 60 * 60 * 1000;

    it('runs once a day, not on every tick', async () => {
      const t = setup([]);
      await t.tick();
      t.at(new Date(NOW.getTime() + 10 * 60_000));
      await t.tick();
      t.at(new Date(NOW.getTime() + 24 * HOUR - 1000));
      await t.tick();
      expect(t.purge.mock.calls).toEqual([[NOW]]);
      const nextDay = new Date(NOW.getTime() + 24 * HOUR);
      t.at(nextDay);
      await t.tick();
      expect(t.purge.mock.calls).toEqual([[NOW], [nextDay]]);
    });

    it('runs outside the sending hours', async () => {
      const t = setup([veteran('1'), NIGHT()]);
      const night = at('2026-12-23T11:00:00Z');
      t.at(night);
      await t.tick();
      expect(t.purge.mock.calls).toEqual([[night]]);
      expect(t.told).toEqual([]);
    });

    it('runs with the flag Off, and when the flag cannot be read', async () => {
      const off = setup([], { active: async () => false });
      await off.tick();
      expect(off.purge).toHaveBeenCalledTimes(1);
      const broken = setup([], {
        active: async () => {
          throw new Error('no flag');
        },
      });
      await expect(broken.tick()).rejects.toThrow('no flag');
      expect(broken.purge).toHaveBeenCalledTimes(1);
      expect(broken.cache.values.has(FEEDBACK_LEASE_KEY)).toBe(false);
    });

    it('does not stop the asks when it fails, and tries again the next day', async () => {
      const purge = vi.fn(async (): Promise<number> => {
        throw new Error('database down');
      });
      const t = setup([veteran('1'), NIGHT()], { purge });
      expect((await t.tick()).asked).toBe(1);
      expect(t.told).toHaveLength(1);
      expect(t.cache.values.has(FEEDBACK_LEASE_KEY)).toBe(false);
      await t.tick();
      expect(purge).toHaveBeenCalledTimes(1);
      t.at(new Date(NOW.getTime() + DAY));
      await t.tick();
      expect(purge).toHaveBeenCalledTimes(2);
    });

    it('does not stop the asks when its daily mark cannot be read', async () => {
      const t = setup([veteran('1'), NIGHT()]);
      vi.spyOn(t.cache, 'exclusive_set').mockImplementation(async (key) => {
        if (key === FEEDBACK_PURGE_KEY) {
          throw new Error('redis down');
        }
        return true;
      });
      expect((await t.tick()).asked).toBe(1);
      expect(t.purge).not.toHaveBeenCalled();
    });

    it('logs how many it deleted, and nothing else about them', async () => {
      const info = vi
        .spyOn(Logger.prototype, 'info')
        .mockReturnValue(undefined);
      try {
        const t = setup([], { purge: async () => 3 });
        await t.tick();
        expect(info.mock.calls).toEqual([['Old feedback deleted: 3 rows']]);
      } finally {
        info.mockRestore();
      }
    });
  });
});

describe('startFeedbackScheduler', () => {
  it('ticks now and every 10 minutes, skipping a tick while one runs', async () => {
    const cache = new FakeCache();
    let release: (() => void) | undefined;
    const deps = {
      now: () => NOW,
      cache: () =>
        new Promise<FakeCache>((resolve) => {
          release = () => resolve(cache);
        }),
      active: async () => false,
    } as unknown as FeedbackTickDeps;
    const makeDeps = vi.fn(() => deps);
    let interval: (() => void) | undefined;
    startFeedbackScheduler({} as never, makeDeps, {
      env: { DATABASE_URL: 'postgres://x' },
      setIntervalFn: (fn: () => void, ms: number) => {
        expect(ms).toBe(10 * 60_000);
        interval = fn;
        return 0 as never;
      },
    });
    expect(makeDeps).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 5));
    interval?.();
    expect(makeDeps).toHaveBeenCalledTimes(1);
    release?.();
    await new Promise((r) => setTimeout(r, 5));
    interval?.();
    expect(makeDeps).toHaveBeenCalledTimes(2);
  });

  it('survives deps that cannot be built, and tries again on the next tick', async () => {
    const error = vi.fn();
    const makeDeps = vi.fn((): FeedbackTickDeps => {
      throw new Error('no deps');
    });
    let interval: (() => void) | undefined;
    expect(() =>
      startFeedbackScheduler({} as never, makeDeps, {
        env: { DATABASE_URL: 'postgres://x' },
        setIntervalFn: ((fn: () => void) => {
          interval = fn;
          return 0;
        }) as never,
        log: { warn: vi.fn(), error, info: vi.fn() },
      }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 5));
    expect(error).toHaveBeenCalledTimes(1);
    interval?.();
    expect(makeDeps).toHaveBeenCalledTimes(2);
  });

  it('never starts without DATABASE_URL', () => {
    const makeDeps = vi.fn();
    const setIntervalFn = vi.fn();
    startFeedbackScheduler({} as never, makeDeps, {
      env: {},
      setIntervalFn: setIntervalFn as never,
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    });
    expect(makeDeps).not.toHaveBeenCalled();
    expect(setIntervalFn).not.toHaveBeenCalled();
  });
});
