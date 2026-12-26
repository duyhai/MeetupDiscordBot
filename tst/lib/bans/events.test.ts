import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BAN_EVENTS_COPY_MS,
  BAN_EVENTS_FEES_MS,
  BAN_EVENTS_LIVE_MS,
  BAN_EVENTS_READ,
  BanEventsDeps,
  readBanEvents,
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
    live: vi.fn(async () => LIVE),
    copy: vi.fn(async (_ids: string[]) => undefined),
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
    await vi.advanceTimersByTimeAsync(BAN_EVENTS_LIVE_MS + BAN_EVENTS_COPY_MS);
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
});
