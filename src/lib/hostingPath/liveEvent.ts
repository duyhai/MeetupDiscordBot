import type {
  EditEventInput,
  GetEventForHostsResponse,
} from '../client/meetup/types.js';

/** One event as Meetup has it right now: what changing its hosts needs. */
export interface LiveEvent {
  id: string;
  title: string;
  status: string;
  dateTime: string;
  /** Every host, in Meetup's order. Never empty. */
  hostIds: string[];
  /** The RSVP limits, times and open state, as stable JSON to compare. */
  rsvp: string;
}

const MEMBER_ID = /^[1-9][0-9]{0,19}$/;

/** Open or not. Which kind of open (YES, FULL, WAITLIST) changes as people sign up. */
function openState(rsvpState: string | null): string {
  return rsvpState === 'CLOSED' || rsvpState === 'NOT_OPEN_YET'
    ? rsvpState
    : 'OPEN';
}

/**
 * undefined when Meetup has no such event. Throws when the status, start or
 * any host cannot be read: the host list is sent back whole, so one that is missing
 * here would be dropped from the event.
 */
export function toLiveEvent(
  node: GetEventForHostsResponse['event'],
): LiveEvent | undefined {
  if (node === null) {
    return undefined;
  }
  const hostIds = (node.eventHosts ?? []).map((h) =>
    String(h?.member?.id ?? ''),
  );
  if (hostIds.length === 0 || !hostIds.every((id) => MEMBER_ID.test(id))) {
    throw new Error('Meetup returned an incomplete host list');
  }
  if (Number.isNaN(new Date(node.dateTime).getTime())) {
    throw new Error('Meetup returned no usable start');
  }
  if (!node.status) {
    throw new Error('Meetup returned no status');
  }
  return {
    id: String(node.id),
    title: String(node.title ?? ''),
    status: String(node.status),
    dateTime: String(node.dateTime),
    hostIds,
    rsvp: JSON.stringify({
      limit: node.maxTickets ?? null,
      guests: node.guestLimit ?? null,
      closed: node.rsvpSettings?.rsvpsClosed ?? null,
      opens: node.rsvpSettings?.rsvpOpenTime ?? null,
      closes: node.rsvpSettings?.rsvpCloseTime ?? null,
      state: openState(node.rsvpState),
    }),
  };
}

/** editEvent's input to set an event's hosts: the id and the full list, nothing else. */
export function hostsInput(
  eventId: string,
  hostIds: string[],
): Required<Pick<EditEventInput, 'eventId' | 'eventHosts'>> {
  const eventHosts = hostIds.map(Number);
  if (
    eventHosts.length === 0 ||
    !eventHosts.every((id) => Number.isSafeInteger(id) && id > 0)
  ) {
    throw new Error('The host list cannot be sent to Meetup');
  }
  return { eventId, eventHosts };
}
