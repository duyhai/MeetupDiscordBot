import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FEEDBACK_LEASE_KEY,
  FEEDBACK_PURGE_FAILS_KEY,
  FEEDBACK_PURGE_KEY,
  MAX_MESSAGES_PER_TICK,
  FeedbackNews,
  FeedbackTickDeps,
  asksFor,
  runFeedbackTick,
  startFeedbackScheduler,
  welcomesFor,
} from '../../../src/lib/hostingPath/feedbackTick.js';
import {
  HostRecord,
  HostedWith,
  isNewHost,
} from '../../../src/lib/hostingPath/newHost.js';
import type { FeedbackAsk } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { LEASE_WAIT_MS } from '../../../src/lib/hostingPath/tickCache.js';
import { ClockedCache, FakeCache, OutageCache } from '../../web/fakeCache.js';
import { memoryFeedbackStore } from './feedbackFakes.js';
import { startOnFakeTime } from './outage.js';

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

describe('welcomesFor', () => {
  const welcomed = (events: HostedWith[], now = NOW, started = STARTED) =>
    welcomesFor(
      events.filter((e) => e.dateTime >= '2026-12-01'),
      recordsOf(events),
      started,
      now,
    ).map((w) => `${w.memberId} for ${w.event.eventId}`);

  it('picks everyone whose first event it was, and nobody else', () => {
    const night = event(['1', '3', '4']);
    expect(welcomed([veteran('1'), night])).toEqual([
      `3 for ${night.eventId}`,
      `4 for ${night.eventId}`,
    ]);
  });

  it('is for the first event only, also with two in the same week', () => {
    const first = event(['1', '3'], { dateTime: '2026-12-20T03:00:00.000Z' });
    const second = event(['1', '3']);
    // Newest first, as the snapshot lists them, and the other way round.
    const only = [`3 for ${first.eventId}`];
    expect(welcomed([veteran('1'), second, first])).toEqual(only);
    expect(welcomed([veteran('1'), first, second])).toEqual(only);
    const longAgo = event(['1', '3'], { dateTime: '2026-06-02T03:00:00.000Z' });
    expect(welcomed([veteran('1'), longAgo, second])).toEqual([]);
  });

  it('picks one of two first events at the same time', () => {
    const events = [event(['1', '3']), event(['1', '3'])];
    expect(welcomed([veteran('1'), ...events])).toHaveLength(1);
  });

  it('is not for someone who hosted alone, before or since', () => {
    expect(welcomed([event(['3'])])).toEqual([]);
    const night = event(['3', '4']);
    expect(welcomed([veteran('3'), night])).toEqual([`4 for ${night.eventId}`]);
    const first = event(['1', '3'], { dateTime: '2026-12-20T03:00:00.000Z' });
    expect(welcomed([veteran('1'), first, event(['3'])])).toEqual([]);
  });

  it('waits for the next Pacific day, and stops at 7 days', () => {
    const events = [veteran('1'), event(['1', '3'])];
    expect(welcomed(events, at('2026-12-23T07:59:00Z'))).toEqual([]);
    expect(welcomed(events, at('2026-12-23T18:00:00Z'))).toHaveLength(1);
    const week = at(LAST_NIGHT).getTime() + 7 * DAY;
    expect(welcomed(events, new Date(week - 1))).toHaveLength(1);
    expect(welcomed(events, new Date(week))).toEqual([]);
  });

  it('is not for an event before welcomes started', () => {
    const events = [veteran('1'), event(['1', '3'])];
    expect(welcomed(events, NOW, at('2026-12-23T03:00:01Z'))).toEqual([]);
    expect(welcomed(events, NOW, at(LAST_NIGHT))).toHaveLength(1);
  });

  it('does not count cancelled events, Open Houses, or someone with no record', () => {
    expect(
      welcomed([
        veteran('1'),
        event(['1', '3'], { title: 'CANCELLED: Dinner' }),
        event(['1', '3'], { title: '[Open House] Games' }),
      ]),
    ).toEqual([]);
    expect(welcomesFor([event(['1', '3'])], new Map(), STARTED, NOW)).toEqual(
      [],
    );
  });
});

describe('runFeedbackTick', () => {
  function setup(
    events: HostedWith[],
    over: Partial<FeedbackTickDeps> & {
      seed?: Partial<FeedbackAsk>[];
      /** When welcomes started here; undefined: they never ran. */
      welcomesStarted?: Date;
    } = {},
  ) {
    const { seed, welcomesStarted, ...deps } = over;
    const memory = memoryFeedbackStore(STARTED, seed, welcomesStarted);
    const welcomed: { memberId: string; title: string; now: Date }[] = [];
    let now = NOW;
    const cache = new ClockedCache(() => now.getTime());
    const purge = vi.fn(async (_now: Date) => 0);
    const alert = vi.fn(async (_entry: { title: string }) => true);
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
        barred: async () => false,
        discordIdFor: async (memberId) => `d${memberId}`,
        welcome: async (discordId, { title }, sentAt) => {
          welcomed.push({ memberId: discordId.slice(1), title, now: sentAt });
        },
        alert,
        ...deps,
      });
    return {
      ...memory,
      cache,
      told,
      welcomed,
      purge,
      alert,
      tick,
      at: (date: Date) => {
        now = date;
      },
    };
  }
  const NIGHT = () => event(['1', '3']);

  it('asks, tells once, and does neither again on the next tick', async () => {
    const t = setup([veteran('1'), NIGHT()]);
    expect(await t.tick()).toEqual({
      asked: 1,
      reminded: 0,
      welcomed: 0,
      skipped: false,
    });
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0].toldAt).toEqual(NOW);
    expect(t.told.map((m) => m.news)).toEqual(['feedback-asked']);
    expect(await t.tick()).toEqual({
      asked: 0,
      reminded: 0,
      welcomed: 0,
      skipped: false,
    });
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
    expect(await t.tick()).toEqual({
      asked: 2,
      reminded: 18,
      welcomed: 0,
      skipped: false,
    });
    expect(await t.tick()).toEqual({
      asked: 0,
      reminded: 7,
      welcomed: 0,
      skipped: false,
    });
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
    expect(await t.tick()).toEqual({
      asked: 0,
      reminded: 0,
      welcomed: 0,
      skipped: false,
    });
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
    expect(await t.tick()).toEqual({
      asked: 1,
      reminded: 0,
      welcomed: 0,
      skipped: false,
    });
    expect(t.rows).toHaveLength(1);
    expect(t.told).toHaveLength(1);
  });

  it('skips while another process holds the lease', async () => {
    const t = setup([veteran('1'), NIGHT()]);
    await t.cache.set(FEEDBACK_LEASE_KEY, 'someone-else');
    expect(await t.tick()).toEqual({
      asked: 0,
      reminded: 0,
      welcomed: 0,
      skipped: true,
    });
    expect(t.rows).toEqual([]);
    expect(t.purge).not.toHaveBeenCalled();
  });

  describe('welcoming a new co-host', () => {
    const on = { welcomesStarted: STARTED };
    const ids = (t: { welcomed: { memberId: string }[] }) =>
      t.welcomed.map((w) => w.memberId);

    it('welcomes once, the day after their first co-hosted event', async () => {
      const t = setup([veteran('1'), NIGHT()], on);
      // The same evening: not due yet.
      t.at(at('2026-12-23T03:59:00Z'));
      await t.tick();
      expect(t.welcomed).toEqual([]);
      const morning = at('2026-12-23T18:00:00Z');
      t.at(morning);
      expect((await t.tick()).welcomed).toBe(1);
      expect(t.welcomed).toEqual([
        { memberId: '3', title: 'Sample noodle night', now: morning },
      ]);
      expect((await t.tick()).welcomed).toBe(0);
      t.at(new Date(NOW.getTime() + DAY));
      await t.tick();
      expect(t.welcomed).toHaveLength(1);
    });

    it('sends no burst on deploy: people who co-hosted before get nothing, ever', async () => {
      const before = Array.from({ length: 6 }, (_, i) =>
        event(['1', String(30 + i)], {
          dateTime: new Date(NOW.getTime() - (i + 0.7) * DAY).toISOString(),
        }),
      );
      const events = [veteran('1'), ...before];
      // The feedback started long ago; welcomes start with this tick.
      const t = setup(events);
      const first = await t.tick();
      expect(first.asked).toBeGreaterThan(0);
      expect(first.welcomed).toBe(0);
      expect(t.welcomeStart()).toEqual(NOW);
      // An event tonight, after the start, is welcomed tomorrow.
      events.push(event(['1', '50'], { dateTime: '2026-12-24T03:00:00.000Z' }));
      t.at(new Date(NOW.getTime() + DAY));
      expect((await t.tick()).welcomed).toBe(1);
      expect(ids(t)).toEqual(['50']);
      expect(t.welcomeStart()).toEqual(NOW);
    });

    it('starts with nothing to send, too', async () => {
      const t = setup([]);
      await t.tick();
      expect(t.welcomeStart()).toEqual(NOW);
    });

    it('starts only once the flag is on', async () => {
      const t = setup([veteran('1'), NIGHT()], { active: async () => false });
      await t.tick();
      expect(t.welcomeStart()).toBeUndefined();
      expect(t.welcomed).toEqual([]);
    });

    it('leaves out a host the flag does not include, and does not use up their welcome', async () => {
      let included = false;
      const t = setup([veteran('1'), NIGHT()], {
        ...on,
        included: async (id) => id !== '3' || included,
      });
      expect((await t.tick()).welcomed).toBe(0);
      included = true;
      expect((await t.tick()).welcomed).toBe(1);
    });

    it.each([
      ['09:59 Pacific', '2026-12-23T17:59:00Z'],
      ['20:00 Pacific', '2026-12-24T04:00:00Z'],
    ])('sends nothing at %s', async (_what, time) => {
      const t = setup([veteran('1'), NIGHT()], on);
      t.at(at(time));
      await t.tick();
      expect(t.welcomed).toEqual([]);
    });

    it('never sends twice: not after a failed send, nor a claim another process took', async () => {
      const welcome = vi.fn(async (): Promise<void> => {
        throw new Error('inbox closed');
      });
      const t = setup([veteran('1'), event(['1', '3', '4'])], {
        ...on,
        welcome,
      });
      expect(await t.store.claimWelcome('4', NOW)).toBe(true);
      expect((await t.tick()).welcomed).toBe(1);
      await t.tick();
      expect(welcome).toHaveBeenCalledTimes(1);
      expect(t.told.length).toBeGreaterThan(0);
    });

    it('waits for a Discord link, and welcomes them only if they link in time', async () => {
      let linked = false;
      const t = setup([veteran('1'), NIGHT()], {
        ...on,
        discordIdFor: async (id) => {
          return linked ? `d${id}` : undefined;
        },
      });
      expect((await t.tick()).welcomed).toBe(0);
      linked = true;
      t.at(new Date(NOW.getTime() + 2 * DAY));
      expect((await t.tick()).welcomed).toBe(1);
      expect(ids(t)).toEqual(['3']);

      const late = setup([veteran('1'), NIGHT()], on);
      late.at(new Date(at(LAST_NIGHT).getTime() + 7 * DAY));
      expect((await late.tick()).welcomed).toBe(0);
    });

    it('does not welcome someone banned or suspended now, and uses nothing up', async () => {
      const barred = vi.fn(async (id: string) => id === '3');
      const t = setup([veteran('1'), event(['1', '3', '4'])], {
        ...on,
        barred,
      });
      expect((await t.tick()).welcomed).toBe(1);
      expect(ids(t)).toEqual(['4']);
      // Lifted within the 7 days.
      barred.mockResolvedValue(false);
      await t.tick();
      expect(ids(t)).toEqual(['4', '3']);
    });

    it('does not welcome when bans cannot be read, and still welcomes the rest', async () => {
      const t = setup([veteran('1'), event(['1', '3', '4'])], {
        ...on,
        barred: async (id) => {
          if (id === '3') {
            throw new Error('database down');
          }
          return false;
        },
      });
      expect((await t.tick()).welcomed).toBe(1);
      expect(ids(t)).toEqual(['4']);
      expect(await t.store.claimWelcome('3', NOW)).toBe(true);
    });

    it('sends nothing at Leadership, where the flag includes no member', async () => {
      const t = setup([veteran('1'), NIGHT()], {
        ...on,
        included: async () => false,
      });
      expect(await t.tick()).toMatchObject({ asked: 0, welcomed: 0 });
      expect(t.told).toEqual([]);
      expect(t.welcomed).toEqual([]);
    });

    it('claims before it sends', async () => {
      const claimed: boolean[] = [];
      const t = setup([veteran('1'), NIGHT()], {
        ...on,
        welcome: async () => {
          claimed.push(await t.store.claimWelcome('3', NOW));
        },
      });
      await t.tick();
      expect(claimed).toEqual([false]);
    });

    it('shares the cap with the asks and reminders, which go first', async () => {
      // 25 new hosts, each with the same experienced host at another event.
      const nights = Array.from({ length: 25 }, (_, i) =>
        event(['1', String(100 + i)]),
      );
      const t = setup([veteran('1'), ...nights], on);
      expect(await t.tick()).toMatchObject({ asked: 20, welcomed: 0 });
      expect(await t.tick()).toMatchObject({ asked: 5, welcomed: 15 });
      expect(await t.tick()).toMatchObject({ asked: 0, welcomed: 10 });
      expect(new Set(ids(t)).size).toBe(25);
    });

    it('sends the asks when welcomes cannot be read, and no welcome from an old snapshot', async () => {
      const t = setup([veteran('1'), NIGHT()], on);
      t.store.welcomeStartedAt = async () => {
        throw new Error('database down');
      };
      expect(await t.tick()).toMatchObject({ asked: 1, welcomed: 0 });
      const old = setup([veteran('1'), NIGHT()], {
        ...on,
        records: async () => {
          throw new Error('the event snapshot is too old or incomplete');
        },
      });
      expect((await old.tick()).welcomed).toBe(0);
    });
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

    it.each<[string, () => Promise<boolean>]>([
      [
        'is refused',
        async () => {
          throw new Error('redis down');
        },
      ],
      [
        'comes too late',
        async () => {
          await vi.advanceTimersByTimeAsync(LEASE_WAIT_MS + 1);
          return true;
        },
      ],
    ])(
      'a daily mark that %s is not a failed delete, however often',
      async (_how, answer) => {
        vi.useFakeTimers();
        try {
          const t = setup([]);
          await t.tick();
          expect(t.purge).toHaveBeenCalledTimes(1);
          const take = t.cache.exclusive_set.bind(t.cache) as (
            key: string,
            value: string,
            ttlSec?: number,
          ) => Promise<boolean>;
          vi.spyOn(t.cache, 'exclusive_set').mockImplementation(
            async (key, value, ttlSec) => {
              if (key === FEEDBACK_PURGE_KEY) {
                return answer();
              }
              return take(key, value, ttlSec);
            },
          );
          for (const _tick of [1, 2, 3, 4]) {
            // eslint-disable-next-line no-await-in-loop -- one tick after another
            expect((await t.tick()).skipped).toBe(false);
          }
          expect(t.alert).not.toHaveBeenCalled();
          expect(t.cache.values.has(FEEDBACK_PURGE_FAILS_KEY)).toBe(false);
          expect(t.purge).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it('alerts once after 3 failed days in a row, with no ids and no ping', async () => {
      const purge = vi.fn(async (): Promise<number> => {
        throw new Error('row 4242 PRIVATE words');
      });
      const t = setup([], { purge });
      const day = async (n: number) => {
        t.at(new Date(NOW.getTime() + n * DAY));
        await t.tick();
        await t.tick();
      };
      await day(0);
      await day(1);
      expect(t.alert).not.toHaveBeenCalled();
      await day(2);
      expect(t.alert).toHaveBeenCalledTimes(1);
      const text = JSON.stringify(t.alert.mock.calls[0]);
      expect(text).toContain('12 months');
      expect(text).not.toMatch(/4242|PRIVATE|@|—/);
      await day(3);
      expect(t.alert).toHaveBeenCalledTimes(1);
      // A day that works starts the count again.
      purge.mockResolvedValueOnce(0);
      await day(4);
      await day(5);
      await day(6);
      expect(t.alert).toHaveBeenCalledTimes(1);
      await day(7);
      expect(t.alert).toHaveBeenCalledTimes(2);
    });

    /** The failed days, counted from 1, on which an alert was tried. */
    const triedOn = async (
      days: number,
      alert: (day: number) => Promise<unknown>,
    ) => {
      const tried: number[] = [];
      let day = 0;
      const t = setup([], {
        purge: async () => {
          throw new Error('down');
        },
        alert: async () => {
          tried.push(day);
          return alert(day);
        },
      });
      for (day = 1; day <= days; day += 1) {
        t.at(new Date(NOW.getTime() + day * DAY));
        // eslint-disable-next-line no-await-in-loop -- one day at a time
        expect((await t.tick()).skipped).toBe(false);
        // eslint-disable-next-line no-await-in-loop -- a second tick that day
        await t.tick();
      }
      return tried;
    };

    it('repeats a posted alert every 7th failed day, no sooner', async () => {
      expect(await triedOn(18, async () => true)).toEqual([3, 10, 17]);
    });

    it.each(['NaN', 'NaN:0', '1:NaN', '', 'x:y'])(
      'still alerts when the stored count is unreadable (%j), as after going back to old code',
      async (stored) => {
        const purge = async (): Promise<number> => {
          throw new Error('down');
        };
        const t = setup([], { purge });
        await t.cache.set(FEEDBACK_PURGE_FAILS_KEY, stored, 3 * 24 * 60 * 60);
        for (let day = 0; day < 3; day += 1) {
          t.at(new Date(NOW.getTime() + day * DAY));
          // eslint-disable-next-line no-await-in-loop -- one day at a time
          await t.tick();
        }
        expect(t.alert).toHaveBeenCalledTimes(1);
      },
    );

    it.each<[string, () => Promise<unknown>]>([
      ['is refused', async () => false],
      ['answers nothing', async () => undefined],
      [
        'throws',
        async () => {
          throw new Error('discord down');
        },
      ],
    ])(
      'tries an alert again the next failed day when it %s, until one is posted',
      async (_what, fail) => {
        expect(await triedOn(13, async (day) => day >= 5 || fail())).toEqual([
          3, 4, 5, 12,
        ]);
      },
    );

    it('logs no id and no message text when anything fails', async () => {
      const lines: unknown[][] = [];
      const spies = (['info', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(Logger.prototype, level).mockImplementation((...args) => {
          lines.push(args);
          return undefined;
        }),
      );
      const secret = () => new Error('SECRET to 4242: Hi! Sample noodle night');
      const fail = async () => {
        throw secret();
      };
      try {
        const events = [veteran('1'), event(['1', '4242'])];
        const base = { welcomesStarted: STARTED };
        await setup(events, { ...base, welcome: fail, purge: fail }).tick();
        await setup(events, { ...base, barred: fail, tell: fail }).tick();
        await setup(events, { ...base, discordIdFor: fail }).tick();
        await setup(events, { ...base, records: fail }).tick();
        const noStart = setup(events);
        noStart.store.welcomeStartedAt = fail;
        await noStart.tick();
        const noAlert = setup([], { purge: fail, alert: fail });
        for (const n of [0, 1, 2]) {
          noAlert.at(new Date(NOW.getTime() + n * DAY));
          // eslint-disable-next-line no-await-in-loop -- one day at a time
          await noAlert.tick();
        }
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
      const said = lines.map((line) => line.map(String).join(' '));
      [
        'Welcome not sent',
        'Welcomes not sent',
        'Old feedback not deleted',
        'Feedback asks not written',
        'alert not posted',
      ].forEach((line) =>
        expect(
          said.some((s) => s.includes(line)),
          line,
        ).toBe(true),
      );
      expect(said.join('\n')).not.toMatch(/SECRET|4242|Hi!|noodle/);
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

describe('feedback while Redis does not answer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const cache = new OutageCache();
    const events = [veteran('1'), event(['1', '2'])];
    const memory = memoryFeedbackStore(STARTED, undefined, undefined);
    const told: FeedbackNews[] = [];
    const purge = vi.fn(async () => 0);
    const deps: FeedbackTickDeps = {
      now: () => NOW,
      cache: async () => cache,
      store: async () => memory.store,
      recentEvents: async () => events,
      records: async () => recordsOf(events),
      included: async () => true,
      active: async () => true,
      tell: async (news: FeedbackNews) => {
        told.push(news);
      },
      purge,
      barred: async () => false,
      discordIdFor: async () => undefined,
      welcome: async () => undefined,
      alert: async () => true,
    };
    const start = () =>
      startOnFakeTime((client, options) =>
        startFeedbackScheduler(client, () => deps, options),
      );
    return { cache, told, purge, deps, start };
  }

  it('counts failed ticks, so the hourly alert goes out, and sends nothing twice after', async () => {
    const t = setup();
    t.cache.goDown();
    const run = await t.start();
    await run.ticks(4);
    expect(run.alerts).toEqual([]);
    await run.ticks(1);
    expect(run.alerts).toEqual([
      'Hosts are not being asked about new co-hosts',
    ]);
    // The late answers start nothing and leave no lease.
    t.cache.comeBack();
    await run.wait(1);
    expect(t.told).toEqual([]);
    expect(t.purge).not.toHaveBeenCalled();
    expect(t.cache.values.size).toBe(0);
    await run.ticks(2);
    expect(t.told).toEqual(['feedback-asked']);
    expect(t.cache.values.has(FEEDBACK_LEASE_KEY)).toBe(false);
  });

  it('a tick that loses Redis halfway ends too, and old feedback is deleted once it is back', async () => {
    const t = setup();
    t.deps.active = async () => {
      t.cache.goDown();
      return false;
    };
    const run = await t.start();
    // The once-a-day key and the lease each run out of time.
    await run.wait(2 * LEASE_WAIT_MS);
    t.deps.active = async () => false;
    expect(t.purge).not.toHaveBeenCalled();
    t.cache.comeBack();
    await run.wait(1);
    t.cache.values.delete(FEEDBACK_LEASE_KEY); // what its own time does
    await run.ticks(1);
    expect(t.purge).toHaveBeenCalledTimes(1);
  });
});
