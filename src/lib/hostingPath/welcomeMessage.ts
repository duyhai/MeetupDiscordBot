import dayjs from 'dayjs';

import { tz } from '../../util/timezone.js';
import { shownTitle } from './cohostMessages.js';

/**
 * What someone gets after their first co-hosted event. Approved by Hai on
 * 2026-12-23 (board N50, last sentence changed by N54): change no word
 * without asking again. {when} is "yesterday", or the day when the message
 * goes out later than that. The channel is plain text on purpose, so it
 * needs no channel id.
 */
export const WELCOME_TEXT =
  'Hi! Thank you for co-hosting {event} {when}. Events like this only ' +
  "happen because people like you step up, and we're glad to have you " +
  "hosting with us. When you're ready for the next one, you can see where " +
  'you are and pick another event to co-host here: {link}. If you have a ' +
  'question, ask in #cohost-finder and one of us will help 😄';

/** A longer event name is cut to this many characters, the "…" included. */
export const WELCOME_TITLE_MAX = 100;

export interface WelcomeEvent {
  title: string;
  /** ISO start time. */
  dateTime: string;
}

function cut(title: string): string {
  // By code point, so an emoji is never cut in half.
  const letters = [...title.replace(/\s+/g, ' ').trim()];
  return letters.length > WELCOME_TITLE_MAX
    ? `${letters.slice(0, WELCOME_TITLE_MAX - 1).join('')}…`
    : letters.join('');
}

/** "yesterday" only when it was, by Pacific days; "on Monday, December 21" otherwise. */
function when(dateTime: string, now: Date): string {
  const day = tz(dayjs(dateTime));
  // Counted in UTC, where every day has 24 hours.
  const yesterday = dayjs
    .utc(tz(dayjs(now)).format('YYYY-MM-DD'))
    .subtract(1, 'day')
    .format('YYYY-MM-DD');
  return day.format('YYYY-MM-DD') === yesterday
    ? 'yesterday'
    : `on ${day.format('dddd, MMMM D')}`;
}

export function welcomeText(
  event: WelcomeEvent,
  link: string,
  now: Date,
): string {
  const parts: Record<string, string> = {
    '{event}': shownTitle(cut(event.title)),
    '{when}': when(event.dateTime, now),
    '{link}': link,
  };
  // One pass, so nothing in the event's name is filled in.
  return WELCOME_TEXT.replace(/\{\w+\}/g, (part) => parts[part] ?? part);
}
