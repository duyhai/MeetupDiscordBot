import { describe, expect, it } from 'vitest';

import {
  AfterEvent,
  afterEvent,
  leftWords,
} from '../../../src/lib/fees/afterEvent.js';
import { buildPaidList } from '../../../src/lib/fees/paidList.js';
import {
  EventRsvpFacts,
  buildEventRsvps,
} from '../../../src/lib/fees/rsvpRead.js';
import type {
  EventFee,
  FeePayment,
} from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { COHOST_ID, sampleFee } from '../../web/host/feeFakes.js';
import {
  PAID_EVENT,
  PAID_PAYMENTS,
  changed,
  payment,
} from '../../web/host/paidListWorld.js';

/** Three days after the event (Fri, Dec 11, 6 PM Pacific). */
const LATER = new Date('2026-12-14T21:00:00Z');
const OVER: EventRsvpFacts = { ...PAID_EVENT, ended: true };
const CANCELLED: EventRsvpFacts = { ...PAID_EVENT, cancelled: true };

function after(
  options: {
    fee?: Partial<EventFee>;
    payments?: FeePayment[];
    event?: EventRsvpFacts | null;
    now?: Date;
  } = {},
): AfterEvent | undefined {
  const fee = sampleFee(options.fee);
  const payments = options.payments ?? PAID_PAYMENTS;
  const facts = options.event === undefined ? OVER : options.event;
  const rsvps = facts === null ? undefined : buildEventRsvps(facts);
  const list = buildPaidList(fee, payments, rsvps);
  return afterEvent({ fee, payments, rsvps, list, now: options.now ?? LATER });
}
const say = (options?: Parameters<typeof after>[0]) => {
  const found = after(options);
  return found && `${found.state}: ${leftWords(found)}`;
};

/** Everyone who was going has paid, and nobody left. */
const SETTLED = PAID_PAYMENTS.filter(
  (p) => p.state === 'paid' && p.meetupMemberId !== '6012',
);
const SETTLED_EVENT: EventRsvpFacts = {
  ...OVER,
  rsvps: OVER.rsvps.filter((r) =>
    SETTLED.some((p) => p.meetupMemberId === r.meetupMemberId),
  ),
};

describe('what is left to settle after an event', () => {
  it('nothing while the event is to come or still on', () => {
    expect(after({ event: PAID_EVENT })).toBeUndefined();
  });

  it('over from its end on, also while Meetup does not say so', () => {
    const endsAt = new Date('2026-12-12T05:00:00Z');
    const at = (now: string, event: Partial<EventRsvpFacts> = {}) =>
      after({ event: { ...PAID_EVENT, endsAt, ...event }, now: new Date(now) });
    expect(at('2026-12-12T04:59:59Z')).toBeUndefined();
    expect(at('2026-12-12T05:00:00Z')).toMatchObject({
      state: 'open',
      cancelled: false,
    });
    // Meetup's own word is enough, before that time too.
    expect(at('2026-12-12T04:00:00Z', { ended: true })?.state).toBe('open');
  });

  it('the words of the approved picture, zero parts left out', () => {
    expect(say()).toBe(
      'open: 2 say they paid, 3 not paid yet, 1 may need a refund',
    );
    expect(
      say({
        payments: PAID_PAYMENTS.filter((p) => p.state === 'says_paid'),
        event: {
          ...OVER,
          rsvps: OVER.rsvps.filter((r) =>
            ['6010', '6011'].includes(r.meetupMemberId),
          ),
        },
      }),
    ).toBe('open: 2 say they paid');
    expect(say({ payments: SETTLED })).toBe('open: 5 not paid yet');
    expect(
      say({ payments: [...SETTLED, PAID_PAYMENTS[10]], event: SETTLED_EVENT }),
    ).toBe('open: 1 may need a refund');
    expect(
      say({
        payments: [...SETTLED, payment('6010', { state: 'says_paid' })],
        event: SETTLED_EVENT,
      }),
    ).toBe('open: 1 says they paid');
  });

  it('cancelled: everyone who paid is to be refunded, a co-host too', () => {
    const paid = PAID_PAYMENTS.filter((p) => p.state === 'paid');
    expect(say({ event: CANCELLED, payments: paid.slice(0, 7) })).toBe(
      'open: Cancelled: 7 people to refund',
    );
    expect(say({ event: CANCELLED, payments: paid.slice(0, 1) })).toBe(
      'open: Cancelled: 1 person to refund',
    );
    expect(say({ event: CANCELLED })).toBe(
      'open: Cancelled: 2 say they paid, 8 people to refund',
    );
    expect(
      say({
        event: CANCELLED,
        payments: [{ ...paid[0], meetupMemberId: COHOST_ID }],
      }),
    ).toBe('open: Cancelled: 1 person to refund');
  });

  it('"No refunds": someone who dropped out keeps nothing open, a cancelled event does', () => {
    const fee = { refundLine: 'none' as const };
    const payments = [...SETTLED, PAID_PAYMENTS[10]];
    expect(after({ fee, payments, event: SETTLED_EVENT })?.state).toBe(
      'settled',
    );
    expect(say({ fee, payments, event: CANCELLED })).toBe(
      'open: Cancelled: 8 people to refund',
    );
  });

  it('a removed fee: whoever paid may need a refund, whatever the refund line', () => {
    const fee = { state: 'removed' as const, refundLine: 'none' as const };
    expect(say({ fee, payments: SETTLED })).toBe('open: 7 may need a refund');
  });

  it('settled once nobody is open; a refund counts as settled, still going or not', () => {
    expect(after({ payments: SETTLED, event: SETTLED_EVENT })?.state).toBe(
      'settled',
    );
    const refunded = SETTLED.map((p) => ({
      ...p,
      state: 'refunded' as const,
      refundedAt: LATER,
    }));
    expect(after({ payments: refunded, event: SETTLED_EVENT })?.state).toBe(
      'settled',
    );
    expect(after({ payments: refunded, event: CANCELLED })?.state).toBe(
      'settled',
    );
  });

  it('Meetup down: the stored counts, no "not paid yet", and never settled', () => {
    // Its start is known; an hour in it may still be on.
    const soon = new Date('2026-12-12T03:00:00Z');
    expect(after({ event: null, now: soon })).toBeUndefined();
    expect(say({ event: null })).toBe('open: 2 say they paid');
    expect(say({ event: null, payments: SETTLED })).toBe(
      'open: Check who paid',
    );
  });

  it('leaves Home 30 days after the event, and the list goes after 90', () => {
    const found = after();
    expect(found?.homeUntil).toEqual(new Date('2027-01-11T02:00:00Z'));
    expect(found?.listUntil).toEqual(new Date('2027-03-12T02:00:00Z'));
    const at = (iso: string) => after({ now: new Date(iso) })?.state;
    expect(at('2027-01-11T01:59:59Z')).toBe('open');
    expect(at('2027-01-11T02:00:00Z')).toBe('off');
  });

  it('taken off Home, it comes back only for someone who says they paid after that, and not past day 30', () => {
    const offHomeAt = new Date('2026-12-13T20:00:00Z');
    expect(after({ fee: { offHomeAt } })?.state).toBe('off');
    const payments = changed('6010', {
      saidAt: new Date('2026-12-13T20:00:01Z'),
    });
    expect(after({ fee: { offHomeAt }, payments })?.state).toBe('open');
    expect(
      after({
        fee: { offHomeAt },
        payments,
        now: new Date('2027-01-12T00:00:00Z'),
      })?.state,
    ).toBe('off');
    // Confirmed since: nobody new is waiting.
    const confirmed = payments.map((p) => {
      return p.meetupMemberId === '6010' ? { ...p, state: 'paid' as const } : p;
    });
    expect(after({ fee: { offHomeAt }, payments: confirmed })?.state).toBe(
      'off',
    );
  });

  it('goes by the day Meetup has now, not the stored one', () => {
    const moved = {
      ...OVER,
      startsAt: new Date('2026-12-13T02:00:00Z'),
    };
    expect(after({ event: moved })?.homeUntil).toEqual(
      new Date('2027-01-12T02:00:00Z'),
    );
  });
});
