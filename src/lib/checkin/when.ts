/** Dates and times in the group's own time zone, in the words check-in uses. */
import dayjs from 'dayjs';

import { tz } from '../../util/timezone.js';

/** YYYY-MM-DD, Pacific. */
export const pacificDate = (at: Date): string =>
  tz(dayjs(at)).format('YYYY-MM-DD');

/** Midnight at the start of that Pacific day. */
export const pacificMidnight = (at: Date): Date =>
  dayjs.tz(pacificDate(at), 'America/Los_Angeles').toDate();

/** "7 PM", or "7:30 PM" off the hour. */
export const shortTime = (at: Date): string => {
  const local = tz(dayjs(at));
  return local.format(local.minute() === 0 ? 'h A' : 'h:mm A');
};

/** "Fri, Dec 18". */
export const shortDate = (at: Date): string =>
  tz(dayjs(at)).format('ddd, MMM D');

/** "Friday, December 18". */
export const longDate = (at: Date): string =>
  tz(dayjs(at)).format('dddd, MMMM D');

/** "today", "tomorrow", "yesterday", or "Fri, Dec 11", as seen at `now`. */
export function dayWord(at: Date, now: Date): string {
  const noon = (day: string) => dayjs.utc(`${day}T12:00:00Z`);
  const days = noon(pacificDate(at)).diff(noon(pacificDate(now)), 'day');
  const words: Record<string, string> = {
    '-1': 'yesterday',
    '0': 'today',
    '1': 'tomorrow',
  };
  return words[String(days)] ?? shortDate(at);
}
