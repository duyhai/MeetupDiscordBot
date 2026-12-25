import type { EventRsvpFacts } from '../../../src/lib/fees/rsvpRead.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { eventFacts } from './feeFakes.js';

/** Monday, Dec 7, 2026 at 1 PM, Pacific. */
export const LIST_NOW = new Date('2026-12-07T21:00:00Z');

/** A stored row: opened, unpaid, for one person, unless said otherwise. */
export const payment = (
  meetupMemberId: string,
  over: Partial<FeePayment>,
): FeePayment => ({
  feeId: '1',
  meetupMemberId,
  code: 'K7Q2',
  state: 'unpaid',
  method: null,
  people: 1,
  amountCents: null,
  openedAt: new Date('2026-12-03T20:00:00Z'),
  saidAt: null,
  settledAt: null,
  refundedAt: null,
  version: 0,
  ...over,
});

const paid = (
  id: string,
  code: string,
  method: FeePayment['method'],
  day: string,
  people = 1,
) =>
  payment(id, {
    code,
    state: 'paid',
    method,
    people,
    amountCents: 1500 * people,
    settledAt: new Date(`2026-12-${day}T20:00:00Z`),
  });

/** The people of the approved picture (fees-05, B grouped, v2). All made up. */
export const PAID_PAYMENTS: FeePayment[] = [
  payment('6010', {
    code: 'R5KM',
    state: 'says_paid',
    method: 'venmo',
    amountCents: 1500,
    saidAt: new Date('2026-12-07T18:00:00Z'),
  }),
  payment('6011', {
    code: 'D4XQ',
    state: 'says_paid',
    method: 'zelle',
    amountCents: 1500,
    saidAt: new Date('2026-12-06T20:00:00Z'),
  }),
  payment('6020', { code: 'M7WG' }),
  paid('6001', 'T4MX', 'venmo', '04'),
  paid('6002', 'K7Q2', 'venmo', '04'),
  paid('6003', 'W9RD', 'zelle', '05'),
  paid('6004', 'H3NV', 'paypal', '05'),
  paid('6005', 'P8LC', 'venmo', '06', 2),
  paid('6006', 'Y2FB', 'cash', '06'),
  paid('6007', 'J6TZ', 'venmo', '07'),
  paid('6012', 'N6CJ', 'venmo', '05'),
];

/** Those rows, with one person's changed. */
export const changed = (id: string, over: Partial<FeePayment>): FeePayment[] =>
  PAID_PAYMENTS.map((p) => {
    return p.meetupMemberId === id ? { ...p, ...over } : p;
  });

const rsvp = (
  meetupMemberId: string,
  name: string,
  status: 'going' | 'waitlist' = 'going',
  guests = 0,
) => ({ meetupMemberId, name, status, guests });

export const PAID_EVENT: EventRsvpFacts = eventFacts({
  rsvps: [
    ...eventFacts().rsvps.slice(0, 1),
    rsvp('6001', 'Sample Abe'),
    rsvp('6002', 'Sample Ben'),
    rsvp('6003', 'Sample Cy'),
    rsvp('6004', 'Sample Eli'),
    rsvp('6005', 'Sample Fay', 'going', 1),
    rsvp('6006', 'Sample Gus'),
    rsvp('6007', 'Sample Hana'),
    rsvp('6010', 'Sample Ivy'),
    rsvp('6011', 'Sample Jo'),
    rsvp('6022', 'Sample Mo'),
    rsvp('6021', 'Sample Lee'),
    rsvp('6020', 'Sample Kit'),
    rsvp('6031', 'Sample Oz', 'waitlist'),
    rsvp('6030', 'Sample Nia', 'waitlist'),
  ],
});
