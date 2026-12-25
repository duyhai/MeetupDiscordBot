import {
  EventFee,
  FEE_KEEP_DAYS,
  FeePayment,
} from '../repositories/postgresEventFeeRepository.js';
import type { PaidList } from './paidList.js';
import type { EventRsvps } from './rsvpRead.js';

/** An event with a fee leaves Home this long after it, settled or not. */
export const HOME_KEEP_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAfter = (at: Date, days: number) =>
  new Date(at.getTime() + days * DAY_MS);

/** When an event of this start leaves Home at the latest. */
export const homeUntil = (startsAt: Date) =>
  daysAfter(startsAt, HOME_KEEP_DAYS);
/** When the site deletes the list of an event of this start (purge). */
export const listUntil = (startsAt: Date) => daysAfter(startsAt, FEE_KEEP_DAYS);

export interface AfterEvent {
  /**
   * open: on the host's Home. settled: nobody is left. off: the host took
   * it off Home, or its 30 days are over.
   */
  state: 'open' | 'settled' | 'off';
  cancelled: boolean;
  saysPaid: number;
  /** Null when Meetup could not say who was going. */
  notPaid: number | null;
  toRefund: number;
  homeUntil: Date;
  listUntil: Date;
}

/**
 * Over from the event's end on: Meetup may say so only later, and check-in
 * goes by the same time. Without Meetup only the start is known: a day
 * later it is surely over.
 */
function isOver(fee: EventFee, rsvps: EventRsvps | undefined, now: Date) {
  return rsvps
    ? rsvps.cancelled ||
        rsvps.ended ||
        (rsvps.endsAt !== undefined && rsvps.endsAt <= now)
    : daysAfter(fee.eventStart, 1) <= now;
}

/** The host took it off Home, and nobody has said they paid since. */
export function takenOffHome(fee: EventFee, payments: readonly FeePayment[]) {
  const offAt = fee.offHomeAt?.getTime();
  return (
    offAt !== undefined &&
    !payments.some(
      (p) => p.state === 'says_paid' && (p.saidAt?.getTime() ?? 0) > offAt,
    )
  );
}

/**
 * Who still has to be refunded, by the list's own rows. Everyone who paid,
 * once the event is cancelled or the fee removed; else those who paid and
 * dropped out, unless the host said "No refunds".
 */
function refundsLeft(fee: EventFee, list: PaidList, cancelled: boolean) {
  const everyone = cancelled || fee.state === 'removed';
  if (!everyone && fee.refundLine === 'none') {
    return 0;
  }
  return [
    ...(everyone ? list.groups.paid : []),
    ...list.groups['paid-not-going'],
  ].filter((row) => row.state === 'paid').length;
}

/**
 * What a host has left to settle once the event is over or cancelled;
 * undefined before that. Home and the paid list both go by this, with the
 * counts of the same `list`, so they cannot disagree.
 */
export function afterEvent(input: {
  fee: EventFee;
  payments: readonly FeePayment[];
  /** Undefined when Meetup could not answer. */
  rsvps: EventRsvps | undefined;
  list: PaidList;
  now: Date;
}): AfterEvent | undefined {
  const { fee, payments, rsvps, list, now } = input;
  if (!isOver(fee, rsvps, now)) {
    return undefined;
  }
  const startsAt = rsvps?.startsAt ?? fee.eventStart;
  const cancelled = rsvps?.cancelled === true;
  const saysPaid = list.groups['says-paid'].length;
  const asked = fee.state === 'active';
  const notPaid = rsvps || !asked ? list.groups['not-paid'].length : null;
  const toRefund = refundsLeft(fee, list, cancelled);
  let state: AfterEvent['state'] = 'open';
  if (saysPaid === 0 && notPaid === 0 && toRefund === 0) {
    state = 'settled';
  } else if (now >= homeUntil(startsAt) || takenOffHome(fee, payments)) {
    state = 'off';
  }
  return {
    state,
    cancelled,
    saysPaid,
    notPaid,
    toRefund,
    homeUntil: homeUntil(startsAt),
    listUntil: listUntil(startsAt),
  };
}

/** What the row in "Needs you" says is left. */
export type LeftToSettle = Pick<
  AfterEvent,
  'saysPaid' | 'notPaid' | 'toRefund' | 'cancelled'
>;

/** '2 say they paid, 3 not paid yet, 1 may need a refund'. */
export function leftWords(after: LeftToSettle): string {
  const { saysPaid, notPaid, toRefund, cancelled } = after;
  const parts = [
    saysPaid === 0
      ? ''
      : `${saysPaid} ${saysPaid === 1 ? 'says' : 'say'} they paid`,
    notPaid ? `${notPaid} not paid yet` : '',
    toRefund === 0
      ? ''
      : cancelled
        ? `${toRefund} ${toRefund === 1 ? 'person' : 'people'} to refund`
        : `${toRefund} may need a refund`,
  ].filter(Boolean);
  // Meetup could not say, and nothing stored is open.
  const all = parts.length === 0 ? 'Check who paid' : parts.join(', ');
  return cancelled ? `Cancelled: ${all}` : all;
}
