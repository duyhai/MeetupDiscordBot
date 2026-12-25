import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LiveEvent } from '../../../src/lib/hostingPath/liveEvent.js';
import {
  MAX_OUTCOMES_PER_TICK,
  MAX_READS_PER_TICK,
  OUTCOME_LEASE,
  OUTCOME_SCHEDULE,
  OutcomeTickDeps,
  runOutcomeTick,
} from '../../../src/lib/hostingPath/outcomeTick.js';
import { startPathScheduler } from '../../../src/lib/hostingPath/pathTick.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type {
  DecidedEvent,
  OpenCohostRequest,
  SeenEvent,
} from '../../../src/lib/repositories/postgresHostOutcomeRepository.js';
import { event } from '../../web/host/cohostFakes.js';
import { FakeCache, OutageCache } from '../../web/fakeCache.js';
import { startOnFakeTime } from './outage.js';

const HOUR = 60 * 60 * 1000;
// Wednesday 2026-12-23, noon Pacific.
const NOW = new Date('2026-12-23T20:00:00Z');
const fromNow = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
/** When this shipped, in most tests: long ago. */
const STARTED = fromNow(-1000);
const starting = (hours: number, over: Partial<HostEvent> = {}) =>
  event({ dateTime: fromNow(hours).toISOString(), ...over });

const decided = (over: Partial<DecidedEvent> = {}): DecidedEvent => ({
  id: '3',
  meetupMemberId: '5001',
  discordUserId: null,
  title: 'Sample dinner',
  outcome: 'published',
  denyReason: null,
  meetupEventId: '1',
  eventUrl: 'https://www.meetup.com/g/events/1/',
  decidedBy: 'd-leader',
  ...over,
});
const denied = (over: Partial<DecidedEvent> = {}) =>
  decided({
    outcome: 'denied',
    denyReason: 'Sample reason.',
    meetupEventId: null,
    eventUrl: null,
    ...over,
  });

const waiting = (over: Partial<OpenCohostRequest> = {}): OpenCohostRequest => ({
  id: '7',
  eventId: '1',
  meetupMemberId: '5001',
  status: 'pending',
  version: 1,
  createdAt: fromNow(-72),
  updatedAt: fromNow(-72),
  seen: null,
  ...over,
});
const seenAlive = (hoursAgo: number, startsIn = 240) => ({
  at: fromNow(-hoursAgo),
  title: 'Sample dinner',
  startsAt: fromNow(startsIn),
});

const live = (hours: number, over: Partial<LiveEvent> = {}): LiveEvent => ({
  id: '1',
  title: 'Sample dinner',
  status: 'ACTIVE',
  dateTime: fromNow(hours).toISOString(),
  hostIds: ['900'],
  rsvp: '{}',
  ...over,
});

function setup(
  world: {
    decided?: DecidedEvent[];
    open?: OpenCohostRequest[];
    /** The group's list of upcoming events. */
    events?: HostEvent[];
    /** Each event read fresh; one not here is gone from Meetup. */
    live?: LiveEvent[];
    startedAt?: Date;
  },
  over: Partial<OutcomeTickDeps> = {},
) {
  const world_ = { decided: [], open: [], events: [], live: [], ...world };
  const told = new Set<string>();
  const sent: { to: string; text: string }[] = [];
  const cache = new FakeCache();
  const take = (key: string) => {
    const first = !told.has(key);
    told.add(key);
    return first;
  };
  // The same rules as the tables' own queries; the database test has those.
  const outcomes = {
    startedAt: vi.fn(async () => world.startedAt ?? STARTED),
    decided: vi.fn(async (_after: Date) =>
      world_.decided.filter((r) => !told.has(`event ${r.id} ${r.outcome}`)),
    ),
    claimEvent: vi.fn(async (id: string, outcome: string) =>
      take(`event ${id} ${outcome}`),
    ),
    open: vi.fn(async () =>
      world_.open.filter((r) => !told.has(`cohost ${r.id}`)),
    ),
    markSeen: vi.fn(async (seen: SeenEvent[], at: Date) => {
      seen.forEach(({ requestId, title, startsAt }) => {
        const row = world_.open.find((r) => r.id === requestId);
        Object.assign(row, { seen: { at, title, startsAt } });
      });
    }),
    claimCohost: vi.fn(
      async (id: string, version: number, _outcome: string) =>
        world_.open.some((r) => r.id === id && r.version === version) &&
        take(`cohost ${id}`),
    ),
  };
  const cohosts = {
    closeUnanswered: vi.fn(async (id: string, version: number) => {
      const row = world_.open.find((r) => r.id === id);
      if (row?.status !== 'pending' || row.version !== version) {
        return undefined;
      }
      Object.assign(row, { status: 'lapsed', version: version + 1 });
      return { version: version + 1 };
    }),
  };
  const deps: OutcomeTickDeps = {
    now: () => NOW,
    cache: async () => cache,
    active: async () => true,
    outcomes: async () => outcomes,
    cohosts: async () => cohosts,
    upcoming: vi.fn(async () => world_.events),
    read: vi.fn(async (id: string) => world_.live.find((e) => e.id === id)),
    discordIdFor: async (id) => `d${id}`,
    included: async () => true,
    standing: async () => ({ banned: false, suspended: false }),
    send: async (to, text) => {
      sent.push({ to, text });
    },
    links: {
      newEvent: 'https://example.org/new',
      openEvents: 'https://example.org/open',
      ownEvent: (id) => `https://example.org/event/${id}`,
      ownCohost: (id) => `https://example.org/cohost/${id}`,
    },
    lastRead: { requestId: '0' },
    ...over,
  };
  return {
    world: world_,
    told,
    sent,
    cache,
    outcomes,
    cohosts,
    deps,
    tick: () => runOutcomeTick(deps),
  };
}

/** One of each: everything that can be told. */
const everything = () => ({
  decided: [decided(), denied({ id: '4', meetupMemberId: '5002' })],
  open: [
    waiting({ id: '7', eventId: '2', meetupMemberId: '5003' }),
    waiting({
      id: '8',
      eventId: '3',
      meetupMemberId: '5004',
      seen: seenAlive(1),
    }),
  ],
  events: [starting(240), starting(20, { id: '2' })],
  live: [live(20, { id: '2' }), live(240, { id: '3', status: 'CANCELLED' })],
});

afterEach(() => {
  vi.useRealTimers();
});

describe('their own event', () => {
  it('approved: told once, however often it runs', async () => {
    const t = setup({ decided: [decided()], events: [starting(240)] });
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.sent.map((m) => m.to)).toEqual(['d5001']);
    expect(t.sent[0].text).toMatch(/^Good news: .* 🎉$/u);
    expect(t.cache.values.size).toBe(0);
  });

  it('denied: told once, with what staff wrote', async () => {
    const t = setup({ decided: [denied()] });
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.sent[0].text).toContain('wrote: "Sample reason."');
    expect(t.sent[0].text).toContain('https://example.org/new');
    // Nothing to look up on Meetup.
    expect(t.deps.upcoming).not.toHaveBeenCalled();
  });

  it('asks only for the last 2 days', async () => {
    const t = setup({});
    await t.tick();
    expect(t.outcomes.decided).toHaveBeenCalledWith(fromNow(-48));
  });

  it('approved, but not on Meetup any more: waits, and tells once it is', async () => {
    const t = setup({ decided: [decided()] });
    expect(await t.tick()).toBe(0);
    expect(t.told.size).toBe(0);
    t.world.events = [starting(240)];
    expect(await t.tick()).toBe(1);
  });

  it('says nothing to a leader who decided their own request', async () => {
    const t = setup({
      decided: [
        denied({ decidedBy: 'd5001' }),
        denied({ id: '4', discordUserId: 'd-other', decidedBy: 'd-other' }),
      ],
    });
    expect(await t.tick()).toBe(0);
  });

  it('writes to the account it was asked with when no Discord is linked', async () => {
    const t = setup(
      { decided: [denied({ discordUserId: 'd-asked' }), denied({ id: '4' })] },
      { discordIdFor: async () => undefined },
    );
    expect(await t.tick()).toBe(1);
    expect(t.sent.map((m) => m.to)).toEqual(['d-asked']);
    expect([...t.told]).toEqual(['event 3 denied']);
  });
});

describe('a co-host request nobody answered', () => {
  const closing = (hours: number, over = {}) =>
    setup({
      open: [waiting()],
      events: [starting(hours)],
      live: [live(hours, over)],
    });

  it('is closed for good, then told, once', async () => {
    const t = closing(23);
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.cohosts.closeUnanswered.mock.calls).toEqual([['7', 1]]);
    expect(t.sent.map((m) => m.to)).toEqual(['d5001']);
    expect(t.sent[0].text).toContain('because no host answered in time');
  });

  it.each([
    ['has over a day to go', closing(24.1)],
    ['has started', closing(-1)],
    ['lists them as a host already', closing(23, { hostIds: ['900', '5001'] })],
    [
      'was just moved to a later day',
      setup({
        open: [waiting()],
        events: [starting(23)],
        live: [live(200)],
      }),
    ],
    [
      'closed before this began',
      setup({
        open: [waiting()],
        events: [starting(20)],
        live: [live(20)],
        startedAt: fromNow(-3),
      }),
    ],
    [
      'may just have been recreated',
      setup({
        open: [waiting({ updatedAt: fromNow(-0.1) })],
        events: [starting(23)],
        live: [live(23)],
      }),
    ],
  ])('says nothing when the event %s', async (_, t) => {
    expect(await t.tick()).toBe(0);
    expect(t.cohosts.closeUnanswered).not.toHaveBeenCalled();
  });

  it('says nothing when a host answered at the same moment', async () => {
    const t = closing(23);
    t.cohosts.closeUnanswered.mockResolvedValue(undefined);
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
  });

  it('is only for one that waits: someone said yes to the others', async () => {
    const t = setup({
      open: [waiting({ status: 'needs_hand' })],
      events: [starting(23)],
      live: [live(23)],
    });
    expect(await t.tick()).toBe(0);
  });
});

describe('the event of an open co-host request was cancelled', () => {
  const gone = (over: Partial<OpenCohostRequest> = {}, on?: LiveEvent) =>
    setup({
      open: [waiting({ seen: seenAlive(1), ...over })],
      live: on === undefined ? [] : [on],
    });

  it.each([
    ['cancelled', live(240, { status: 'CANCELLED' })],
    ['cancelled for good', live(240, { status: 'CANCELLED_PERM' })],
    ['deleted', undefined],
  ])('%s: told once, and a waiting request is closed', async (_, on) => {
    const t = gone({}, on);
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.sent[0].text).toMatch(/^The event "Sample dinner" was cancelled/);
    expect(t.cohosts.closeUnanswered.mock.calls).toEqual([['7', 1]]);
  });

  it.each(['needs_hand', 'accepting'] as const)(
    'a request that is %s is told once and left as it is',
    async (status) => {
      const t = gone({ status }, live(240, { status: 'CANCELLED' }));
      expect(await t.tick()).toBe(1);
      expect(await t.tick()).toBe(0);
      expect(t.outcomes.claimCohost).toHaveBeenCalledWith(
        '7',
        1,
        'cancelled',
        NOW,
      );
      expect(t.cohosts.closeUnanswered).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['still on Meetup, only missing from the list', live(240)],
    ['a draft again', live(240, { status: 'DRAFT' })],
    ['over', live(-3, { status: 'PAST' })],
    ['cancelled after its start', live(-3, { status: 'CANCELLED' })],
  ])('says nothing when it is %s', async (_, on) => {
    const t = gone({}, on);
    expect(await t.tick()).toBe(0);
    expect(t.told.size).toBe(0);
  });

  it.each([
    ['none', undefined],
    ['a cancelled one', live(20, { status: 'CANCELLED' })],
  ])(
    'waits while the list still has the event, though a fresh read finds %s',
    async (_, on) => {
      const t = setup({
        open: [waiting(), waiting({ id: '8', status: 'lapsed' })],
        events: [starting(20)],
        live: on === undefined ? [] : [on],
      });
      expect(await t.tick()).toBe(0);
      expect(t.told.size).toBe(0);
      expect(t.cohosts.closeUnanswered).not.toHaveBeenCalled();
      // The list has caught up.
      t.world.events = [];
      expect(await t.tick()).toBe(2);
      t.sent.forEach(({ text }) => {
        expect(text).toContain('was cancelled');
      });
    },
  );

  it('restored before anyone was told: nobody hears of it', async () => {
    const t = setup(
      { open: [waiting()], events: [starting(240)], live: [] },
      {
        included: async () =>
          t.world.events.length > 0 || t.world.live.length > 0,
      },
    );
    await t.tick();
    // Cancelled, while this person could not be told.
    t.world.events = [];
    expect(await t.tick()).toBe(0);
    t.world.events = [starting(240)];
    t.world.live = [live(240)];
    expect(await t.tick()).toBe(0);
    expect(t.told.size).toBe(0);
  });

  it('restored after they were told, then cancelled again: no second message', async () => {
    const t = gone({ status: 'needs_hand' });
    expect(await t.tick()).toBe(1);
    t.world.events = [starting(240)];
    t.world.live = [live(240)];
    expect(await t.tick()).toBe(0);
    t.world.events = [];
    t.world.live = [];
    expect(await t.tick()).toBe(0);
    expect(t.sent).toHaveLength(1);
  });

  it('is news only when the event was coming up in the last 2 days', async () => {
    const old = [
      // From before this shipped: it may have been cancelled at any time.
      gone({ seen: null, createdAt: fromNow(-1100) }),
      gone({ seen: null, createdAt: fromNow(-49) }),
      gone({ seen: seenAlive(49), createdAt: fromNow(-100) }),
    ];
    for (const t of old) {
      // eslint-disable-next-line no-await-in-loop
      expect(await t.tick()).toBe(0);
      expect(t.deps.read).not.toHaveBeenCalled();
    }
  });

  it('a new request counts as seen: cancelled the same night, they hear', async () => {
    const t = gone({
      seen: null,
      createdAt: fromNow(-14),
      updatedAt: fromNow(-14),
    });
    expect(await t.tick()).toBe(1);
    expect(t.sent[0].text).toMatch(/^The event you asked to co-host was/);
  });

  it('reads nothing for an event that simply took place', async () => {
    const t = gone({ seen: seenAlive(20, -2) });
    expect(await t.tick()).toBe(0);
    expect(t.deps.read).not.toHaveBeenCalled();
  });

  it('notes which events are coming up, for every open request', async () => {
    const t = setup({
      open: [
        waiting(),
        waiting({ id: '8', eventId: '2' }),
        waiting({ id: '9', eventId: '3' }),
      ],
      events: [starting(240), starting(240, { id: '3', dateTime: 'soon' })],
      live: [live(240, { id: '2' })],
    });
    await t.tick();
    expect(t.outcomes.markSeen).toHaveBeenCalledWith(
      [{ requestId: '7', title: 'Sample dinner', startsAt: fromNow(240) }],
      NOW,
    );
  });
});

describe('a request that closed when they volunteered for another event', () => {
  const closed = (over: Partial<OpenCohostRequest> = {}) =>
    waiting({ status: 'lapsed', version: 2, updatedAt: fromNow(-14), ...over });

  it('nobody answered: they still hear, once', async () => {
    const t = setup({
      open: [closed({ updatedAt: fromNow(0) })],
      events: [starting(10)],
      live: [live(10)],
    });
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.sent[0].text).toContain('because no host answered in time');
    expect(t.outcomes.claimCohost.mock.calls).toEqual([
      ['7', 2, 'lapsed', NOW],
    ]);
    // It is closed already.
    expect(t.cohosts.closeUnanswered).not.toHaveBeenCalled();
  });

  it('the event was cancelled: they still hear, once', async () => {
    const t = setup({ open: [closed({ seen: seenAlive(15) })] });
    expect(await t.tick()).toBe(1);
    expect(await t.tick()).toBe(0);
    expect(t.sent[0].text).toMatch(/^The event "Sample dinner" was cancelled/);
  });

  it('the event is back or later now: the request stays closed, so they hear', async () => {
    const t = setup({
      open: [closed()],
      events: [starting(200)],
      live: [live(200)],
    });
    expect(await t.tick()).toBe(1);
    expect(t.sent[0].text).toContain('because no host answered in time');
  });

  it('says nothing about an event that is over, or once they are its host', async () => {
    const over = setup({ open: [closed({ seen: seenAlive(30, -2) })] });
    const host = setup({
      open: [closed()],
      events: [starting(10)],
      live: [live(10, { hostIds: ['900', '5001'] })],
    });
    expect(await over.tick()).toBe(0);
    expect(await host.tick()).toBe(0);
  });
});

describe('who hears', () => {
  it('everyone with news, once each', async () => {
    const t = setup(everything());
    expect(await t.tick()).toBe(4);
    expect(await t.tick()).toBe(0);
    expect(t.sent.map((m) => m.to).sort()).toEqual([
      'd5001',
      'd5002',
      'd5003',
      'd5004',
    ]);
  });

  it.each<[string, Partial<OutcomeTickDeps>]>([
    ['is outside the flag', { included: async () => false }],
    [
      'is banned',
      { standing: async () => ({ banned: true, suspended: false }) },
    ],
    ['has no linked Discord', { discordIdFor: async () => undefined }],
    [
      'cannot be checked for a ban',
      {
        standing: async () => {
          throw new Error('database down');
        },
      },
    ],
  ])('nobody who %s, and nothing is taken', async (_, over) => {
    const t = setup(everything(), over);
    expect(await t.tick()).toBe(0);
    expect(t.sent).toEqual([]);
    expect(t.told.size).toBe(0);
    expect(t.deps.read).not.toHaveBeenCalled();
  });

  it('someone suspended reads nothing that asks them to try again', async () => {
    const t = setup(everything(), {
      standing: async () => ({ banned: false, suspended: true }),
    });
    expect(await t.tick()).toBe(4);
    t.sent.forEach(({ text }) => {
      expect(text).not.toMatch(
        /new request|Other events|this time|example\.org\/(new|open)/,
      );
    });
  });

  it('a closed inbox stops nobody else, and is not tried again', async () => {
    const sent: string[] = [];
    const send = vi.fn(async (to: string) => {
      if (to === 'd5002') {
        throw new TypeError('Cannot send messages to d5002');
      }
      sent.push(to);
    });
    const t = setup(everything(), { send });
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await t.tick()).toBe(4);
      expect(await t.tick()).toBe(0);
      const logged = JSON.stringify(out.mock.calls);
      expect(logged).toContain('Host outcome not sent: TypeError');
      expect(logged).not.toContain('d5002');
    } finally {
      out.mockRestore();
    }
    expect(send).toHaveBeenCalledTimes(4);
    expect(sent.sort()).toEqual(['d5001', 'd5003', 'd5004']);
  });
});

describe('when something cannot be read', () => {
  it('Meetup down: a "no" still goes out, the rest waits', async () => {
    let down = true;
    const world = everything();
    const t = setup(world, {
      upcoming: async () => {
        if (down) {
          throw new Error('meetup down');
        }
        return world.events;
      },
    });
    await expect(t.tick()).rejects.toThrow('meetup down');
    expect(t.sent.map((m) => m.to)).toEqual(['d5002']);
    expect(t.outcomes.markSeen).not.toHaveBeenCalled();
    down = false;
    expect(await t.tick()).toBe(3);
  });

  it('one event that cannot be read, or hangs, holds back no other', async () => {
    const world = everything();
    const read = vi.fn(async (id: string) => {
      if (id === '2') {
        await new Promise(() => undefined);
      }
      return world.live.find((e) => e.id === id);
    });
    const t = setup(world, { read, readMs: 5 });
    expect(await t.tick()).toBe(3);
    expect(t.told.has('cohost 7')).toBe(false);
  });

  it('Redis down: says nothing, takes nothing and ends', async () => {
    const t = setup(everything(), {
      cache: async () => {
        throw new Error('redis down');
      },
    });
    await expect(t.tick()).rejects.toThrow('redis down');
    expect(t.sent).toEqual([]);
    expect(t.told.size).toBe(0);
  });

  it('Redis not answering: each run ends, and no channel hears of it', async () => {
    const cache = new OutageCache();
    const t = setup(everything(), { cache: async () => cache });
    cache.goDown();
    const running = await startOnFakeTime((client, options) => {
      startPathScheduler(
        client,
        OUTCOME_SCHEDULE,
        t.tick,
        options,
        () => false,
      );
    });
    await running.ticks(12);
    expect(running.log.error).toHaveBeenCalledTimes(13);
    expect(running.alerts).toEqual([]);
    expect(t.sent).toEqual([]);
    // Back again: the late answers leave no lease, and people hear.
    cache.comeBack();
    await running.wait(1);
    await running.ticks(1);
    expect(t.sent).toHaveLength(4);
    expect(cache.values.size).toBe(0);
  });
});

describe('the run itself', () => {
  it('two processes at once: each person hears once', async () => {
    const t = setup(everything());
    // The second has its own Redis view, as when a lease ran out.
    const second = { ...t.deps, cache: async () => new FakeCache() };
    const counts = await Promise.all([t.tick(), runOutcomeTick(second)]);
    expect(counts[0] + counts[1]).toBe(4);
    expect(new Set(t.sent.map((m) => m.to)).size).toBe(4);
    expect(t.sent).toHaveLength(4);
  });

  it('does nothing in the quiet hours, with the flag Off, or while another has the lease', async () => {
    const early = setup(everything(), {
      now: () => new Date('2026-12-23T17:59:00Z'),
    });
    const off = setup(everything(), { active: async () => false });
    const taken = setup(everything());
    await taken.cache.set(OUTCOME_LEASE.key, 'someone-else');
    for (const t of [early, off, taken]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await t.tick()).toBe(0);
      expect(t.sent).toEqual([]);
      expect(t.told.size).toBe(0);
    }
  });

  it('opens its store even then, so it knows when it began', async () => {
    const outcomes = vi.fn();
    const t = setup({}, { active: async () => false });
    outcomes.mockResolvedValue(t.outcomes);
    await runOutcomeTick({ ...t.deps, outcomes });
    expect(outcomes).toHaveBeenCalledTimes(1);
  });

  it('stops a run that is already going once the flag is Off', async () => {
    let on = true;
    const t = setup(everything(), {
      active: async () => on,
      send: async () => {
        on = false;
      },
    });
    expect(await t.tick()).toBe(1);
    expect(t.told.size).toBe(1);
  });

  it('stops at its most messages; the rest go out on the next run', async () => {
    const many = Array.from({ length: MAX_OUTCOMES_PER_TICK + 3 }, (_, i) =>
      denied({ id: String(100 + i) }),
    );
    const t = setup({ decided: many });
    expect(await t.tick()).toBe(MAX_OUTCOMES_PER_TICK);
    expect(await t.tick()).toBe(3);
  });

  const gone = (n: number, over: Partial<OpenCohostRequest> = {}) =>
    Array.from({ length: n }, (_, i) =>
      waiting({
        id: String(100 + i),
        eventId: String(100 + i),
        seen: seenAlive(1),
        ...over,
      }),
    );

  it('reads at most a few events afresh in one run', async () => {
    const t = setup({ open: gone(MAX_READS_PER_TICK + 2) });
    expect(await t.tick()).toBe(MAX_READS_PER_TICK);
    expect(await t.tick()).toBe(2);
  });

  it('reads an event once for all its requests', async () => {
    const t = setup({ open: gone(MAX_READS_PER_TICK + 2, { eventId: '1' }) });
    expect(await t.tick()).toBe(MAX_READS_PER_TICK + 2);
    expect(t.deps.read).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for people Meetup lists as hosts already', async () => {
    const t = setup({
      open: [waiting()],
      events: [starting(20, { hosts: [{ id: '5001', name: 'Sample Ann' }] })],
      live: [live(20)],
    });
    expect(await t.tick()).toBe(0);
    expect(t.deps.read).not.toHaveBeenCalled();
  });

  it.each([
    ['lead to no message', false],
    ['cannot be read', true],
  ])('requests that %s hold back no newer one', async (_, broken) => {
    const quiet = gone(2 * MAX_READS_PER_TICK);
    const news = waiting({ id: '900', eventId: '900', seen: seenAlive(1) });
    const lastRead = { requestId: '0' };
    const read = vi.fn(async (id: string) => {
      if (broken && id !== '900') {
        throw new Error('incomplete');
      }
      return id === '900' ? undefined : live(240, { id });
    });
    const t = setup({ open: [...quiet, news] }, { read, lastRead });
    expect(await t.tick()).toBe(0);
    expect(await t.tick()).toBe(0);
    // Each check goes on where the last one stopped.
    expect(await t.tick()).toBe(1);
    expect(t.sent.map((m) => m.to)).toEqual(['d5001']);
    expect(new Set(read.mock.calls.map(([id]) => id)).size).toBe(21);
    // And round again to the oldest.
    expect(read.mock.calls[21][0]).toBe('100');
  });
});
