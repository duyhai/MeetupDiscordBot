import { PUBLIC_APP_ORIGIN } from '../../constants.js';
import { meetupProfileUrl } from '../helpers/identity/names.js';
import { CHECKIN_ID } from './types.js';

/** `[label](url)`; the label is always our own words, never typed text. */
const link = (label: string, url: string): string => `[${label}](${url})`;

/**
 * The event's check-in page, at one person's row when there is one (the
 * same address as checkinPageUrl in src/web/host/checkinKit.ts). The person
 * is in the query too: a sign-in on the way drops what follows a "#", and
 * puts it back from there (src/web/host/checkinReturn.ts).
 */
const checkinAddress = (eventId: string, memberId?: string): string =>
  `${PUBLIC_APP_ORIGIN}/host/events/${eventId}/checkin${
    memberId === undefined ? '' : `?person=${memberId}#p-${memberId}`
  }`;

/**
 * What to open from a note to leadership, one link per line: check-in, and
 * the Meetup profiles of the person and of whoever sent the note. Every
 * address is made from a number that was checked to be one; an id that is
 * not gives no line. Undefined when there is nothing to open.
 */
export function checkinNoteLinks(ids: {
  eventId: string;
  sentBy: string;
  via: 'host' | 'leadership';
  /** Left out for someone who is not on the list: no row, no profile. */
  memberId?: string;
}): string | undefined {
  const known = (id: string | undefined) => {
    return id !== undefined && CHECKIN_ID.test(id) ? id : undefined;
  };
  const eventId = known(ids.eventId);
  const memberId = known(ids.memberId);
  const sentBy = known(ids.sentBy);
  const person = memberId && meetupProfileUrl(memberId);
  const sender = sentBy && meetupProfileUrl(sentBy);
  const lines = [
    ...(eventId
      ? [
          link(
            memberId ? 'This person in check-in' : 'Check-in for this event',
            checkinAddress(eventId, memberId),
          ),
        ]
      : []),
    ...(person ? [link("Attendee's Meetup profile", person)] : []),
    ...(sender
      ? [
          link(
            ids.via === 'host'
              ? "Host's Meetup profile"
              : "Sender's Meetup profile",
            sender,
          ),
        ]
      : []),
  ];
  return lines.length > 0 ? lines.join('\n') : undefined;
}
