import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BAN_EVENTS_AFTER,
  BAN_EVENTS_FAILED_MS,
  BAN_EVENTS_FEES_MS,
  BAN_EVENTS_READ,
  BAN_EVENTS_STEP,
  BanEventsDeps,
  readBanEvents,
  rememberFailure,
} from '../../../src/lib/bans/events.js';
import type { HostEvent } from '../../../src/lib/hosts/hostEvents.js';
import type {
  EventFee,
  FeePayment,
} from '../../../src/lib/repositories/postgresEventFeeRepository.js';

const WREN = '9001';
const ROWAN = '9002';

const event = (
  id: string,
  dateTime: string,
  hosts: [string, string][],
): HostEvent => ({
  id,
  title: `Sample event ${id}`,
  dateTime,
  eventUrl: `https://www.meetup.com/sample/events/${id}/`,
  type: 'other' as HostEvent['type'],
  counted: true,
  hosts: hosts.map(([hostId, name]) => ({ id: hostId, name })),
});

const fee = (meetupEventId: string, over: Partial<EventFee> = {}) =>
  ({
    id: `f${meetupEventId}`,
    meetupEventId,
    hostMemberId: WREN,
    amountCents: 1500,
    state: 'active',
    ...over,
  }) as EventFee;
const payment = (
  meetupMemberId: string,
  state: FeePayment['state'],
  amountCents: number | null = 1500,
) => ({ meetupMemberId, state, amountCents }) as FeePayment;

const LIVE = [
  event('30', '2027-01-15T18:30:00-08:00', [[WREN, 'Sample Wren']]),
  event('10', '2027-01-09T19:00:00-08:00', [
    [ROWAN, 'Sample Rowan'],
    [WREN, 'Sample Wren'],
  ]),
  event('20', '2027-01-10T19:00:00-08:00', [[ROWAN, 'Sample Rowan']]),
];

function setup(over: Partial<BanEventsDeps> = {}) {
  const fees = {
    feesForEvents: vi.fn(async (_ids: readonly string[]) => [fee('30')]),
    paymentsOf: vi.fn(async (_id: string) => [
      payment('1', 'paid'),
      payment('2', 'paid', 3000),
      payment('3', 'says_paid'),
      payment('4', 'unpaid', null),
      payment('5', 'refunded'),
    ]),
  };
  const deps = {
    now: () => new Date('2026-12-25T18:00:00Z'),
    live: vi.fn(async () => LIVE),
    copy: vi.fn(async (_ids: string[], _since: Date) => undefined),
    linkedMeetupId: vi.fn(async (_id: string) => WREN),
    feesOn: vi.fn(async () => true),
    fees: vi.fn(async () => fees),
    names: vi.fn(
      async (_ids: string[]) =>
        new Map([
          ['1', 'Sample Bao'],
          [ROWAN, 'Sample Rowan'],
        ]),
    ),
    ...over,
  } satisfies BanEventsDeps;
  return { deps, fees };
}
const read = (deps: BanEventsDeps) =>
  readBanEvents(deps, { meetupIds: [WREN], discordIds: [] });
const down = () => Promise.reject(new Error('down'));
const never = <T>() => new Promise<T>(() => undefined);

describe('the events someone hosts, before a ban', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists every event they host or co-host, soonest first, with the other hosts', async () => {
    const { deps } = setup({ feesOn: async () => false });
    expect(await read(deps)).toEqual({
      known: true,
      feesKnown: true,
      name: 'Sample Wren',
      events: [
        expect.objectContaining({ id: '10', otherHosts: ['Sample Rowan'] }),
        expect.objectContaining({ id: '30', otherHosts: [] }),
      ],
    });
    expect(deps.copy).not.toHaveBeenCalled();
    expect(deps.fees).not.toHaveBeenCalled();
  });

  it('names who paid, and only counts who says they paid', async () => {
    const { deps, fees } = setup();
    const found = await read(deps);
    expect(found.known && found.events[1].fee).toEqual({
      amountCents: 1500,
      own: true,
      paid: [
        { id: '1', name: 'Sample Bao' },
        { id: '2', name: '' },
      ],
      paidCents: 4500,
      saysPaid: 1,
    });
    expect(found.known && found.events[0].fee).toBeUndefined();
    expect(fees.feesForEvents).toHaveBeenCalledWith(
      ['10', '30'],
      BAN_EVENTS_READ,
    );
  });

  it("reads nobody's payments for a fee another host set", async () => {
    const { deps, fees } = setup();
    fees.feesForEvents.mockResolvedValue([fee('10', { hostMemberId: ROWAN })]);
    const found = await read(deps);
    expect(found.known && found.events[0].fee).toMatchObject({
      own: false,
      paid: [],
      saysPaid: 0,
    });
    expect(fees.paymentsOf).not.toHaveBeenCalled();
  });

  it('a removed fee shows only when somebody paid it', async () => {
    const { deps, fees } = setup();
    fees.feesForEvents.mockResolvedValue([fee('30', { state: 'removed' })]);
    const paid = await read(deps);
    expect(paid.known && paid.events[1].fee?.paid).toHaveLength(2);
    fees.paymentsOf.mockResolvedValue([payment('4', 'unpaid', null)]);
    const none = await read(deps);
    expect(none.known && none.events[1].fee).toBeUndefined();
  });

  it('someone with no event: no fee is looked up', async () => {
    const { deps } = setup({ live: async () => [LIVE[2]] });
    expect(await read(deps)).toEqual({
      known: true,
      feesKnown: true,
      events: [],
    });
    expect(deps.feesOn).not.toHaveBeenCalled();
  });

  it('a Discord account is looked up through its link; without one there is no event', async () => {
    const { deps } = setup();
    const byDiscord = { meetupIds: [], discordIds: ['223456789012345678'] };
    const found = await readBanEvents(deps, byDiscord);
    expect(found.known && found.events).toHaveLength(2);
    const unlinked = setup({ linkedMeetupId: async () => undefined });
    expect(await readBanEvents(unlinked.deps, byDiscord)).toMatchObject({
      known: true,
      events: [],
    });
    expect(unlinked.deps.live).not.toHaveBeenCalled();
    const broken = setup({ linkedMeetupId: down });
    expect(await readBanEvents(broken.deps, byDiscord)).toEqual({
      known: false,
    });
  });

  it('Meetup down: the daily copy, with its day', async () => {
    const at = new Date('2026-12-24T18:00:00Z');
    const { deps } = setup({
      live: down,
      feesOn: async () => false,
      copy: async () => ({
        at,
        events: [
          {
            id: '10',
            title: 'Sample event 10',
            dateTime: '2027-01-10T03:00:00.000Z',
            eventUrl: 'https://www.meetup.com/sample/events/10/',
            hostIds: [WREN, ROWAN, '9003'],
          },
        ],
      }),
    });
    const found = await read(deps);
    expect(found).toMatchObject({ known: true, copiedAt: at });
    expect(found.known && found.events[0].otherHosts).toEqual([
      'Sample Rowan',
      '',
    ]);
  });

  it('an empty copy is not an answer: a newer event would not be in it', async () => {
    const { deps } = setup({
      live: down,
      copy: async () => ({ at: new Date(), events: [] }),
    });
    expect(await read(deps)).toEqual({ known: false });
  });

  it('everything hanging: an answer in time, never a rejection', async () => {
    const { deps } = setup({ live: never, copy: never });
    let found: unknown;
    void read(deps).then((answer) => {
      found = answer;
    });
    // Side by side: no longer than Meetup alone is given.
    await vi.advanceTimersByTimeAsync(BAN_EVENTS_STEP.liveMs);
    expect(found).toEqual({ known: false });
  });

  it.each([
    ['the switch', { feesOn: down }],
    ['the store', { fees: down }],
    ['a store that hangs', { fees: never }],
  ] as [string, Partial<BanEventsDeps>][])(
    '%s cannot be read: the events show and the fee is unknown',
    async (_what, over) => {
      const { deps } = setup(over);
      const pending = read(deps);
      await vi.advanceTimersByTimeAsync(BAN_EVENTS_FEES_MS);
      const found = await pending;
      expect(found).toMatchObject({ known: true, feesKnown: false });
      expect(found.known && found.events.map((e) => e.fee)).toEqual([
        undefined,
        undefined,
      ]);
    },
  );

  it('names that cannot be read are left blank, and the payments still count', async () => {
    const { deps } = setup({ names: down });
    const found = await read(deps);
    expect(found.known && found.events[1].fee?.paid).toEqual([
      { id: '1', name: '' },
      { id: '2', name: '' },
    ]);
  });

  it('a payment for several people with no stored amount counts each of them', async () => {
    const { deps, fees } = setup();
    fees.paymentsOf.mockResolvedValue([
      { ...payment('1', 'paid', null), people: 3 },
      { ...payment('2', 'paid', 2000), people: 2 },
    ]);
    const found = await read(deps);
    expect(found.known && found.events[1].fee?.paidCents).toBe(6500);
  });

  const COPIED = {
    at: new Date('2026-12-24T18:00:00Z'),
    events: [
      {
        id: '30',
        title: 'Sample event 30',
        dateTime: '2027-01-16T02:30:00.000Z',
        eventUrl: 'https://www.meetup.com/sample/events/30/',
        hostIds: [WREN],
      },
    ],
  };

  it('Meetup hanging: the copy and its fees are ready when Meetup is given up on', async () => {
    const slowly =
      <T>(value: T) =>
      () =>
        new Promise<T>((resolve) => {
          setTimeout(() => resolve(value), 900);
        });
    const { deps, fees } = setup({ live: never, copy: slowly(COPIED) });
    fees.feesForEvents.mockImplementation(slowly([fee('30')]));
    let found: unknown;
    void read(deps).then((answer) => {
      found = answer;
    });
    await vi.advanceTimersByTimeAsync(BAN_EVENTS_STEP.liveMs);
    expect(found).toMatchObject({
      known: true,
      feesKnown: true,
      events: [{ id: '30', fee: { paidCents: 4500 } }],
    });
  });

  it('Meetup answering at once: the copy is never read', async () => {
    const { deps } = setup();
    await read(deps);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deps.copy).not.toHaveBeenCalled();
  });

  it('after a ban is saved Meetup gets less time', async () => {
    const { deps } = setup({ live: never, copy: never });
    const done = vi.fn();
    void readBanEvents(
      deps,
      { meetupIds: [WREN], discordIds: [] },
      BAN_EVENTS_AFTER,
    ).then(done);
    await vi.advanceTimersByTimeAsync(BAN_EVENTS_AFTER.totalMs);
    expect(done).toHaveBeenCalledWith({ known: false });
  });

  describe('an event that has started', () => {
    const NOW = new Date('2027-01-10T05:00:00Z'); // 9 PM on Jan 9
    const started = (id: string, dateTime: string, duration?: string) => ({
      ...event(id, dateTime, [[WREN, 'Sample Wren']]),
      ...(duration !== undefined && { duration }),
    });
    const EVENTS = [
      started('1', '2027-01-09T19:00:00-08:00', 'PT6H'), // to 1 AM
      started('2', '2027-01-09T19:00:00-08:00', 'PT2H'), // over
      started('3', '2027-01-09T18:30:00-08:00'), // three hours: to 9:30 PM
      started('4', '2027-01-09T17:00:00-08:00'), // over
    ];
    const expected = [
      expect.objectContaining({
        id: '3',
        onNow: true,
        endsAt: '2027-01-10T05:30:00.000Z',
      }),
      expect.objectContaining({
        id: '1',
        onNow: true,
        endsAt: '2027-01-10T09:00:00.000Z',
      }),
    ];

    it.each(['Meetup', 'the copy'])(
      'is on now until it ends, from %s',
      async (source) => {
        const { deps } = setup({
          now: () => NOW,
          feesOn: async () => false,
          ...(source === 'Meetup'
            ? { live: async () => EVENTS }
            : {
                live: down,
                copy: async (_ids: string[], since: Date) => {
                  // Early enough for one that has run for days.
                  expect(since.getTime()).toBeLessThan(
                    NOW.getTime() - 13 * 86_400_000,
                  );
                  return {
                    at: NOW,
                    events: EVENTS.map(({ hosts, ...e }) => ({
                      ...e,
                      hostIds: hosts.map((h) => h.id),
                    })),
                  };
                },
              }),
        });
        const found = await read(deps);
        expect(found.known && found.events).toEqual(expected);
      },
    );
  });
});

describe('a failed answer from Meetup', () => {
  const START = 1_000_000;

  it('is remembered for 30 seconds, then Meetup is asked again', async () => {
    let now = START;
    const ask = vi.fn(down);
    const memory = rememberFailure(ask, () => now);
    expect(memory.failed()).toBe(false);
    await expect(memory.read(1_000)).rejects.toThrow('down');
    expect(memory.failed()).toBe(true);
    now += BAN_EVENTS_FAILED_MS - 1;
    await expect(memory.read(1_000)).rejects.toThrow('a moment ago');
    expect(ask).toHaveBeenCalledTimes(1);
    now += 1;
    await expect(memory.read(1_000)).rejects.toThrow('down');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('a late one that still comes is used at once', async () => {
    let answer: (value: string) => void = () => undefined;
    const ask = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    );
    const memory = rememberFailure(ask, () => START);
    await expect(memory.read(5)).rejects.toThrow();
    expect(memory.failed()).toBe(true);
    answer('events');
    await vi.waitFor(() => expect(memory.failed()).toBe(false));
  });
});
