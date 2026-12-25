/**
 * What people read about their own requests to host: their event was approved
 * or not, or their co-host request closed. The owner approves these word for
 * word before they ship: change no word without asking again.
 */
import { DENY_REASON_MAX } from '../repositories/postgresEventRequestRepository.js';
import { safeTitle, shownTitle } from './cohostMessages.js';

export interface OutcomeLinks {
  /** The form for a new event request. */
  newEvent: string;
  /** The events open to co-hosts. */
  openEvents: string;
  /** Their own request's page. */
  ownEvent: (requestId: string) => string;
  ownCohost: (requestId: string) => string;
}

export type EventOutcome = 'published' | 'denied';
export type CohostOutcome = 'lapsed' | 'cancelled';

/**
 * `mayInvite` is false for someone suspended: then nothing asks them to try
 * again. The reason is in it because staff write it for the host to read
 * (the Deny form says so).
 */
export function eventOutcomeText(
  outcome: EventOutcome,
  request: {
    id: string;
    title: string;
    eventUrl: string | null;
    denyReason: string | null;
  },
  mayInvite: boolean,
  links: OutcomeLinks,
): string {
  const event = `event "${shownTitle(request.title)}"`;
  const own = links.ownEvent(request.id);
  if (outcome === 'published') {
    return (
      `Good news: your ${event} is approved and on Meetup. You are its host there, ` +
      `so please check the details and RSVP settings: ${request.eventUrl || own} 🎉`
    );
  }
  const reason = safeTitle(request.denyReason ?? '', DENY_REASON_MAX);
  return [
    `Your ${event} was not approved${mayInvite ? ' this time' : ''}.`,
    ...(reason === '' ? [] : [`The 1.5 Leadership Team wrote: "${reason}"`]),
    mayInvite
      ? `You can change your plan and send a new request here: ${links.newEvent}.`
      : `See your request: ${own}.`,
    'If you have a question, message anyone on the 1.5 Leadership Team.',
  ].join(' ');
}

/** `title` is undefined when Meetup no longer has the event and no title was kept. */
export function cohostOutcomeText(
  outcome: CohostOutcome,
  requestId: string,
  title: string | undefined,
  mayInvite: boolean,
  links: OutcomeLinks,
): string {
  const named = title === undefined ? undefined : `"${shownTitle(title)}"`;
  const thanks = 'Thank you for offering to help! Other events may need';
  const see = `See your request: ${links.ownCohost(requestId)}`;
  if (outcome === 'lapsed') {
    return (
      `Your request to co-host ${named ?? 'an event'} closed because no host answered in time. ` +
      (mayInvite ? `${thanks} a co-host: ${links.openEvents}` : see)
    );
  }
  return (
    `The event ${named ?? 'you asked to co-host'} was cancelled, so it no longer needs a co-host. ` +
    (mayInvite ? `${thanks} one: ${links.openEvents}` : see)
  );
}
