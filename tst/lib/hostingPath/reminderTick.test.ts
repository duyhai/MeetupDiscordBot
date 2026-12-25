import { afterEach, describe, expect, it, vi } from 'vitest';

import { FlagStage, isInAudience } from '../../../src/lib/features/flags.js';
import { startPathScheduler } from '../../../src/lib/hostingPath/pathTick.js';
import {
  MAX_REMINDERS_PER_TICK,
  REMINDER_LEASE_KEY,
  REMINDER_SCHEDULE,
  ReminderTickDeps,
  runReminderTick,
} from '../../../src/lib/hostingPath/reminderTick.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type { CohostRequest } from '../../../src/lib/repositories/postgresCohostRepository.js';
import { cohostRequest, event } from '../../web/host/cohostFakes.js';
import { FakeCache, OutageCache } from '../../web/fakeCache.js';
import { startOnFakeTime } from './outage.js';

const HOUR = 60 * 60 * 1000;
// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
const fromNow = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const starting = (hours: number, over: Partial<HostEvent> = {}) =>
  event({ dateTime: fromNow(hours).toISOString(), ...over });
const asked = (hoursAgo: number, over: Partial<CohostRequest> = {}) =>
  cohostRequest({ createdAt: fromNow(-hoursAgo), ...over });

function setup(
  requests: CohostRequest[],
  events: HostEvent[],
  over: Partial<ReminderTickDeps> = {},
) {
  const reminded = new Set<string>();
  const told: { event: string; request: string; to: string[] }[] = [];
  const cache = new FakeCache();
  const store = {
    // The same rule as the table's query.
    unanswered: vi.fn(async (after: Date, until: Date) =>
      requests.filter(
        (r) =>
          r.status === 'pending' &&
          !reminded.has(r.id) &&
          r.createdAt > after &&
          r.createdAt <= until,
      ),
    ),
    claimReminder: vi.fn(async (id: string, eventId: string) => {
      const row = requests.find((r) => r.id === id);
      if (
        row?.status !== 'pending' ||
        row.eventId !== eventId ||
        reminded.has(id)
      ) {
        return false;
      }
      reminded.add(id);
      return true;
    }),
  };
  const deps: ReminderTickDeps = {
    now: () => NOW,
    cache: async () => cache,
    active: async () => true,
    store: async () => store,
    upcoming: vi.fn(async () => events),
    hostsToTell: async (e) => e.hosts.map((h) => h.id),
    canAccept: () => true,
    tell: async (e, request, to) => {
      told.push({ event: e.id, request, to });
    },
    ...over,
  };
  return {
    told,
    reminded,
    store,
    cache,
    deps,
    tick: () => runReminderTick(deps),
  };
}

describe('runReminderTick', () => {
  it('reminds every host of the event once, 2 days after the request', async () => {
    const t = setup(
      [asked(48)],
      [
        starting(240, {
          hosts: [
            { id: '900', name: 'Sample Host' },
            { id: '901', name: 'Sample Two' },
          ],
        }),
      ],
    );
    expect(await t.tick()).toBe(2);
    expect(t.told).toEqual([{ event: '1', request: '7', to: ['900', '901'] }]);
    expect(await t.tick()).toBe(0);
    expect(t.told).toHaveLength(1);
    expect(t.cache.values.size).toBe(0);
  });

  it('waits the whole 2 days, and reads no events until then', async () => {
    const t = setup([asked(47.9)], [starting(240)]);
    expect(await t.tick()).toBe(0);
    expect(t.told).toEqual([]);
    expect(t.deps.upcoming).not.toHaveBeenCalled();
  });

  it('leaves out a request over a week old, so turning the flag on sends no old ones', async () => {
    const t = setup([asked(7 * 24)], [starting(240)]);
    expect(await t.tick()).toBe(0);
  });

  it.each([
    'accepting',
    'accepted',
    'needs_hand',
    'declined',
    'withdrawn',
    'lapsed',
    'removing',
    'stepped_down',
    'removed',
  ] as const)('says nothing about a request that is %s', async (status) => {
    const t = setup([asked(50, { status })], [starting(240)]);
    expect(await t.tick()).toBe(0);
  });

  it('says nothing about one answered after the list was read', async () => {
    const request = asked(50);
    const t = setup([request], [starting(240)], {
      hostsToTell: async () => {
        request.status = 'declined';
        return ['900'];
      },
    });
    expect(await t.tick()).toBe(0);
    expect(t.told).toEqual([]);
  });

  it.each([
    ['cancelled', [starting(240, { counted: false })]],
    ['not coming up any more', []],
    ['already started', [starting(-1)]],
    ['about to close: under 12 hours to answer', [starting(35.9)]],
    [
      'already hosted by the volunteer',
      [
        starting(240, {
          hosts: [
            { id: '900', name: 'Sample Host' },
            { id: '5001', name: 'Sample Ann' },
          ],
        }),
      ],
    ],
    ['without a start that can be read', [event({ dateTime: 'soon' })]],
  ])('says nothing about an event that is %s', async (_, events) => {
    const t = setup([asked(50)], events);
    expect(await t.tick()).toBe(0);
    expect(t.reminded.size).toBe(0);
  });

  it('still reminds with 12 hours left to answer', async () => {
    expect(await setup([asked(50)], [starting(36)]).tick()).toBe(1);
  });

  it('claims nothing when no host can open the request', async () => {
    const t = setup([asked(50)], [starting(240)], {
      hostsToTell: async () => [],
    });
    expect(await t.tick()).toBe(0);
    expect(t.reminded.size).toBe(0);
  });

  it('says nothing about an event whose page offers only Decline', async () => {
    const canAccept = vi.fn((id: string) => id === '2');
    const t = setup(
      [asked(50), asked(50, { id: '8', eventId: '2' })],
      [starting(240), starting(240, { id: '2' })],
      { canAccept },
    );
    expect(await t.tick()).toBe(1);
    expect(t.told.map((m) => m.request)).toEqual(['8']);
    expect([...t.reminded]).toEqual(['8']);
  });

  it('stops a run that is already going once the flag is Off', async () => {
    let on = true;
    const sent: string[] = [];
    const t = setup(
      [asked(50), asked(50, { id: '8' }), asked(50, { id: '9' })],
      [starting(240)],
      {
        active: async () => on,
        tell: async (_event, request) => {
          sent.push(request);
          on = false;
        },
      },
    );
    expect(await t.tick()).toBe(1);
    expect(sent).toEqual(['7']);
    expect([...t.reminded]).toEqual(['7']);
  });

  it('holds its lease for 5 minutes', async () => {
    const t = setup([asked(50)], [starting(240)]);
    const taken = vi.spyOn(t.cache, 'exclusive_set');
    await t.tick();
    expect(taken.mock.calls.map(([key, , ttl]) => [key, ttl])).toEqual([
      ['cohost-reminder-claim', 300],
    ]);
  });

  it('logs only the name of what went wrong', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const t = setup([asked(50)], [starting(240)], {
        tell: async () => {
          throw new TypeError('secret detail');
        },
      });
      await t.tick();
      const logged = JSON.stringify(out.mock.calls);
      expect(logged).toContain('Co-host reminder not sent: TypeError');
      expect(logged).not.toContain('secret');
    } finally {
      out.mockRestore();
    }
  });

  it('never says a request waits on Home, which shows hosts outside the flag nothing', () => {
    expect(REMINDER_SCHEDULE.failing.description).toBe(
      'Requests still wait on the request page, but no reminders go out.',
    );
  });

  it('claims before it sends: a send that fails is not tried again', async () => {
    const tell = vi.fn(async () => {
      throw new Error('discord down');
    });
    const t = setup([asked(50)], [starting(240)], { tell });
    await t.tick();
    await t.tick();
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it('one event whose hosts cannot be read holds back no other, and is tried again', async () => {
    let down = true;
    const t = setup(
      [asked(50), asked(50, { id: '8', eventId: '2' })],
      [starting(240), starting(240, { id: '2' })],
      {
        hostsToTell: async (e) => {
          if (down && e.id === '1') {
            throw new Error('snapshot down');
          }
          return ['900'];
        },
      },
    );
    await t.tick();
    expect(t.told.map((m) => m.request)).toEqual(['8']);
    down = false;
    await t.tick();
    expect(t.told.map((m) => m.request)).toEqual(['8', '7']);
  });

  it('claims nothing when the events cannot be read', async () => {
    const t = setup([asked(50)], [], {
      upcoming: async () => {
        throw new Error('meetup down');
      },
    });
    await expect(t.tick()).rejects.toThrow('meetup down');
    expect(t.reminded.size).toBe(0);
    expect(t.cache.values.size).toBe(0);
  });

  it('stops at its most messages for one tick; the rest go out on the next', async () => {
    const many = Array.from({ length: MAX_REMINDERS_PER_TICK + 3 }, (_, i) =>
      asked(50, { id: String(100 + i) }),
    );
    const t = setup(many, [starting(240)]);
    expect(await t.tick()).toBe(MAX_REMINDERS_PER_TICK);
    expect(await t.tick()).toBe(3);
  });

  it('does nothing in the quiet hours, or while another process has the lease', async () => {
    const early = setup([asked(50)], [starting(240)], {
      now: () => new Date('2026-12-23T17:59:00Z'),
    });
    expect(await early.tick()).toBe(0);
    const t = setup([asked(50)], [starting(240)]);
    await t.cache.set(REMINDER_LEASE_KEY, 'someone-else');
    expect(await t.tick()).toBe(0);
    expect([...early.told, ...t.told]).toEqual([]);
  });

  it.each<[FlagStage, number]>([
    ['off', 0],
    ['leadership', 1],
    ['beta', 1],
    ['percent', 1],
    ['on', 1],
  ])('with the flag at %s sends %i', async (stage, sent) => {
    // As the wiring asks it: is it on for leadership, so not Off.
    const t = setup([asked(50)], [starting(240)], {
      active: async () =>
        isInAudience(
          'hosting-path',
          { stage, percent: 0 },
          { meetupMemberId: '', leadership: true, betaTester: false },
        ),
    });
    expect(await t.tick()).toBe(sent);
  });
});

describe('reminders while Redis does not answer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('are failed ticks, so the hourly alert goes out, and nothing is sent twice after', async () => {
    const cache = new OutageCache();
    const t = setup([asked(48)], [starting(240)], { cache: async () => cache });
    cache.goDown();
    const run = await startOnFakeTime((client, options) =>
      startPathScheduler(client, REMINDER_SCHEDULE, t.tick, options),
    );
    await run.ticks(4);
    expect(run.alerts).toEqual([]);
    await run.ticks(1);
    expect(run.alerts).toEqual([REMINDER_SCHEDULE.failing.title]);
    expect(run.log.error).toHaveBeenCalledTimes(6);
    // The late answers start nothing and leave no lease.
    cache.comeBack();
    await run.wait(1);
    expect(t.told).toEqual([]);
    expect(cache.values.size).toBe(0);
    await run.ticks(2);
    expect(t.told).toHaveLength(1);
    expect(cache.values.size).toBe(0);
  });
});
