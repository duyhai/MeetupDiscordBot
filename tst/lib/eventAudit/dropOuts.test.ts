import { ClientError } from 'graphql-request';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DropOut,
  DropOutStore,
  GoingMember,
  GoingRead,
  RSVP_FAILURE_LIMIT,
  RSVP_READ_MAX_MS,
  RSVP_REQUESTS_PER_RUN,
  WatchState,
  compareGoing,
  dropOutTrackingEnabled,
  dueForRead,
  lateDropOuts,
  pruneDropOuts,
  startsOver,
  trackDropOuts,
} from '../../../src/lib/eventAudit/dropOuts.js';
import { ReadMeetup, RsvpList } from '../../../src/lib/eventAudit/meetup.js';
import { runEventAudit } from '../../../src/lib/eventAudit/run.js';
import { EventObservation } from '../../../src/lib/eventAudit/types.js';
import { PostgresFeatureFlagRepository } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { fakeDeps, fakeReader, obs } from './fakes.js';

const START = new Date('2030-01-10T03:00:00Z');
/** Hours before (negative) or after the start. */
const h = (hours: number) => new Date(START.getTime() + hours * 3_600_000);

const going = (
  memberId: string,
  lastGoingAt: Date,
  joinedAfter: Date | null = null,
): GoingMember => ({ memberId, lastGoingAt, joinedAfter });

const read = (
  at: number,
  ids: string[],
  waiting: string[] = [],
): GoingRead => ({
  eventId: '311000001',
  startAt: START,
  from: h(at),
  to: h(at),
  going: new Set(ids),
  waiting: new Set(waiting),
  readTwice: true,
});

const compare = (
  previous: GoingMember[],
  next: GoingRead,
  extra: Partial<Parameters<typeof compareGoing>[0]> = {},
) =>
  compareGoing({
    previous,
    pending: [],
    lastReadAt: previous[0]?.lastGoingAt ?? null,
    knownStartAt: START,
    changedAt: null,
    hosts: new Set(),
    read: next,
    ...extra,
  });

describe('compareGoing', () => {
  it('someone going before and not now is missing, between the two reads, and not yet confirmed', () => {
    expect(
      compare(
        [going('1001', h(-20)), going('1002', h(-20))],
        read(-19, ['1002']),
      ),
    ).toEqual({
      going: [going('1002', h(-19))],
      confirmed: [],
      missing: [
        {
          ...going('1001', h(-20)),
          goneBy: h(-19),
          startAt: START,
          movedAt: null,
          isHost: false,
        },
      ],
    });
  });

  it('the first read has nobody to compare with', () => {
    expect(
      compare([], read(-19, ['1001']), {
        lastReadAt: null,
        knownStartAt: null,
      }),
    ).toEqual({ going: [going('1001', h(-19))], missing: [], confirmed: [] });
  });

  it('moved to the waitlist is not leaving, and leaving the waitlist is not dropping out', () => {
    const toWaitlist = compare(
      [going('1001', h(-20)), going('1002', h(-20))],
      read(-19, ['1002'], ['1001']),
    );
    expect(toWaitlist?.missing).toEqual([]);
    // Then off the waitlist: they had no spot any more.
    expect(
      compare(toWaitlist?.going ?? [], read(-18, ['1002']))?.missing,
    ).toEqual([]);
  });

  it('off the waitlist onto the list, then gone: they had a spot, and when they joined is kept', () => {
    const joined = compare(
      [going('1002', h(-20))],
      read(-19, ['1001', '1002']),
    );
    expect(joined?.going).toContainEqual(going('1001', h(-19), h(-20)));
    expect(
      compare(joined?.going ?? [], read(-18, ['1002']))?.missing,
    ).toMatchObject([{ memberId: '1001', joinedAfter: h(-20) }]);
  });

  it('keeps nothing about someone who left before the 2-day line', () => {
    const before = [going('1001', h(-51)), going('1002', h(-51))];
    expect(compare(before, read(-48, ['1002']))?.missing).toEqual([]);
    expect(compare(before, read(-47.9, ['1002']))?.missing).toHaveLength(1);
  });

  it('never believes nobody going where someone was, whoever is on the waitlist', () => {
    const before = [going('1001', h(-20)), going('1002', h(-20))];
    expect(compare(before, read(-19, []))).toBeUndefined();
    expect(compare(before, read(-19, [], ['1009']))).toBeUndefined();
    // One person gone is otherwise believed.
    const one = [going('1001', h(-20))];
    expect(compare(one, read(-19, []))).toBeUndefined();
    expect(compare(one, read(-19, [], ['1009']))).toBeUndefined();
  });

  it('counts nobody as gone on one read', () => {
    const before = [going('1001', h(-20)), going('1002', h(-20))];
    expect(
      compare(before, { ...read(-19, ['1002']), readTwice: false }),
    ).toBeUndefined();
    // With nobody missing, one read is enough.
    expect(
      compare(before, { ...read(-19, ['1001', '1002']), readTwice: false }),
    ).toMatchObject({ missing: [], confirmed: [] });
  });

  it.each([
    [2, 1, 'kept'],
    [3, 1, 'kept'],
    [3, 2, 'held'],
    [7, 2, 'held'],
    [8, 2, 'kept'],
    [40, 10, 'kept'],
    [40, 11, 'held'],
    [40, 39, 'held'],
    [130, 10, 'kept'],
    [130, 30, 'held'],
  ])('of %i people, %i gone at once: %s', (before, gone, outcome) => {
    const ids = Array.from({ length: before }, (_, i) => String(1001 + i));
    const change = compare(
      ids.map((id) => going(id, h(-20))),
      read(-19, ids.slice(gone)),
    );
    expect(change === undefined ? 'held' : 'kept').toBe(outcome);
    if (change) {
      expect(change.missing).toHaveLength(gone);
    }
  });

  it('an event moved later: gone before its new 2-day line keeps nothing', () => {
    const before = [going('1001', h(-46)), going('1002', h(-46))];
    const next = { ...read(-45, ['1002']), startAt: h(10) };
    expect(compare(before, next)?.missing).toEqual([]);
  });

  it('marks hosts', () => {
    expect(
      compare(
        [going('1001', h(-20)), going('1002', h(-20))],
        read(-19, ['1002']),
        { hosts: new Set(['1001']) },
      )?.missing,
    ).toMatchObject([{ memberId: '1001', isHost: true }]);
  });

  it('a start that changed between the reads marks who left as possibly because of it', () => {
    const next = { ...read(-19, ['1002']), startAt: h(-5) };
    expect(
      compare([going('1001', h(-20)), going('1002', h(-20))], next)?.missing,
    ).toMatchObject([{ memberId: '1001', startAt: START, movedAt: h(-19) }]);
  });

  it('a move is noted on everyone: joining after it is only what one read said', () => {
    const missing = compare(
      [
        going('1001', h(-20)),
        ...['2001', '2002', '2003'].map((id) => going(id, h(-20))),
      ].map((p) => ({ ...p, joinedAfter: h(-29) })),
      read(-19, ['2001', '2002', '2003']),
      { changedAt: h(-30) },
    )?.missing;
    expect(missing).toMatchObject([
      { memberId: '1001', movedAt: h(-30), joinedAfter: h(-29) },
    ]);
  });

  describe('someone the last read did not have', () => {
    const LEFT = going('1001', h(-20));
    const STAYED = going('1002', h(-19));
    const next = (r: GoingRead) => compare([STAYED], r, { pending: [LEFT] });

    it('is confirmed when this read does not have them either', () => {
      expect(next(read(-18, ['1002']))).toMatchObject({
        going: [{ memberId: '1002' }],
        missing: [],
        confirmed: ['1001'],
      });
    });

    it('is back as if never away when it has them', () => {
      expect(next(read(-18, ['1001', '1002']))).toEqual({
        going: [going('1001', h(-18)), going('1002', h(-18))],
        missing: [],
        confirmed: [],
      });
    });

    it('is not confirmed on the waitlist, or by a read not made twice', () => {
      expect(next(read(-18, ['1002'], ['1001']))?.confirmed).toEqual([]);
      expect(
        next({ ...read(-18, ['1002']), readTwice: false }),
      ).toBeUndefined();
    });
  });

  it('the first read is not believed with nobody going', () => {
    expect(
      compare([], read(-51, [], ['1009']), {
        lastReadAt: null,
        knownStartAt: null,
      }),
    ).toBeUndefined();
  });

  it('someone seen going once the event had begun is not missing later', () => {
    const before = [going('1001', h(0)), going('1002', h(0))];
    expect(compare(before, read(1, ['1002']))?.missing).toEqual([]);
  });
});

describe('startsOver', () => {
  it.each([
    [1, 8, true],
    [6, 8, false],
    [5, 8, true],
    [1, 2, false],
    [30, 40, false],
    [29, 40, true],
    [100, 110, false],
    [100, 111, true],
  ])('a first read of %i, then %i: %s', (first, second, outcome) => {
    const ids = Array.from({ length: second }, (_, i) => String(1001 + i));
    expect(startsOver(ids.slice(0, first), read(-50, ids))).toBe(outcome);
  });
});

describe('lateDropOuts', () => {
  const drop = (
    memberId: string,
    from: number,
    to: number,
    more: Partial<DropOut> = {},
  ): DropOut => ({
    ...going(memberId, h(from)),
    goneBy: h(to),
    startAt: START,
    movedAt: null,
    isHost: false,
    ...more,
  });
  const WATCH = {
    watchedSince: h(-51),
    lastReadAt: h(0.5),
    finished: true,
    longestGapMs: 2 * 3_600_000,
  };
  const view = (
    dropOuts: DropOut[],
    startsAt = START,
    goingNow: ReadonlySet<string> = new Set(),
  ) => lateDropOuts({ watch: WATCH, dropOuts }, { startsAt, goingNow });

  it('says when the window straddles the 2-day line', () => {
    expect(
      view([
        drop('1001', -48, -47),
        drop('1002', -48.01, -47),
        drop('1003', -49, -48),
      ]).dropOuts.map((d) => [d.memberId, d.timing]),
    ).toEqual([
      ['1001', 'inside'],
      ['1002', 'straddles'],
    ]);
  });

  it('an event moved later: the new line decides', () => {
    expect(view([drop('1001', -20, -19)], h(30)).dropOuts).toEqual([]);
    expect(view([drop('1001', -20, -19)], h(28.5)).dropOuts).toMatchObject([
      { timing: 'straddles' },
    ]);
  });

  it('an event moved earlier never makes someone late who was not by the start they knew', () => {
    expect(view([drop('1001', -51, -50)], h(-24)).dropOuts).toEqual([]);
    expect(view([drop('1001', -49, -47)], h(-24)).dropOuts).toMatchObject([
      { timing: 'straddles' },
    ]);
  });

  it('leaves out who is on the page’s own fresher list', () => {
    expect(
      view([drop('1001', -20, -19)], START, new Set(['1001'])).dropOuts,
    ).toEqual([]);
  });

  it('passes on the move, and leaves hosts out', () => {
    expect(
      view([
        drop('1001', -20, -19, { movedAt: h(-79) }),
        drop('1002', -20, -19, { isHost: true }),
      ]).dropOuts,
    ).toEqual([
      {
        memberId: '1001',
        lastGoingAt: h(-20),
        goneBy: h(-19),
        timing: 'inside',
        movedAt: h(-79),
        joinedAfter: null,
      },
    ]);
  });

  it('gone only after the start: they may have left after it began', () => {
    expect(
      view([
        drop('1001', -0.9, 0),
        drop('1002', -0.9, 0.9),
        drop('1003', -49, 0.9),
      ]).dropOuts.map((d) => [d.memberId, d.timing]),
    ).toEqual([
      ['1002', 'after-start'],
      ['1003', 'after-start'],
      ['1001', 'inside'],
    ]);
    // By either start: the one they knew, or the one it has now.
    expect(view([drop('1001', -20, -19)], h(-19.5)).dropOuts).toMatchObject([
      { timing: 'after-start' },
    ]);
    expect(view([drop('1001', -1, 1)], h(3)).dropOuts).toMatchObject([
      { timing: 'after-start' },
    ]);
  });

  it('leaves out who was still going at the start it has now', () => {
    expect(view([drop('1001', -20, -19)], h(-20)).dropOuts).toEqual([]);
  });

  describe('state', () => {
    const state = (watch: Partial<typeof WATCH>, startsAt = START) =>
      lateDropOuts(
        { watch: { ...WATCH, ...watch }, dropOuts: [] },
        { startsAt, goingNow: new Set() },
      ).state;

    it('never watched is not "nobody left"', () => {
      expect(
        lateDropOuts(
          { watch: null, dropOuts: [drop('1001', -20, -19)] },
          { startsAt: START, goingNow: new Set() },
        ),
      ).toEqual({
        state: 'not-watched',
        watchedSince: null,
        lastReadAt: null,
        dropOuts: [],
      });
    });

    it('complete only with reads from before the line to after the start', () => {
      expect(state({})).toBe('complete');
      expect(state({ watchedSince: h(-48) })).toBe('complete');
      expect(state({ watchedSince: h(-47.9) })).toBe('partial');
      // One good read, then only failures.
      expect(
        state({
          lastReadAt: h(-51),
          finished: false,
        }),
      ).toBe('partial');
      expect(state({ finished: false })).toBe('partial');
      expect(state({ longestGapMs: 3 * 3_600_000 })).toBe('complete');
      expect(state({ longestGapMs: 3 * 3_600_000 + 1 })).toBe('partial');
    });

    it('is by the start the event has now', () => {
      // Moved after its last read: that read was not after this start.
      expect(state({}, h(5))).toBe('partial');
      expect(state({}, h(-24))).toBe('partial');
    });
  });
});

const NOW = h(-20);
const event = (
  eventId: string,
  overrides: Partial<EventObservation> = {},
): EventObservation =>
  obs({ eventId, startAt: START, rsvpYes: 2, ...overrides });

describe('dueForRead', () => {
  const due = (
    observation: EventObservation,
    now: Date,
    state?: WatchState,
  ): boolean =>
    dueForRead(
      [observation],
      new Map(state ? [[observation.eventId, state]] : []),
      now,
    ).length === 1;

  it('reads from 52 hours before the start, not sooner', () => {
    expect(due(event('1'), h(-52.1))).toBe(false);
    expect(due(event('1'), h(-52))).toBe(true);
  });

  it('reads once after the start, only with something to compare', () => {
    const state = {
      lastReadAt: h(-0.5),
      finished: false,
      going: new Set<string>(),
    };
    expect(due(event('1'), h(0.5), state)).toBe(true);
    const old = { ...state, lastReadAt: h(0.2), finished: true };
    expect(due(event('1'), h(0.5), old)).toBe(false);
    expect(due(event('1'), h(0.5))).toBe(false);
    expect(due(event('1'), h(3), state)).toBe(false);
    // Finished for the start it had; moved since, and that start has come.
    expect(due(event('1', { startAt: h(1) }), h(1.5), old)).toBe(true);
  });

  it('not twice within 45 minutes, after the start either', () => {
    const state = {
      lastReadAt: h(0.1),
      finished: false,
      going: new Set<string>(),
    };
    expect(due(event('1'), h(0.2), state)).toBe(false);
    expect(due(event('1'), h(1), state)).toBe(true);
  });

  it('not twice within 45 minutes, and never a cancelled event', () => {
    expect(
      due(event('1'), h(-20), {
        lastReadAt: h(-20.5),
        finished: false,
        going: new Set<string>(),
      }),
    ).toBe(false);
    expect(due(event('1', { status: 'CANCELLED' }), h(-20))).toBe(false);
  });

  it('the longest unread first', () => {
    const order = dueForRead(
      [event('1'), event('2'), event('3')],
      new Map([
        [
          '1',
          { lastReadAt: h(-22), finished: false, going: new Set<string>() },
        ],
        [
          '2',
          { lastReadAt: h(-24), finished: false, going: new Set<string>() },
        ],
      ]),
      NOW,
    );
    expect(order.map((o) => o.eventId)).toEqual(['3', '2', '1']);
  });
});

const list = (overrides: Partial<RsvpList> = {}): RsvpList => ({
  status: 'ACTIVE',
  startAt: START,
  going: new Set(['1001', '1002']),
  waiting: new Set(),
  complete: true,
  ...overrides,
});

const http = (status: number) =>
  new ClientError({ status } as ClientError['response'], { query: '' });

function harness(options: {
  enabled?: () => Promise<boolean>;
  /** The answer to the nth read (from 0) of an event's list. */
  lists?: (eventId: string, nth: number) => RsvpList;
  requestsEach?: number;
  now?: () => Date;
  /** Who was going at the last good read of any event. */
  before?: string[];
  /** Watched, begun, and in none of the audit's listings. */
  unseen?: string[];
}) {
  const saved: GoingRead[] = [];
  const store = {
    watched: vi.fn(async (ids: readonly string[]) => {
      const states = new Map<string, WatchState>();
      if (options.before) {
        for (const id of ids) {
          states.set(id, {
            lastReadAt: h(-21),
            finished: false,
            going: new Set(options.before),
          });
        }
      }
      return states;
    }),
    save: vi.fn(async (r: GoingRead) => {
      saved.push(r);
      return { dropOuts: 0 };
    }),
    unseen: vi.fn(async (_now: Date) => options.unseen ?? []),
    forget: vi.fn(async (_id: string) => undefined),
    forgetGone: vi.fn(async () => 0),
    prune: vi.fn(async () => undefined),
  } satisfies DropOutStore;
  const { reader } = fakeReader([]);
  const reads = new Map<string, number>();
  reader.listRsvps.mockImplementation(async (id, onRequest) => {
    for (let i = 0; i < (options.requestsEach ?? 1); i += 1) {
      onRequest();
    }
    const nth = reads.get(id) ?? 0;
    reads.set(id, nth + 1);
    return (options.lists ?? (() => list()))(id, nth);
  });
  const credentialCalls = vi.fn();
  const readMeetup: ReadMeetup = (fn) => {
    credentialCalls();
    return fn(reader);
  };
  const deps = {
    now: options.now ?? (() => NOW),
    readMeetup,
    dropOuts: {
      enabled: options.enabled ?? (async () => true),
      store: vi.fn(async () => store),
    },
  };
  return { deps, store, reader, saved, credentialCalls };
}

describe('trackDropOuts', () => {
  it.each([
    ['Off', async () => false],
    [
      'unreadable',
      async () => {
        throw new Error('no database');
      },
    ],
  ])(
    'with the flag %s, reads nothing and stores nothing',
    async (_what, enabled) => {
      const { deps, credentialCalls } = harness({ enabled });
      await trackDropOuts(deps, [event('1')]);
      expect(credentialCalls).not.toHaveBeenCalled();
      expect(deps.dropOuts.store).not.toHaveBeenCalled();
    },
  );

  it('asks Meetup nothing when no event is near', async () => {
    const { deps, credentialCalls } = harness({ now: () => h(-100) });
    await trackDropOuts(deps, [event('1')]);
    expect(credentialCalls).not.toHaveBeenCalled();
  });

  it('saves a good list', async () => {
    const { deps, saved } = harness({});
    await trackDropOuts(deps, [event('1')]);
    expect(saved).toEqual([
      {
        eventId: '1',
        startAt: START,
        from: NOW,
        to: NOW,
        going: new Set(['1001', '1002']),
        waiting: new Set(),
        readTwice: false,
      },
    ]);
  });

  it.each([
    ['an incomplete list', list({ complete: false }), {}],
    ['a cancelled event', list({ status: 'CANCELLED' }), {}],
    ['fewer going than the listing said', list(), { rsvpYes: 3 }],
    ['a listing without a count', list(), { rsvpYes: null }],
  ])('saves nothing for %s', async (_what, answer, overrides) => {
    const { deps, reader, saved } = harness({ lists: () => answer });
    await trackDropOuts(deps, [event('1', overrides)]);
    expect(reader.listRsvps).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
  });

  it('a failed list leaves the others alone', async () => {
    const { deps, saved } = harness({
      lists: (id) => {
        if (id === '1') {
          throw new Error('page 2 failed');
        }
        return list();
      },
    });
    await trackDropOuts(deps, [event('1'), event('2')]);
    expect(saved.map((r) => r.eventId)).toEqual(['2']);
  });

  it('stops after three failures in a row', async () => {
    const { deps, reader } = harness({
      lists: () => {
        throw new Error('down');
      },
    });
    await trackDropOuts(
      deps,
      ['1', '2', '3', '4', '5'].map((id) => event(id)),
    );
    expect(reader.listRsvps).toHaveBeenCalledTimes(RSVP_FAILURE_LIMIT);
  });

  it('stops at a rate limit and keeps what it had read', async () => {
    const { deps, reader, saved } = harness({
      lists: (id) => {
        if (id === '2') {
          throw http(429);
        }
        return list();
      },
    });
    await trackDropOuts(deps, [event('1'), event('2'), event('3')]);
    expect(reader.listRsvps).toHaveBeenCalledTimes(2);
    expect(saved.map((r) => r.eventId)).toEqual(['1']);
  });

  it('a refused token re-runs the call without reading a list twice', async () => {
    let refused = false;
    const { deps, reader, saved } = harness({
      lists: (id) => {
        if (id === '2' && !refused) {
          refused = true;
          throw http(401);
        }
        return list();
      },
    });
    const readMeetup: ReadMeetup = async (fn) => {
      try {
        return await fn(reader);
      } catch {
        return fn(reader);
      }
    };
    await trackDropOuts({ ...deps, readMeetup }, [event('1'), event('2')]);
    expect(reader.listRsvps.mock.calls.map(([id]) => id)).toEqual([
      '1',
      '2',
      '2',
    ]);
    expect(saved.map((r) => r.eventId)).toEqual(['1', '2']);
  });

  describe('someone missing from the list', () => {
    const BEFORE = ['1001', '1002', '1003'];
    const without3 = () => list();

    it('is read again at once, and gone only when both reads agree', async () => {
      const { deps, reader, saved } = harness({
        before: BEFORE,
        lists: without3,
      });
      await trackDropOuts(deps, [event('1')]);
      expect(reader.listRsvps).toHaveBeenCalledTimes(2);
      expect(saved).toMatchObject([
        { readTwice: true, going: new Set(['1001', '1002']) },
      ]);
    });

    it('on either read is still going', async () => {
      const { deps, saved } = harness({
        before: BEFORE,
        lists: (_id, nth) => {
          if (nth === 0) {
            return list();
          }
          return list({
            going: new Set(['1001', '1003']),
            waiting: new Set(['1002']),
          });
        },
      });
      await trackDropOuts(deps, [event('1')]);
      expect(saved).toMatchObject([
        { going: new Set(['1001', '1002', '1003']), waiting: new Set() },
      ]);
    });

    it.each([
      ['not complete', () => list({ complete: false })],
      [
        'failed',
        () => {
          throw new Error('502');
        },
      ],
    ])('with a second read %s, saves nothing', async (_what, second) => {
      const { deps, saved } = harness({
        before: BEFORE,
        lists: (_id, nth) => [list, second][nth](),
      });
      await trackDropOuts(deps, [event('1')]);
      expect(saved).toEqual([]);
    });

    it('with no request left for the second read, saves nothing', async () => {
      const { deps, reader, saved } = harness({
        before: BEFORE,
        lists: without3,
        requestsEach: RSVP_REQUESTS_PER_RUN,
      });
      await trackDropOuts(deps, [event('1')]);
      expect(reader.listRsvps).toHaveBeenCalledTimes(2);
      expect(saved).toEqual([]);
    });

    it('moved to the waitlist is not missing', async () => {
      const { deps, reader } = harness({
        before: BEFORE,
        lists: () => list({ waiting: new Set(['1003']) }),
      });
      await trackDropOuts(deps, [event('1')]);
      expect(reader.listRsvps).toHaveBeenCalledTimes(1);
    });
  });

  it('forgets an event whose second answer says cancelled', async () => {
    const { deps, store, saved } = harness({
      before: ['1001', '1002', '1003'],
      lists: (_id, nth) => list({ status: nth === 0 ? 'ACTIVE' : 'CANCELLED' }),
    });
    await trackDropOuts(deps, [event('1')]);
    expect(store.forget).toHaveBeenCalledWith('1');
    expect(saved).toEqual([]);
  });

  describe('an event that has begun and is in no listing', () => {
    const begun = (answer: EventObservation | null | Error) => {
      const made = harness({
        unseen: ['1'],
        before: ['1001', '1002'],
        now: () => h(0.5),
      });
      made.reader.getEvent.mockImplementation(async () => {
        if (answer instanceof Error) {
          throw answer;
        }
        return answer;
      });
      return made;
    };

    it.each([
      ['cancelled', event('1', { status: 'CANCELLED' })],
      ['gone', null],
    ])('is asked about once, and forgotten when %s', async (_what, answer) => {
      const { deps, reader, store, saved } = begun(answer);
      await trackDropOuts(deps, []);
      expect(reader.getEvent.mock.calls).toEqual([['1']]);
      expect(store.forget).toHaveBeenCalledWith('1');
      expect(reader.listRsvps).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    });

    it('has its list read when it is on', async () => {
      const { deps, store, saved } = begun(event('1'));
      await trackDropOuts(deps, []);
      expect(store.forget).not.toHaveBeenCalled();
      expect(saved.map((r) => r.eventId)).toEqual(['1']);
    });

    it('with its list read after the start already, and nothing due, is only asked about', async () => {
      const { deps, store, reader, saved } = begun(event('1'));
      store.watched.mockResolvedValue(
        new Map([
          [
            '1',
            { lastReadAt: h(0.4), finished: false, going: new Set(['1001']) },
          ],
        ]),
      );
      await trackDropOuts(deps, []);
      expect(reader.getEvent).toHaveBeenCalledTimes(1);
      expect(saved).toEqual([]);
    });

    it('is left alone without an answer, and the others are still read', async () => {
      const { deps, store, saved } = begun(new Error('502'));
      await trackDropOuts(deps, [event('2')]);
      expect(store.forget).not.toHaveBeenCalled();
      expect(saved.map((r) => r.eventId)).toEqual(['2']);
    });

    it('is not asked about twice when a refused token re-runs the call', async () => {
      const { deps, reader } = harness({
        unseen: ['1', '2'],
        now: () => h(0.5),
      });
      reader.getEvent
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(http(401))
        .mockResolvedValue(null);
      const readMeetup: ReadMeetup = async (fn) => {
        try {
          return await fn(reader);
        } catch {
          return fn(reader);
        }
      };
      await trackDropOuts({ ...deps, readMeetup }, []);
      expect(reader.getEvent.mock.calls).toEqual([['1'], ['2'], ['2']]);
    });

    it('counts toward the request cap', async () => {
      const { deps, reader, store } = harness({
        unseen: Array.from({ length: 60 }, (_, i) => String(i + 1)),
        now: () => h(0.5),
      });
      reader.getEvent.mockResolvedValue(null);
      await trackDropOuts(deps, []);
      expect(reader.getEvent).toHaveBeenCalledTimes(RSVP_REQUESTS_PER_RUN);
      expect(store.forget).toHaveBeenCalledTimes(RSVP_REQUESTS_PER_RUN);
    });
  });

  it('forgets an event whose own answer says cancelled, though the listing did not', async () => {
    const { deps, store, saved } = harness({
      lists: () => list({ status: 'CANCELLED' }),
    });
    await trackDropOuts(deps, [event('1')]);
    expect(store.forget).toHaveBeenCalledWith('1');
    expect(saved).toEqual([]);
  });

  it('reads and saves an event that is PAST already', async () => {
    const { deps, saved } = harness({
      before: ['1001'],
      now: () => h(1),
      lists: () => list({ status: 'PAST' }),
    });
    await trackDropOuts(deps, [event('1', { status: 'PAST' })]);
    expect(saved).toHaveLength(1);
  });

  it('saves each list before reading the next', async () => {
    const { deps, saved } = harness({
      lists: (id) => {
        expect(saved).toHaveLength(Number(id) - 1);
        return list();
      },
    });
    await trackDropOuts(deps, [event('1'), event('2'), event('3')]);
    expect(saved).toHaveLength(3);
  });

  it('one failed save does not lose the others', async () => {
    const { deps, store, saved } = harness({});
    store.save.mockRejectedValueOnce(new Error('disk'));
    await trackDropOuts(deps, [event('1'), event('2'), event('3')]);
    expect(saved.map((r) => r.eventId)).toEqual(['2', '3']);
  });

  it('never makes more requests than the cap', async () => {
    const onRequest = vi.fn();
    const { deps, reader, saved } = harness({});
    reader.listRsvps.mockImplementation(async (_id, before) => {
      for (let i = 0; i < 3; i += 1) {
        before();
        onRequest();
      }
      return list();
    });
    await trackDropOuts(
      deps,
      Array.from({ length: 60 }, (_, i) => event(String(i + 1))),
    );
    expect(onRequest).toHaveBeenCalledTimes(RSVP_REQUESTS_PER_RUN);
    expect(saved).toHaveLength(Math.floor(RSVP_REQUESTS_PER_RUN / 3));
  });

  it('makes no request once two minutes have passed', async () => {
    let at = NOW.getTime();
    const { deps, saved } = harness({
      now: () => new Date(at),
      lists: () => {
        at += RSVP_READ_MAX_MS / 2;
        return list();
      },
    });
    await trackDropOuts(deps, [event('1'), event('2'), event('3')]);
    expect(saved.map((r) => r.eventId)).toEqual(['1', '2']);
  });

  it('a good read starts the count of failures again', async () => {
    const { deps, reader } = harness({
      lists: (id) => {
        if (id !== '3') {
          throw new Error('down');
        }
        return list();
      },
    });
    await trackDropOuts(
      deps,
      ['1', '2', '3', '4', '5'].map((id) => event(id)),
    );
    expect(reader.listRsvps).toHaveBeenCalledTimes(5);
  });

  it('logs no error text and nobody’s id', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      lines.push(args.join(' '));
    });
    const secret = () => new Error('member 1001 Sample Person');
    const { deps, store } = harness({
      lists: (id) => {
        if (id === '1') {
          throw secret();
        }
        return list();
      },
    });
    store.save.mockRejectedValueOnce(secret());
    store.prune.mockRejectedValueOnce(secret());
    await trackDropOuts(deps, [event('1'), event('2'), event('3')]);
    await pruneDropOuts(deps);
    store.watched.mockRejectedValueOnce(secret());
    await trackDropOuts(deps, [event('1')]);
    deps.dropOuts.enabled = () => Promise.reject(secret());
    await trackDropOuts(deps, [event('1')]);
    vi.restoreAllMocks();
    const logged = lines.join('\n');
    expect(logged).toContain('Drop-out');
    expect(logged).not.toMatch(/1001|1002|Sample Person/);
  });

  it('stops when the identity digest’s hour begins between two lists', async () => {
    let now = new Date('2030-01-09T17:59:30Z');
    const { deps, saved } = harness({
      now: () => now,
      lists: () => {
        now = new Date('2030-01-09T18:00:00Z');
        return list();
      },
    });
    await trackDropOuts(deps, [event('1'), event('2')]);
    expect(saved.map((r) => r.eventId)).toEqual(['1']);
  });

  it('reads nothing in the identity digest’s hour', async () => {
    const now = new Date('2030-01-09T18:30:00Z');
    const { deps, reader } = harness({ now: () => now });
    await trackDropOuts(deps, [event('1')]);
    expect(reader.listRsvps).not.toHaveBeenCalled();
  });
});

describe('dropOutTrackingEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is the stored stage of its own flag: anything but Off', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://drop-outs.invalid/none');
    const get = vi.fn(async (_key: string) => ({ stage: 'off' }));
    vi.spyOn(PostgresFeatureFlagRepository, 'instance').mockResolvedValue({
      get,
    } as unknown as PostgresFeatureFlagRepository);
    expect(await dropOutTrackingEnabled()).toBe(false);
    get.mockResolvedValue({ stage: 'leadership' });
    expect(await dropOutTrackingEnabled()).toBe(true);
    expect(get).toHaveBeenCalledWith('drop-out-tracking');
    vi.stubEnv('DATABASE_URL', '');
    expect(await dropOutTrackingEnabled()).toBe(false);
  });
});

describe('in the audit run', () => {
  const setup = (enabled: boolean) => {
    const h1 = harness({ enabled: async () => enabled });
    const { reader, readMeetup } = fakeReader([event('1')]);
    reader.listRsvps.mockImplementation(async () => list());
    const made = fakeDeps({
      now: () => NOW,
      readMeetup,
      dropOuts: h1.deps.dropOuts,
    });
    return { ...made, reader, dropOuts: h1 };
  };

  it('Off: the run asks Meetup what it did before, and only the age prune touches the store', async () => {
    const { deps, reader, dropOuts } = setup(false);
    expect(await runEventAudit(deps, 'job')).toMatchObject({ ok: true });
    expect(reader.listEvents).toHaveBeenCalledTimes(1);
    expect(reader.listRsvps).not.toHaveBeenCalled();
    expect(dropOuts.store.save).not.toHaveBeenCalled();
    expect(dropOuts.store.prune).toHaveBeenCalledTimes(1);
    // Cancelled while Off: its rows go all the same.
    expect(dropOuts.store.forgetGone).toHaveBeenCalledTimes(1);
  });

  it('cleans up when the audit itself failed', async () => {
    const { deps, dropOuts } = setup(true);
    deps.readMeetup = () => Promise.reject(new Error('login refused'));
    expect(await runEventAudit(deps, 'job')).toMatchObject({ ok: false });
    expect(dropOuts.store.forgetGone).toHaveBeenCalledTimes(1);
    expect(dropOuts.store.prune).toHaveBeenCalledTimes(1);
    expect(dropOuts.saved).toEqual([]);
  });

  it('is the last thing the run does', async () => {
    const { deps, store, dropOuts } = setup(true);
    dropOuts.store.watched.mockImplementation(async () => {
      expect(store.pruned).toHaveLength(1);
      return new Map<string, WatchState>();
    });
    await runEventAudit(deps, 'job');
    expect(dropOuts.saved).toHaveLength(1);
  });

  it('on: the lists are read after the snapshots are saved, and a failure is not the audit’s', async () => {
    const on = setup(true);
    await runEventAudit(on.deps, 'job');
    expect(on.dropOuts.saved).toHaveLength(1);

    const broken = setup(true);
    broken.dropOuts.store.save.mockRejectedValue(new Error('disk'));
    broken.dropOuts.store.prune.mockRejectedValue(new Error('disk'));
    expect(await runEventAudit(broken.deps, 'job')).toMatchObject({ ok: true });
    expect(broken.store.runs).toMatchObject([{ outcome: 'saved' }]);
    expect(broken.alerts).toEqual([]);
  });
});

it('pruneDropOuts never throws', async () => {
  const { deps, store } = harness({});
  store.prune.mockRejectedValue(new Error('disk'));
  await expect(pruneDropOuts(deps)).resolves.toBeUndefined();
  store.forgetGone.mockRejectedValue(new Error('disk'));
  store.prune.mockClear();
  await pruneDropOuts(deps);
  // One failing does not stop the other.
  expect(store.prune).toHaveBeenCalledTimes(1);
});
