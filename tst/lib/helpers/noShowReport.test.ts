import dayjs from 'dayjs';
import { describe, expect, it } from 'vitest';

import {
  BaseUserInfo,
  EventSummary,
} from '../../../src/lib/client/meetup/types.js';
import {
  actByDate,
  buildNoShowCases,
  classifyNoShowCount,
  countableNoShows,
  paymentNote,
  recommendedSuspensionDays,
  suspensionHistory,
  tallyNoShows,
  upcomingEvents,
} from '../../../src/lib/helpers/noShowReport.js';
import { SuspensionRecord } from '../../../src/lib/repositories/types.js';

function member(id: string, name = `Member ${id}`): BaseUserInfo {
  return {
    id,
    name,
    gender: 'NONE',
    memberUrl: `https://meetup.com/members/${id}`,
  };
}

let nextId = 0;
function event(dateTime: string, title = 'Event'): EventSummary {
  nextId += 1;
  return {
    id: `e${nextId}`,
    title,
    dateTime,
    eventUrl: `https://meetup.com/e${nextId}`,
  };
}

function suspension(memberId: string, day: string): SuspensionRecord {
  return {
    id: 1,
    memberId,
    memberName: null,
    suspendedAt: new Date(`${day}T00:00:00Z`),
    durationDays: 30,
    notes: null,
    createdAt: new Date(),
  };
}

// 2026-09-28, mid-afternoon in Seattle.
const now = dayjs('2026-09-28T22:00:00Z');

describe('classifyNoShowCount', () => {
  it('warns at exactly one and suspends at two or more', () => {
    expect(classifyNoShowCount(1)).toBe('warning');
    expect(classifyNoShowCount(2)).toBe('suspension');
    expect(classifyNoShowCount(5)).toBe('suspension');
  });

  it('refuses a count below one rather than warning someone with no no-shows', () => {
    expect(() => classifyNoShowCount(0)).toThrow(RangeError);
    expect(() => classifyNoShowCount(-1)).toThrow(RangeError);
  });
});

describe('recommendedSuspensionDays', () => {
  it('starts at 30 and doubles per prior suspension', () => {
    expect(recommendedSuspensionDays(0)).toBe(30);
    expect(recommendedSuspensionDays(1)).toBe(60);
    expect(recommendedSuspensionDays(3)).toBe(240);
  });
});

describe('suspensionHistory', () => {
  it('counts every record and finds the most recent suspension day', () => {
    expect(
      suspensionHistory([
        suspension('1', '2026-02-01'),
        suspension('1', '2026-06-15'),
      ]),
    ).toEqual({ priorCount: 2, lastSuspendedDay: '2026-06-15' });
  });

  it('has no last suspension for a member never suspended', () => {
    expect(suspensionHistory([])).toEqual({ priorCount: 0 });
  });
});

describe('countableNoShows', () => {
  it('counts only the last 12 months, measured back from today', () => {
    const tooOld = event('2025-09-27T18:00:00-07:00');
    const justInside = event('2025-09-29T18:00:00-07:00');
    const recent = event('2026-09-12T18:00:00-07:00');

    const { counted, since } = countableNoShows(
      [recent, tooOld, justInside],
      { priorCount: 0 },
      now,
    );

    expect(counted.map((e) => e.id)).toEqual([justInside.id, recent.id]);
    expect(since).toEqual({ day: '2025-09-28', reason: 'twelve-months' });
  });

  it('counts only no-shows after the most recent suspension', () => {
    const before = event('2026-06-01T18:00:00-07:00');
    const after = event('2026-08-01T18:00:00-07:00');

    const { counted, since } = countableNoShows(
      [before, after],
      { priorCount: 1, lastSuspendedDay: '2026-07-01' },
      now,
    );

    expect(counted.map((e) => e.id)).toEqual([after.id]);
    expect(since).toEqual({ day: '2026-07-01', reason: 'last-suspension' });
  });

  it('compares Seattle calendar days, not UTC days', () => {
    // 7pm Sept 10 in Seattle is already Sept 11 in UTC. A suspension dated
    // Sept 10 must still cover that evening's no-show.
    const suspensionEvening = event('2026-09-10T19:00:00-07:00');
    const dayAfter = event('2026-09-11T19:00:00-07:00');

    const { counted } = countableNoShows(
      [suspensionEvening, dayAfter],
      { priorCount: 1, lastSuspendedDay: '2026-09-10' },
      now,
    );

    expect(counted.map((e) => e.id)).toEqual([dayAfter.id]);
  });

  it('does not count anything dated after today', () => {
    const tomorrow = event('2026-09-29T18:00:00-07:00');
    const { counted } = countableNoShows([tomorrow], { priorCount: 0 }, now);
    expect(counted).toEqual([]);
  });

  it('ignores the same event reported twice', () => {
    const e = event('2026-09-12T18:00:00-07:00');
    const { counted } = countableNoShows([e, { ...e }], { priorCount: 0 }, now);
    expect(counted).toHaveLength(1);
  });
});

describe('buildNoShowCases', () => {
  const sept = (day: number) =>
    event(`2026-09-${String(day).padStart(2, '0')}T18:00:00-07:00`);

  function build({
    monthNoShows,
    memberNoShows,
    records = [],
  }: {
    monthNoShows: EventSummary[];
    memberNoShows: EventSummary[] | undefined;
    records?: SuspensionRecord[];
  }) {
    const alice = member('1', 'Alice');
    return buildNoShowCases({
      monthTally: new Map([['1', { member: alice, events: monthNoShows }]]),
      noShowsByMember: new Map([['1', memberNoShows]]),
      historyByMember: new Map([['1', suspensionHistory(records)]]),
      now,
    });
  }

  it('suspends at two countable no-shows, doubled per prior suspension', () => {
    const [a, b] = [sept(5), sept(12)];
    const result = build({
      monthNoShows: [a, b],
      memberNoShows: [a, b],
      records: [suspension('1', '2025-01-10')],
    });

    expect(result.cases).toEqual([
      expect.objectContaining({
        classification: 'suspension',
        priorSuspensions: 1,
        recommendedDays: 60,
      }),
    ]);
    expect(result.cases[0].counted.map((e) => e.id)).toEqual([a.id, b.id]);
  });

  it('does not re-suspend for the no-shows that led to the last suspension', () => {
    const [a, b] = [sept(5), sept(12)];
    const result = build({
      monthNoShows: [a, b],
      memberNoShows: [a, b],
      records: [suspension('1', '2026-09-20')],
    });

    expect(result.cases).toEqual([]);
    expect(result.cleared).toEqual([
      expect.objectContaining({ lastSuspendedDay: '2026-09-20' }),
    ]);
  });

  it("keeps a cleared member's month no-shows, once each and oldest first", () => {
    const [a, b] = [sept(5), sept(12)];
    const result = build({
      monthNoShows: [b, a, b],
      memberNoShows: [a, b],
      records: [suspension('1', '2026-09-20')],
    });

    expect(result.cleared[0].events?.map((e) => e.id)).toEqual([a.id, b.id]);
  });

  it('warns, not suspends, for one no-show after a suspension', () => {
    const [old, fresh] = [sept(1), sept(25)];
    const result = build({
      monthNoShows: [old, fresh],
      memberNoShows: [old, fresh],
      records: [suspension('1', '2026-09-10')],
    });

    expect(result.cases.map((c) => c.classification)).toEqual(['warning']);
    expect(result.cases[0].counted.map((e) => e.id)).toEqual([fresh.id]);
  });

  it("counts a month no-show missing from the member's own RSVP list", () => {
    const [a, b] = [sept(5), sept(12)];
    const result = build({ monthNoShows: [a, b], memberNoShows: [a] });

    expect(result.cases[0].classification).toBe('suspension');
  });

  it('lists members who have left the group without classifying them', () => {
    const result = build({ monthNoShows: [sept(5)], memberNoShows: undefined });

    expect(result.cases).toEqual([]);
    expect(result.departed.map((m) => m.id)).toEqual(['1']);
  });
});

describe('actByDate', () => {
  it('is three Seattle calendar days before the next event', () => {
    // 8pm Oct 9 in Seattle is Oct 10 in UTC; act by Oct 6, not Oct 7.
    const { actBy, actNow } = actByDate(
      '2026-10-10T03:00:00Z',
      dayjs('2026-10-01T18:00:00Z'),
    );
    expect(actBy).toBe('2026-10-06');
    expect(actNow).toBe(false);
  });

  it('flags act-now when the act-by day is today or past', () => {
    expect(
      actByDate('2026-10-05T18:00:00Z', dayjs('2026-10-02T18:00:00Z')).actNow,
    ).toBe(true);
  });
});

describe('upcomingEvents', () => {
  it('keeps every event still ahead, earliest first', () => {
    const past = event('2026-09-27T18:00:00-07:00');
    const later = event('2026-11-01T18:00:00-07:00');
    const sooner = event('2026-10-03T18:00:00-07:00');
    const middle = event('2026-10-17T10:00:00-07:00');
    expect(
      upcomingEvents([later, past, sooner, middle], now).map((e) => e.id),
    ).toEqual([sooner.id, middle.id, later.id]);
  });

  it('is empty with nothing upcoming', () => {
    expect(upcomingEvents([], now)).toEqual([]);
  });
});

describe('paymentNote', () => {
  const upcoming = (extra: Partial<EventSummary>) => ({
    ...event('2026-10-30T19:00:00-07:00'),
    ...extra,
  });

  it('names the fee Meetup lists for the event', () => {
    expect(
      paymentNote(upcoming({ feeSettings: { amount: 25, currency: 'USD' } })),
    ).toBe('$25 event fee');
    expect(
      paymentNote(upcoming({ feeSettings: { amount: 12.5, currency: 'USD' } })),
    ).toBe('$12.50 event fee');
    expect(
      paymentNote(upcoming({ feeSettings: { amount: 20, currency: 'CAD' } })),
    ).toBe('20 CAD event fee');
  });

  it.each([
    'Please pay the host $10 at the door.',
    'Venmo @host before Friday',
    'Tickets are PAID in advance',
    'This is a prepaid dinner',
    'Payment covers lanes and shoes',
    '$15 at the door',
    'Bring $ 5 for the raffle',
    'Parking is free. Dinner is $15 at the door.',
    'Parking is $10; dinner is $15 at the door',
    'Parking is $10 at the lot\nVenmo the host for your ticket',
    'Zelle the host',
    'Send it by CashApp',
    'Cash App works too',
    'Venmoing the host is easiest',
    // A known false positive, accepted: a marked free event costs a second
    // look, an unmarked paid one could cost a member their money.
    'Free event, no need to pay',
  ])('flags a description that mentions payment: %s', (description) => {
    expect(paymentNote(upcoming({ feeSettings: null, description }))).toBe(
      'description mentions payment',
    );
  });

  it('reads a fee amount that arrives as a string, and survives a bad one', () => {
    const fee = (amount: string) =>
      upcoming({ feeSettings: { amount, currency: 'USD' } });
    expect(paymentNote(fee('25'))).toBe('$25 event fee');
    expect(paymentNote(fee('12.5'))).toBe('$12.50 event fee');
    expect(paymentNote(fee('0'))).toBeUndefined();
    expect(paymentNote(fee('free'))).toBeUndefined();
    expect(paymentNote(fee('Infinity'))).toBeUndefined();
    expect(paymentNote({ ...fee('free'), description: 'Venmo the host' })).toBe(
      'description mentions payment',
    );
  });

  it('prefers the Meetup fee over a description mention', () => {
    expect(
      paymentNote(
        upcoming({
          feeSettings: { amount: 25, currency: 'USD' },
          description: 'Pay on Meetup',
        }),
      ),
    ).toBe('$25 event fee');
  });

  it.each([
    {},
    { feeSettings: null },
    { feeSettings: { amount: 0, currency: 'USD' } },
    { feeSettings: null, description: 'A free walk around Green Lake.' },
    { description: 'Unpaid volunteers run this; bring a papaya.' },
    { description: 'Bring cash, apparently the cafe takes no cards.' },
    { description: 'Parking is $10 at the lot.' },
    { description: 'You will need to pay $8 for PARKING in the garage!' },
    { description: 'Free hike.\nStreet parking: about $3; bring water.' },
  ])('is undefined for an event with no sign of payment: %j', (extra) => {
    expect(paymentNote(upcoming(extra))).toBeUndefined();
  });
});

describe('tallyNoShows', () => {
  it('accumulates events per member across events', () => {
    const alice = member('1');
    const bob = member('2');
    const e1 = event('2026-09-05T18:00:00-07:00');
    const e2 = event('2026-09-06T18:00:00-07:00');
    const tally = tallyNoShows([
      { event: e1, rsvps: [{ member: alice }, { member: bob }] },
      { event: e2, rsvps: [{ member: alice }] },
    ]);
    expect(tally.get('1')?.events).toHaveLength(2);
    expect(tally.get('2')?.events).toHaveLength(1);
  });
});
