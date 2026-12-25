import { describe, expect, it } from 'vitest';

import {
  PAID_GROUPS,
  buildPaidList,
  rowOf,
} from '../../../src/lib/fees/paidList.js';
import { buildEventRsvps } from '../../../src/lib/fees/rsvpRead.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { HOST_ID, eventFacts, sampleFee } from '../../web/host/feeFakes.js';
import {
  PAID_EVENT,
  PAID_PAYMENTS,
  changed,
  payment,
} from '../../web/host/paidListWorld.js';

const fee = sampleFee();
const rsvps = buildEventRsvps(PAID_EVENT);
const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);
const going = (id: string, name: string, guests: number | null = 0) => ({
  meetupMemberId: id,
  name,
  status: 'going' as const,
  guests,
});
/** The list of an event where only these people have RSVP'd. */
const listOf = (
  rows: FeePayment[],
  people: ReturnType<typeof going>[] = [],
  over: Partial<ReturnType<typeof eventFacts>> = {},
) =>
  buildPaidList(
    fee,
    rows,
    buildEventRsvps(eventFacts({ rsvps: people, ...over })),
  );

describe('buildPaidList', () => {
  const list = buildPaidList(
    fee,
    PAID_PAYMENTS,
    rsvps,
    new Map([['6012', 'Sample Pat']]),
  );

  it('puts everyone in one of the groups, in the approved order', () => {
    expect(names(list.groups['says-paid'])).toEqual([
      'Sample Jo',
      'Sample Ivy',
    ]);
    expect(names(list.groups['not-paid'])).toEqual([
      'Sample Kit',
      'Sample Lee',
      'Sample Mo',
    ]);
    expect(names(list.groups.paid)).toEqual([
      'Sample Abe',
      'Sample Ben',
      'Sample Cy',
      'Sample Eli',
      'Sample Fay',
      'Sample Gus',
      'Sample Hana',
    ]);
    expect(names(list.groups['paid-not-going'])).toEqual(['Sample Pat']);
    expect(names(list.groups.waitlist)).toEqual(['Sample Nia', 'Sample Oz']);
    expect(PAID_GROUPS).toEqual([
      'says-paid',
      'not-paid',
      'paid',
      'refunded-going',
      'paid-not-going',
      'waitlist',
    ]);
  });

  it('counts this event only: guests in the money, hosts and leavers out', () => {
    expect(list.peoplePaid).toBe(7);
    expect(list.peopleAsked).toBe(12);
    expect(list.paidCents).toBe(8 * 1500);
    expect(list.expectedCents).toBe(13 * 1500);
    expect(list.guestsUnknown).toBe(false);
  });

  it('gives each row one action and a pill that says its state', () => {
    const look = (name: string) => {
      const row = PAID_GROUPS.flatMap((group) => list.groups[group]).find(
        (r) => r.name === name,
      );
      return [row?.pill, row?.action, row?.state];
    };
    expect(look('Sample Ivy')).toEqual(['Says paid', 'confirm', 'says_paid']);
    expect(look('Sample Kit')).toEqual(['Not paid', 'mark-paid', 'unpaid']);
    expect(look('Sample Lee')).toEqual([
      'Not opened yet',
      'mark-paid',
      'unpaid',
    ]);
    expect(look('Sample Abe')).toEqual(['Paid', 'undo', 'paid']);
    expect(look('Sample Pat')).toEqual(['Paid, not going', 'refund', 'paid']);
    expect(look('Sample Nia')).toEqual(['Waitlist', null, 'unpaid']);
  });

  it('a person with a guest owes for two', () => {
    expect(rowOf(list, '6005')).toMatchObject({
      people: 2,
      amountCents: 3000,
    });
  });

  it('the event hosts are not asked to pay', () => {
    expect(rowOf(list, HOST_ID)).toBeUndefined();
  });

  it('keeps what a paid row recorded after the fee changes', () => {
    const dearer = buildPaidList(
      { ...fee, amountCents: 2000 },
      PAID_PAYMENTS,
      rsvps,
    );
    expect(rowOf(dearer, '6001')?.amountCents).toBe(1500);
    // And what someone owed when they said they paid.
    expect(rowOf(dearer, '6010')?.amountCents).toBe(1500);
    expect(rowOf(dearer, '6020')?.amountCents).toBe(2000);
    expect(dearer.expectedCents).toBe(10 * 1500 + 3 * 2000);
  });

  it('someone who says they paid and then left still waits for the host', () => {
    const left = listOf([
      payment('6001', { state: 'says_paid', method: 'venmo' }),
    ]);
    expect(left.groups['says-paid']).toHaveLength(1);
    expect(left.groups['says-paid'][0]).toMatchObject({
      action: 'confirm',
      going: false,
    });
    // But is not one of the people asked to pay.
    expect(left.peopleAsked).toBe(0);
  });

  it('someone who opened the page, paid nothing and left is not listed', () => {
    const left = listOf([payment('6001', {})]);
    expect(rowOf(left, '6001')).toBeUndefined();
  });

  it('a refund is not a payment, whether or not they are going again', () => {
    const refunded = payment('6001', { state: 'refunded', amountCents: 1500 });
    expect(rowOf(listOf([refunded]), '6001')).toMatchObject({
      group: 'paid-not-going',
      pill: 'Refunded',
      action: 'undo',
    });
    expect(rowOf(listOf([refunded]), '6001')?.can).toEqual({
      undo: { amountCents: 1500, people: 1 },
    });
    // Going again, now with a guest: they owe for two, and can be marked paid.
    const back = listOf([refunded], [going('6001', 'Sample Abe', 1)]);
    expect(rowOf(back, '6001')).toMatchObject({
      group: 'refunded-going',
      pill: 'Refunded',
      action: 'mark-paid',
      more: ['undo'],
      people: 2,
      amountCents: 3000,
      can: {
        'mark-paid': { amountCents: 3000, people: 2 },
        undo: { amountCents: 1500, people: 1 },
      },
      refund: { amountCents: 1500 },
    });
    expect(back.peoplePaid).toBe(0);
  });

  it('each row says every press its stored state allows, and what it is about', () => {
    const one = { amountCents: 1500, people: 1 };
    expect(rowOf(list, '6010')?.can).toEqual({
      confirm: one,
      'not-received': one,
    });
    expect(rowOf(list, '6020')?.can).toEqual({ 'mark-paid': one });
    expect(rowOf(list, '6001')?.can).toEqual({
      undo: one,
      refund: one,
      how: one,
    });
    expect(rowOf(list, '6012')?.can).toEqual({
      undo: one,
      refund: one,
      how: one,
    });
    expect(rowOf(list, '6030')?.can).toEqual({});
  });

  it('behind the name: everything the main button does not do, and nothing for someone unpaid', () => {
    expect(rowOf(list, '6010')?.more).toEqual(['not-received']);
    expect(rowOf(list, '6020')?.more).toEqual([]);
    expect(rowOf(list, '6001')?.more).toEqual(['how', 'refund']);
    expect(rowOf(list, '6012')?.more).toEqual(['how', 'undo']);
    expect(rowOf(list, '6030')?.more).toEqual([]);
  });

  it('someone refunded who still goes is asked again, but not in the reminder count', () => {
    const back = buildPaidList(
      fee,
      changed('6002', { state: 'refunded' }),
      rsvps,
    );
    expect(names(back.groups['refunded-going'])).toEqual(['Sample Ben']);
    expect(back.groups['not-paid']).toHaveLength(3);
    expect(back.peopleAsked).toBe(12);
    expect(back.peoplePaid).toBe(6);
  });

  it('says what they owe now when that is more than was recorded', () => {
    const dearer = buildPaidList(
      { ...fee, amountCents: 2000 },
      PAID_PAYMENTS,
      rsvps,
    );
    expect(rowOf(dearer, '6001')?.owesNow).toEqual({
      people: 1,
      amountCents: 2000,
    });
    // Says paid too: Confirm records what they sent.
    expect(rowOf(dearer, '6010')?.owesNow?.amountCents).toBe(2000);
    // Not when they left, when nothing changed, or when the fee went down.
    expect(rowOf(dearer, '6012')?.owesNow).toBeUndefined();
    expect(rowOf(list, '6001')?.owesNow).toBeUndefined();
    const cheaper = { ...fee, amountCents: 1000 };
    expect(
      rowOf(buildPaidList(cheaper, PAID_PAYMENTS, rsvps), '6001')?.owesNow,
    ).toBeUndefined();
    const guest = listOf(
      [payment('6001', { state: 'paid', amountCents: 1500 })],
      [going('6001', 'Sample Abe', 1)],
    );
    expect(rowOf(guest, '6001')).toMatchObject({
      amountCents: 1500,
      owesNow: { people: 2, amountCents: 3000 },
      can: { undo: { people: 1, amountCents: 1500 } },
    });
  });

  it('"not received" stays on an unpaid row until they say they paid again', () => {
    const at = new Date('2026-12-07T20:00:00Z');
    const told = (over: Partial<FeePayment>) =>
      rowOf(
        listOf(
          [payment('6001', { notReceivedAt: at, ...over })],
          [going('6001', 'Sample Abe')],
        ),
        '6001',
      )?.notReceived;
    expect(told({})).toBe(true);
    expect(told({ state: 'paid' })).toBe(false);
    // An older one is not about the refund that came after it.
    const day = 24 * 60 * 60 * 1000;
    const refunded = (ms: number) =>
      told({ state: 'refunded', refundedAt: new Date(at.getTime() + ms) });
    expect(refunded(day)).toBe(false);
    expect(refunded(-day)).toBe(true);
  });

  it('knows where "Not received" takes someone', () => {
    const where = (
      over: Partial<FeePayment>,
      people: ReturnType<typeof going>[],
    ) =>
      rowOf(
        listOf([payment('6001', { state: 'says_paid', ...over })], people),
        '6001',
      )?.withoutIt;
    const abe = [going('6001', 'Sample Abe')];
    expect(where({}, abe)).toBe('not-paid');
    expect(where({}, [])).toBe('off-list');
    expect(where({ refundedBefore: true }, abe)).toBe('refunded');
  });

  it('a removed fee: every paid row offers the refund, and a refunded one is not asked to pay', () => {
    const removed = buildPaidList(
      { ...fee, state: 'removed' },
      changed('6002', { state: 'refunded' }),
      rsvps,
    );
    expect(rowOf(removed, '6001')?.action).toBe('refund');
    expect(rowOf(removed, '6002')).toMatchObject({
      group: 'paid-not-going',
      action: 'undo',
    });
    expect(removed.groups['not-paid']).toEqual([]);
  });

  it('someone who paid and is on the waitlist now is listed once, to refund', () => {
    const list1 = listOf([payment('6001', { state: 'paid' })], [], {
      rsvps: [
        {
          meetupMemberId: '6001',
          name: 'Sample Abe',
          status: 'waitlist',
          guests: 0,
        },
      ],
    });
    expect(list1.groups.waitlist).toEqual([]);
    expect(list1.groups['paid-not-going'][0]).toMatchObject({
      name: 'Sample Abe',
      action: 'refund',
    });
  });

  it('a co-host who paid before becoming one is still settled', () => {
    const cohost = listOf([
      payment('4243', { state: 'paid' }),
      payment(HOST_ID, {}),
    ]);
    expect(cohost.groups.paid).toHaveLength(1);
    expect(rowOf(cohost, HOST_ID)).toBeUndefined();
    // Refunded on becoming one: hosts do not pay, so nothing is asked again.
    const refunded = listOf(
      [payment('4243', { state: 'refunded', amountCents: 1500 })],
      [going('4243', 'Sample Kit')],
    );
    expect(rowOf(refunded, '4243')).toMatchObject({
      group: 'paid-not-going',
      action: 'undo',
    });
    expect(rowOf(refunded, '4243')?.can).not.toHaveProperty('mark-paid');
  });

  it('says so when Meetup gave no guest count for someone who has not paid', () => {
    const unknown = [going('6001', 'Sample Abe', null)];
    expect(listOf([], unknown).guestsUnknown).toBe(true);
    // Once paid, the row has its own recorded amount.
    expect(
      listOf([payment('6001', { state: 'paid', amountCents: 1500 })], unknown)
        .guestsUnknown,
    ).toBe(false);
  });

  it('with Meetup down: stored rows by their own state, and nobody "not going"', () => {
    const stored = buildPaidList(
      fee,
      PAID_PAYMENTS,
      undefined,
      new Map([['6012', 'Sample Pat']]),
    );
    expect(stored.groups['paid-not-going']).toEqual([]);
    expect(stored.groups.waitlist).toEqual([]);
    expect(stored.groups.paid).toHaveLength(8);
    expect(names(stored.groups['not-paid'])).toEqual(['A member']);
    expect(rowOf(stored, '6012')).toMatchObject({
      name: 'Sample Pat',
      pill: 'Paid',
      action: 'refund',
      going: null,
    });
  });

  it.each([
    ['removed', { ...fee, state: 'removed' as const }, rsvps],
    ['cancelled', fee, buildEventRsvps({ ...PAID_EVENT, cancelled: true })],
  ])('%s: money to settle stays, nobody new is asked', (_name, f, r) => {
    const closed = buildPaidList(f, PAID_PAYMENTS, r);
    expect(closed.groups['not-paid']).toEqual([]);
    expect(closed.groups.waitlist).toEqual([]);
    expect(closed.groups['says-paid']).toHaveLength(2);
    expect(
      closed.groups.paid.length + closed.groups['paid-not-going'].length,
    ).toBe(8);
  });
});
