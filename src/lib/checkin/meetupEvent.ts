import type { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { EventNotFoundError } from '../fees/rsvpRead.js';
import { eventLengthMs } from '../hosts/eventLength.js';
import { memberIdOf, readMeetupEventRsvps } from '../hosts/meetupFeeRsvps.js';
import type { CheckinEvent } from './service.js';
import { CHECKIN_ID } from './types.js';

/** What Meetup's attendance screen has made of a yes. */
const SAYS = new Map([
  ['NO_SHOW', 'no-show'],
  ['ATTENDED', 'attended'],
] as const) as ReadonlyMap<string, 'no-show' | 'attended'>;

/** Everything the list is asked for: another status is one we cannot read. */
const ASKED = ['YES', ...SAYS.keys()];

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
 * As in the fee read, the list is everyone who said yes, including those
 * Meetup's attendance screen has since marked attended or no-show, so
 * marking attendance on Meetup does not empty the page. Whom Meetup has
 * marked is kept apart (meetupSays), for when marks from both places count.
 * `readAt` is there only when the read surely has everyone: each entry could
 * be read, and there are as many different people as Meetup says there are.
 * One difference: the event's length and its
 * venue's name are read too, so the page knows when the event ends and can
 * say where it is. The event's own id is kept as Meetup gives it back.
 */
export async function readCheckinEvent(
  meetup: Pick<
    GqlMeetupClient,
    'getEventForCheckin' | 'getEventRsvpsForCheckin'
  >,
  meetupEventId: string,
  groupId?: string,
): Promise<CheckinEvent> {
  const began = new Date();
  const people = new Set<string>();
  const totals = new Set<unknown>();
  let isReadable = true;
  let id: unknown;
  let duration: unknown;
  let venue: unknown;
  const meetupSays = new Map<string, 'no-show' | 'attended'>();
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
        totals.add(page?.totalCount);
        for (const edge of page?.edges ?? []) {
          const memberId = memberIdOf(edge?.node?.member?.id);
          const status = String(edge?.node?.status);
          if (memberId === undefined || !ASKED.includes(status)) {
            isReadable = false;
            continue;
          }
          people.add(memberId);
          const said = SAYS.get(status);
          // Listed twice, when the list changes while it is read: a no-show
          // stands, as in the staff numbers (merge.ts).
          if (said !== undefined && meetupSays.get(memberId) !== 'no-show') {
            meetupSays.set(memberId, said);
          }
        }
        return page;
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
  const hasEveryone =
    isReadable && totals.size === 1 && totals.has(people.size);
  return {
    ...rsvps,
    eventId: id,
    endsAt: new Date(rsvps.startsAt.getTime() + eventLengthMs(duration)),
    venue: venueName(venue),
    meetupSays,
    ...(hasEveryone && { readAt: began }),
  };
}
