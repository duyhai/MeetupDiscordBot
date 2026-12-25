import { CHECKIN_ID } from '../../lib/checkin/types.js';
import { SafeUrl, localUrl, pageLink } from '../html.js';
import { HOST_BASE } from './hostSession.js';

/**
 * The check-in routes, under /host. The ways in are on Home and My hosting
 * (checkinHome.ts), in a Discord message when check-in opens
 * (src/lib/hosts/checkinOpeningTick.ts), and for leadership on the staff
 * page about one event.
 */
export const CHECKIN_PATHS = {
  page: '/events/:eventId/checkin',
  mark: '/events/:eventId/checkin/mark',
  note: '/events/:eventId/checkin/note',
  finish: '/events/:eventId/checkin/finish',
  forgive: '/events/:eventId/checkin/forgive',
  photo: '/events/:eventId/checkin/photo/:memberId',
} as const;

/** Whether the "check-in is open" message comes (checkinReminders.ts): the page, its title and its line in the account menu. */
export const REMINDERS_PAGE = `${HOST_BASE}/checkin-reminders`;
export const REMINDERS_TITLE = 'Check-in reminders';

type CheckinAction = 'mark' | 'note' | 'finish' | 'forgive';

const EVENT_ID = CHECKIN_ID;
const MEMBER_ID = CHECKIN_ID;

/** /host/events/<id>/checkin, or one of its actions. */
export function checkinPath(eventId: string, action?: CheckinAction): string {
  if (!EVENT_ID.test(eventId)) {
    throw new RangeError('not a Meetup event id');
  }
  return `${HOST_BASE}/events/${eventId}/checkin${action ? `/${action}` : ''}`;
}

/** Where a form posts to. */
export const checkinAction = (
  eventId: string,
  action: CheckinAction,
): SafeUrl => localUrl(checkinPath(eventId, action));

/**
 * The page, with what it should show after an action, at one person's row
 * (`at`), at the not-on-the-list note (`at: 'note'`) or at the people who
 * left the list (`at: 'left'`), whose rows a host cannot land on.
 */
export function checkinPageUrl(
  eventId: string,
  params: Record<string, string | undefined> = {},
  at?: string,
): SafeUrl {
  const { href } = pageLink(checkinPath(eventId), params);
  if (at === undefined) {
    return localUrl(href);
  }
  if (at !== 'note' && at !== 'left' && !MEMBER_ID.test(at)) {
    throw new RangeError('not a Meetup member id');
  }
  return localUrl(
    `${href}#${at === 'note' || at === 'left' ? `ci-${at}` : `p-${at}`}`,
  );
}

/** One going member's photo, served only to someone who may check in that event. */
export function checkinPhotoUrl(eventId: string, memberId: string): SafeUrl {
  if (!MEMBER_ID.test(memberId)) {
    throw new RangeError('not a Meetup member id');
  }
  return localUrl(`${checkinPath(eventId)}/photo/${memberId}`);
}
