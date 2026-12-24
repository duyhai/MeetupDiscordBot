import { ClientError } from 'graphql-request';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DropOut,
  DropOutStore,
  GoingMember,
  GoingRead,
  RSVP_FAILURE_LIMIT,
  RSVP_REQUESTS_PER_RUN,
  WatchState,
  compareGoing,
  dropOutTrackingEnabled,
  dueForRead,
  lateDropOuts,
  pruneDropOuts,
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
});

const compare = (
  previous: GoingMember[],
  next: GoingRead,
  extra: Partial<Parameters<typeof compareGoing>[0]> = {},
) =>
  compareGoing({
    previous,
    lastReadAt: previous[0]?.lastGoingAt ?? null,
    knownStartAt: START,
    movedAt: null,
    read: next,
    ...extra,
  });

describe('compareGoing', () => {
  it('someone going before and not now left between the two reads', () => {
    expect(
      compare(
        [going('1001', h(-20)), going('1002', h(-20))],
        read(-19, ['1002']),
      ),
    ).toEqual({
      going: [going('1002', h(-19))],
      dropOuts: [
        {
          ...going('1001', h(-20)),
          goneBy: h(-19),
          startAt: START,
          eventMoved: false,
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
    ).toEqual({ going: [going('1001', h(-19))], dropOuts: [] });
  });

  it('moved to the waitlist is not leaving, and leaving the waitlist is not dropping out', () => {
    const toWaitlist = compare(
      [going('1001', h(-20)), going('1002', h(-20))],
      read(-19, ['1002'], ['1001']),
    );
    expect(toWaitlist?.dropOuts).toEqual([]);
    // Then off the waitlist: they had no spot any more.
    expect(
      compare(toWaitlist?.going ?? [], read(-18, ['1002']))?.dropOuts,
    ).toEqual([]);
  });

  it('off the waitlist onto the list, then gone: they had a spot, and when they joined is kept', () => {
    const joined = compare(
      [going('1002', h(-20))],
      read(-19, ['1001', '1002']),
    );
    expect(joined?.going).toContainEqual(going('1001', h(-19), h(-20)));
    expect(
      compare(joined?.going ?? [], read(-18, ['1002']))?.dropOuts,
    ).toMatchObject([{ memberId: '1001', joinedAfter: h(-20) }]);
  });

  it('keeps nothing about someone who left before the 2-day line', () => {
    const before = [going('1001', h(-51)), going('1002', h(-51))];
    expect(compare(before, read(-48, ['1002']))?.dropOuts).toEqual([]);
    expect(compare(before, read(-47.9, ['1002']))?.dropOuts).toHaveLength(1);
  });

  it('does not believe an empty list where people were going', () => {
    expect(compare([going('1001', h(-20))], read(-19, []))).toBeUndefined();
  });

  it('a start that changed between the reads marks who left as possibly because of it', () => {
    const next = { ...read(-19, ['1002']), startAt: h(-5) };
    expect(
      compare([going('1001', h(-20)), going('1002', h(-20))], next)?.dropOuts,
    ).toMatchObject([{ memberId: '1001', startAt: START, eventMoved: true }]);
  });

  it('a short-notice move excuses people who were there, not those who joined after it', () => {
    const dropOuts = compare(
      [
        going('1001', h(-20)),
        going('1002', h(-20), h(-31)),
        going('1003', h(-20), h(-29)),
        going('1004', h(-20)),
      ],
      read(-19, ['1004']),
      { movedAt: h(-30) },
    )?.dropOuts;
    expect(dropOuts?.map((d) => [d.memberId, d.eventMoved])).toEqual([
      ['1001', true],
      ['1002', true],
      ['1003', false],
    ]);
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
    eventMoved: false,
    ...more,
  });
  const view = (
    dropOuts: DropOut[],
    startsAt = START,
    goingNow?: ReadonlySet<string>,
  ) =>
    lateDropOuts(
      { watchedSince: h(-52), lastReadAt: h(-1), dropOuts },
      { startsAt, goingNow },
    );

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

  it('an event moved earlier never makes someone late who was not when they left', () => {
    // Left 50 h before the start they knew; the event now starts a day sooner.
    expect(view([drop('1001', -51, -50)], h(-24)).dropOuts).toEqual([]);
  });

  it('leaves out who is on the page’s own fresher list', () => {
    expect(
      view([drop('1001', -20, -19)], START, new Set(['1001'])).dropOuts,
    ).toEqual([]);
  });

  it('tells an event never watched, or watched too late, from nobody leaving', () => {
    expect(view([]).coversWindow).toBe(true);
    expect(
      lateDropOuts(
        { watchedSince: h(-30), lastReadAt: h(-1), dropOuts: [] },
        { startsAt: START },
      ).coversWindow,
    ).toBe(false);
    expect(
      lateDropOuts(
        { watchedSince: null, lastReadAt: null, dropOuts: [] },
        { startsAt: START },
      ),
    ).toEqual({
      watchedSince: null,
      lastReadAt: null,
      coversWindow: false,
      dropOuts: [],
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
    const state = { lastReadAt: h(-0.5), finished: false };
    expect(due(event('1'), h(0.5), state)).toBe(true);
    expect(due(event('1'), h(0.5), { ...state, finished: true })).toBe(false);
    expect(due(event('1'), h(0.5))).toBe(false);
    expect(due(event('1'), h(3), state)).toBe(false);
  });

  it('not twice within 45 minutes, and never a cancelled event', () => {
    expect(
      due(event('1'), h(-20), { lastReadAt: h(-20.5), finished: false }),
    ).toBe(false);
    expect(due(event('1', { status: 'CANCELLED' }), h(-20))).toBe(false);
  });

  it('the longest unread first', () => {
    const order = dueForRead(
      [event('1'), event('2'), event('3')],
      new Map([
        ['1', { lastReadAt: h(-22), finished: false }],
        ['2', { lastReadAt: h(-24), finished: false }],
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
  lists?: (eventId: string) => RsvpList;
  requestsEach?: number;
  now?: Date;
}) {
  const saved: GoingRead[] = [];
  const store = {
    watched: vi.fn(async () => new Map<string, WatchState>()),
    save: vi.fn(async (r: GoingRead) => {
      saved.push(r);
      return { dropOuts: 0 };
    }),
    forgetGone: vi.fn(async () => 0),
    prune: vi.fn(async () => undefined),
  } satisfies DropOutStore;
  const { reader } = fakeReader([]);
  reader.listRsvps.mockImplementation(async (id, onRequest) => {
    for (let i = 0; i < (options.requestsEach ?? 1); i += 1) {
      onRequest();
    }
    return (options.lists ?? (() => list()))(id);
  });
  const credentialCalls = vi.fn();
  const readMeetup: ReadMeetup = (fn) => {
    credentialCalls();
    return fn(reader);
  };
  const deps = {
    now: () => options.now ?? NOW,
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
    const { deps, credentialCalls } = harness({ now: h(-100) });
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

  it('starts no list past the request cap', async () => {
    const { deps, reader } = harness({ requestsEach: 2 });
    await trackDropOuts(
      deps,
      Array.from({ length: 60 }, (_, i) => event(String(i + 1))),
    );
    expect(reader.listRsvps).toHaveBeenCalledTimes(RSVP_REQUESTS_PER_RUN / 2);
  });

  it('reads nothing in the identity digest’s hour', async () => {
    const now = new Date('2030-01-09T18:30:00Z');
    const { deps, reader } = harness({ now });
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
});
