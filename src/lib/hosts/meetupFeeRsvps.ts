import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { getPaginatedData } from '../client/meetup/paginationHelper.js';
import Configuration from '../../configuration.js';
import {
  EventNotFoundError,
  EventRsvpFacts,
  EventRsvps,
  NO_NAME,
  buildEventRsvps,
} from '../fees/rsvpRead.js';
import { eventLengthMs } from './eventLength.js';

/**
 * Everyone who said yes. Once a host marks attendance on Meetup, the mark
 * takes the place of YES, so attended and no-show people are still going
 * as far as a fee is concerned: they keep their pay page and their code.
 * So does someone the host excused: that is a mark about coming, not a
 * changed RSVP, and they may have paid and need their code for a refund.
 * Someone Meetup itself still waits on (YES_PENDING_PAYMENT) is not going.
 */
const GOING_STATUSES: readonly string[] = [
  'YES',
  'ATTENDED',
  'NO_SHOW',
  'EXCUSED_ABSENCE',
];

/**
 * The only states of an event a fee can belong to: published and coming
 * up, or published and over (people still settle up afterwards). Draft,
 * pending and anything Meetup adds later are "no such event".
 */
const FEE_EVENT_STATUSES = ['ACTIVE', 'PAST'];
/**
 * Cancelled by its host: still an event of ours, answered with `cancelled`
 * set and no RSVP read, so a fee people already paid does not vanish.
 * (EventStatus on gql-ext, read from the schema 2026-12-23.)
 */
const CANCELLED_STATUSES = ['CANCELLED', 'CANCELLED_PERM'];

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const NAME_MAX = 100;
const TITLE_MAX = 200;

/**
 * Meetup as the source of an event's RSVPs for fees. The only file that
 * knows how Meetup spells any of it.
 *
 * ASSUMED, NOT YET SEEN LIVE: `Rsvp.guestsCount` is the number of guests an
 * attendee brings (0 when alone). The field passes schema validation on
 * gql-ext, but nobody has read it with the organizer credential for an RSVP
 * that has a guest. So a value is used only when it is a whole number from
 * 0 to 10; null, missing or anything else means "unknown", and the pages
 * then say the fee is per person instead of showing a total. If the field
 * turns out to mean something else, this function is the one place to
 * change.
 *
 * `event(id:)` finds any event on Meetup, not only this group's. So the
 * event must say it belongs to `groupId` (checked first), and be published
 * or cancelled; otherwise this rejects with EventNotFoundError, before any
 * RSVP is read. Being a host of some other group's event gives nobody a
 * fee page here. A cancelled event of ours is answered with `cancelled`
 * set, its hosts, and nobody going.
 *
 * Any other rejection means Meetup could not answer: a failed read is
 * never "nobody is going" and never "no such event".
 */
export async function readMeetupEventRsvps(
  meetup: Pick<GqlMeetupClient, 'getEventForFees' | 'getEventRsvpsForFees'>,
  meetupEventId: string,
  groupId: string = Configuration.meetup.groupId,
): Promise<EventRsvps> {
  const event = await meetup.getEventForFees(meetupEventId);
  if (
    !event ||
    memberIdOf(event.group?.id) !== groupId ||
    typeof event.status !== 'string'
  ) {
    throw new EventNotFoundError();
  }
  const cancelled = CANCELLED_STATUSES.includes(event.status);
  if (!cancelled && !FEE_EVENT_STATUSES.includes(event.status)) {
    throw new EventNotFoundError();
  }
  const startsAt = new Date(
    typeof event.dateTime === 'string' ? event.dateTime : '',
  );
  if (Number.isNaN(startsAt.getTime())) {
    throw new Error('Meetup gave no start time for this event');
  }
  const nodes = cancelled ? [] : await readRsvpNodes(meetup, meetupEventId);

  const rsvps: EventRsvpFacts['rsvps'] = [];
  for (const node of nodes) {
    const id = memberIdOf(node?.member?.id);
    const status = GOING_STATUSES.includes(String(node?.status))
      ? 'going'
      : node?.status === 'WAITLIST'
        ? 'waitlist'
        : undefined;
    if (id !== undefined && status !== undefined) {
      rsvps.push({
        meetupMemberId: id,
        name: nameOf(node?.member?.name),
        status,
        guests: typeof node?.guestsCount === 'number' ? node.guestsCount : null,
      });
    }
  }

  return buildEventRsvps({
    title:
      (typeof event.title === 'string' ? event.title : '')
        .trim()
        .slice(0, TITLE_MAX) || 'This event',
    startsAt,
    endsAt: new Date(startsAt.getTime() + eventLengthMs(event.duration)),
    eventUrl: meetupUrl(event.eventUrl, meetupEventId),
    hosts: (event.eventHosts ?? []).flatMap((host) => {
      const id = memberIdOf(host?.member?.id);
      return id === undefined
        ? []
        : [{ meetupMemberId: id, name: nameOf(host?.member?.name) }];
    }),
    rsvps,
    cancelled,
    ended: event.status === 'PAST',
  });
}

function readRsvpNodes(
  meetup: Pick<GqlMeetupClient, 'getEventRsvpsForFees'>,
  meetupEventId: string,
) {
  return getPaginatedData(async (pagination) => {
    const page = await meetup.getEventRsvpsForFees(meetupEventId, pagination);
    if (!page) {
      throw new Error('Meetup has no RSVPs for this event');
    }
    return page;
  });
}

/** A member id as we store it, also when Meetup sends a number. */
export function memberIdOf(value: unknown): string | undefined {
  const id =
    typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return MEETUP_ID.test(id) ? id : undefined;
}

function nameOf(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().slice(0, NAME_MAX) : '';
  return name || NO_NAME;
}

/** Only an https address on meetup.com is linked; otherwise the event's own. */
function meetupUrl(value: unknown, meetupEventId: string): string {
  if (typeof value === 'string') {
    try {
      const url = new URL(value);
      if (
        url.protocol === 'https:' &&
        (url.hostname === 'meetup.com' || url.hostname.endsWith('.meetup.com'))
      ) {
        return url.toString();
      }
    } catch {
      // Not an address at all.
    }
  }
  return `https://www.meetup.com/events/${meetupEventId}/`;
}
