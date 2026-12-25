import type {
  EventFee,
  FeePayment,
  PostgresEventFeeRepository,
} from '../repositories/postgresEventFeeRepository.js';
import { Handles, PAY_METHODS, payPageClosed } from './feeRules.js';
import { isSlug } from './payCode.js';
import { EventNotFoundError, EventRsvps } from './rsvpRead.js';

export interface EventHeader {
  title: string;
  startsAt: Date;
  hostName: string;
  eventUrl: string;
}

/** Who is looking: a signed-in person, by Meetup member id. */
export interface PayViewer {
  meetupMemberId: string;
  leadership: boolean;
}

/**
 * Everything a pay page may show, decided in one place. ONLY the `pay` and
 * `host-preview` kinds have a `handles` key, and only `pay`, `cancelled`,
 * `closed` and `left` have a code (the viewer's own, in their payment row): the
 * page is drawn from one of these, so no other state can print where a
 * host is paid. `unavailable` is its own answer: a read that failed is
 * never "not going" and never "no fee".
 */
export type PayView =
  | { kind: 'not-found' }
  | { kind: 'removed'; event: EventHeader }
  | {
      /**
       * The event was cancelled, and this person has a payment row for its
       * fee (they opened the pay page while going). Their code and what
       * they said, so they can ask the host about a refund. No handles.
       */
      kind: 'cancelled';
      event: EventHeader;
      code: string;
      payment: FeePayment;
    }
  | {
      /**
       * The event was cancelled, and nobody is signed in: only what the
       * event's own Meetup page shows. The same whoever paid, or nobody.
       */
      kind: 'cancelled-signed-out';
      event: EventHeader;
      /** False once the fee is removed: nobody is let in from here then. */
      canSignIn: boolean;
    }
  | {
      /**
       * They paid, or said they did (paidBefore), and are not going any
       * more. Their own payment and the fee's refund rule. No handles.
       */
      kind: 'left';
      event: EventHeader;
      fee: EventFee;
      payment: FeePayment;
      /** Meetup has them on the waitlist now. */
      waitlisted: boolean;
    }
  | {
      /**
       * HANDLES_SHOWN_DAYS after the event, for someone listed as going:
       * where to pay is no longer shown, and nothing is fetched about it.
       * Their own code and what they said, when they ever opened the page.
       */
      kind: 'closed';
      event: EventHeader;
      payment?: FeePayment;
    }
  | {
      kind: 'signed-out';
      event: EventHeader;
      amountCents: number;
      covers: string;
      payByDays: number;
    }
  | { kind: 'unavailable'; event?: EventHeader }
  | { kind: 'not-going'; event: EventHeader; amountCents: number }
  | { kind: 'waitlist'; event: EventHeader; amountCents: number }
  | {
      kind: 'host-preview';
      event: EventHeader;
      fee: EventFee;
      /** Their own fee. A co-host sees the terms but no handles. */
      own: boolean;
      handles: Handles;
    }
  | {
      kind: 'pay';
      event: EventHeader;
      fee: EventFee;
      handles: Handles;
      code: string;
      people: number;
      /** False: the source could not say how many guests they bring. */
      guestsKnown: boolean;
      totalCents: number;
      payment: FeePayment;
    };

export interface PayViewDeps {
  fees: Pick<
    PostgresEventFeeRepository,
    'feeBySlug' | 'handlesOf' | 'openPayment' | 'paymentOf'
  >;
  /** Live RSVPs. Rejects when it cannot tell. */
  rsvps: (meetupEventId: string) => Promise<EventRsvps>;
  /**
   * Whether event fees are on for this viewer or for the fee's host.
   * Rejects when the flag cannot be read: that is "try again", not "no".
   */
  visible: (viewer: PayViewer | undefined, hostId: string) => Promise<boolean>;
  /** The clock; Date.now when left out. */
  now?: () => number;
}

/**
 * They paid or said they did, whatever came of it: refunded, or the host
 * never got it. Not someone who only opened the page, whose row is unpaid.
 */
export function paidBefore(
  payment: FeePayment | undefined,
): payment is FeePayment {
  return (
    payment !== undefined &&
    (payment.state !== 'unpaid' || payment.notReceivedAt instanceof Date)
  );
}

/** The fee's ticked ways to pay that the host still has details for. */
function tickedHandles(fee: EventFee, saved: Handles): Handles {
  const out: Handles = {};
  for (const method of PAY_METHODS) {
    const handle = saved[method];
    if (fee.methods.includes(method) && handle !== undefined) {
      out[method] = handle;
    }
  }
  return out;
}

export async function payView(
  deps: PayViewDeps,
  slug: string,
  viewer: PayViewer | undefined,
): Promise<PayView> {
  if (!isSlug(slug)) {
    return { kind: 'not-found' };
  }
  let fee: EventFee | undefined;
  try {
    fee = await deps.fees.feeBySlug(slug);
  } catch {
    return { kind: 'unavailable' };
  }
  if (!fee) {
    return { kind: 'not-found' };
  }
  try {
    if (!(await deps.visible(viewer, fee.hostMemberId))) {
      return { kind: 'not-found' };
    }
  } catch {
    // The flag store is down. Nothing about the fee is shown, and nobody
    // is told the page does not exist.
    return { kind: 'unavailable' };
  }
  let rsvps: EventRsvps;
  try {
    rsvps = await deps.rsvps(fee.meetupEventId);
  } catch (error: unknown) {
    // The event is gone from Meetup, cancelled or not this group's: an
    // answer, and the same one for every viewer. Anything else is an outage.
    return error instanceof EventNotFoundError
      ? { kind: 'not-found' }
      : { kind: 'unavailable' };
  }
  const hostId = fee.hostMemberId;
  const event: EventHeader = {
    title: rsvps.title,
    startsAt: rsvps.startsAt,
    hostName:
      rsvps.hosts.find((host) => host.meetupMemberId === hostId)?.name ??
      'the host',
    eventUrl: rsvps.eventUrl,
  };
  if (rsvps.cancelled) {
    // Cancelled on Meetup: there is nothing to pay any more. Someone who
    // has a payment row sees that, with their code, whether or not the fee
    // was removed. Signed out: that it was cancelled, and a sign-in while
    // attendeeAdmission would let them in. For everyone else no page.
    if (!viewer) {
      return {
        kind: 'cancelled-signed-out',
        event,
        canSignIn: fee.state === 'active',
      };
    }
    try {
      const payment = await deps.fees.paymentOf(fee.id, viewer.meetupMemberId);
      return payment
        ? { kind: 'cancelled', event, code: payment.code, payment }
        : { kind: 'not-found' };
    } catch {
      return { kind: 'unavailable' };
    }
  }
  if (fee.state !== 'active') {
    return { kind: 'removed', event };
  }
  const { amountCents } = fee;
  if (!viewer) {
    return {
      kind: 'signed-out',
      event,
      amountCents,
      covers: fee.covers,
      payByDays: fee.payByDays,
    };
  }
  const viewerId = viewer.meetupMemberId;
  try {
    if (viewerId === hostId) {
      const handles = tickedHandles(fee, await deps.fees.handlesOf(hostId));
      return { kind: 'host-preview', event, fee, own: true, handles };
    }
    if (rsvps.hostIds.includes(viewerId)) {
      return { kind: 'host-preview', event, fee, own: false, handles: {} };
    }
    const standing = rsvps.standingOf(viewerId);
    if (standing.status !== 'going') {
      const payment = await deps.fees.paymentOf(fee.id, viewerId);
      if (paidBefore(payment)) {
        // The refund rule names a day, counted from the event's start.
        return Number.isFinite(rsvps.startsAt.getTime())
          ? {
              kind: 'left',
              event,
              fee,
              payment,
              waitlisted: standing.status === 'waitlist',
            }
          : { kind: 'unavailable' };
      }
    }
    if (standing.status === 'waitlist') {
      return { kind: 'waitlist', event, amountCents };
    }
    if (standing.status !== 'going') {
      return { kind: 'not-going', event, amountCents };
    }
    // Counted from the event's start as Meetup has it NOW, not from the
    // start saved with the fee: an event moved to a later date keeps its
    // pay page open for 14 days after the new date. A start that cannot
    // be read is not "still open": nothing about where to pay is shown.
    if (!Number.isFinite(rsvps.startsAt.getTime())) {
      return { kind: 'unavailable' };
    }
    if (payPageClosed(rsvps.startsAt, (deps.now ?? Date.now)())) {
      // Long over: no handle is read, and no payment row is made.
      const payment = await deps.fees.paymentOf(fee.id, viewerId);
      return { kind: 'closed', event, payment };
    }
    // Going, by a read no older than a minute: only now is anything about
    // where to pay fetched.
    const payment = await deps.fees.openPayment(
      fee.id,
      viewerId,
      standing.people,
    );
    const handles = tickedHandles(fee, await deps.fees.handlesOf(hostId));
    // Refunded and going (again): what they would pay now, not what they
    // were given back.
    const people =
      payment.state === 'refunded' ? standing.people : payment.people;
    // Only these two states have an amount of their own. An unpaid row can
    // still hold an old one, from an older version's "take it back".
    const recorded =
      payment.state === 'says_paid' || payment.state === 'paid'
        ? payment.amountCents
        : null;
    return {
      kind: 'pay',
      event,
      fee,
      handles,
      code: payment.code,
      people,
      guestsKnown: standing.guestsKnown,
      totalCents: recorded ?? amountCents * people,
      payment,
    };
  } catch {
    return { kind: 'unavailable', event };
  }
}
