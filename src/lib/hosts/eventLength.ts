import { DEFAULT_EVENT_LENGTH_MS } from '../checkin/service.js';

const MINUTE_MS = 60_000;
/** Longer than this is not believed: the default length is used instead. */
export const EVENT_LENGTH_MAX_MS = 14 * 24 * 60 * MINUTE_MS;
/** ISO 8601, days to seconds: P1D, PT2H, PT2H30M, PT90M, PT7200S. */
const DURATION =
  /^P(?:(\d{1,3})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,5})M)?(?:(\d{1,7})(?:\.\d+)?S)?)?$/;

/**
 * An event's length from Meetup's `duration`, in milliseconds; the default
 * (three hours) when it is missing, zero, not a duration, or longer than
 * two weeks. Check-in and event fees both go by it, so an event ends at
 * the same moment for both.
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
