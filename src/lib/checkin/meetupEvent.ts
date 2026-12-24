import type { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { EventNotFoundError } from '../fees/rsvpRead.js';
import { readMeetupEventRsvps } from '../hosts/meetupFeeRsvps.js';
import { CheckinEvent, DEFAULT_EVENT_LENGTH_MS } from './service.js';
import { CHECKIN_ID } from './types.js';

const MINUTE_MS = 60_000;
/** Longer than this is not believed: the default length is used instead. */
const EVENT_LENGTH_MAX_MS = 3 * 24 * 60 * MINUTE_MS;
/** ISO 8601, days to seconds: P1D, PT2H, PT2H30M, PT90M, PT7200S. */
const DURATION =
  /^P(?:(\d{1,3})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,5})M)?(?:(\d{1,7})(?:\.\d+)?S)?)?$/;

/**
 * An event's length from Meetup's `duration`, in milliseconds; the default
 * (three hours) when it is missing, zero, not a duration, or longer than
 * three days.
 */
export function eventLengthMs(duration: unknown): number {
  const m = typeof duration === 'string' ? DURATION.exec(duration) : null;
  if (!m) {
    return DEFAULT_EVENT_LENGTH_MS;
  }
  const [days, hours, minutes, seconds] = m
    .slice(1)
    .map((part) => Number(part ?? 0));
  const ms = ((days * 24 + hours) * 60 + minutes) * MINUTE_MS + seconds * 1000;
  return ms > 0 && ms <= EVENT_LENGTH_MAX_MS ? ms : DEFAULT_EVENT_LENGTH_MS;
}

/** A venue name longer than this is cut. */
const VENUE_MAX = 80;

/**
 * The venue's name as the page shows it: one line, at most VENUE_MAX
 * characters. Null when Meetup has none, or names the placeholder it gives
 * online events.
 */
export function venueName(venue: unknown): string | null {
  const name = (venue as { name?: unknown } | null | undefined)?.name;
  if (typeof name !== 'string') {
    return null;
  }
  const text = name
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, VENUE_MAX)
    .trim();
  return text === '' || /^online event$/i.test(text) ? null : text;
}

/**
 * Meetup as the source of one event's check-in list. It reads only, with
 * the organizer credential the fee pages already read RSVPs with, and
 * applies the same rules to what comes back (readMeetupEventRsvps): the
 * event must be this group's and published, ids and names are checked, and
 * "no such event" is EventNotFoundError while any other rejection is an
 * outage.
 *
 * Two differences from the fee read. The list is everyone who said yes,
 * including those Meetup's attendance screen has since marked attended or
 * no-show, so marking attendance on Meetup does not empty the page. Which
 * of the three Meetup says is not kept. And the event's length and its
 * venue's name are read, so the page knows when the event ends and can say
 * where it is. The event's own id is kept as Meetup gives it back.
 */
export async function readCheckinEvent(
  meetup: Pick<
    GqlMeetupClient,
    'getEventForCheckin' | 'getEventRsvpsForCheckin'
  >,
  meetupEventId: string,
  groupId?: string,
): Promise<CheckinEvent> {
  let id: unknown;
  let duration: unknown;
  let venue: unknown;
  const rsvps = await readMeetupEventRsvps(
    {
      getEventForFees: async (eventId) => {
        const event = await meetup.getEventForCheckin(eventId);
        id = event?.id;
        duration = event?.duration;
        venue = event?.venue;
        return event;
      },
      getEventRsvpsForFees: async (eventId, pagination) => {
        const page = await meetup.getEventRsvpsForCheckin(eventId, pagination);
        return (
          page && {
            ...page,
            edges: page.edges.map((edge) => ({
              node:
                edge.node &&
                (edge.node.status === 'ATTENDED' ||
                  edge.node.status === 'NO_SHOW')
                  ? { ...edge.node, status: 'YES' }
                  : edge.node,
            })),
          }
        );
      },
    },
    meetupEventId,
    groupId,
  );
  // Check-in stores under the id Meetup gives back, never the one typed
  // into the address. One that is not plain digits is no event of ours.
  if (typeof id !== 'string' || !CHECKIN_ID.test(id)) {
    throw new EventNotFoundError();
  }
  return {
    ...rsvps,
    eventId: id,
    endsAt: new Date(rsvps.startsAt.getTime() + eventLengthMs(duration)),
    venue: venueName(venue),
  };
}
