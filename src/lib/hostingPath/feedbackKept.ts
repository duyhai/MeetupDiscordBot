import dayjs from 'dayjs';

import { FEEDBACK_KEPT_MONTHS } from '../repositories/postgresFeedbackRepository.js';
import { tz } from '../../util/timezone.js';

/**
 * Feedback about an event before this moment is deleted, or will be within
 * the day: FEEDBACK_KEPT_MONTHS calendar months ago on the Pacific clock.
 * The same moment as the delete's own SQL (purge); a test holds them together.
 */
export function feedbackGoneBefore(now: Date): Date {
  // Counted as plain clock time, then read as Pacific again, so noon stays
  // noon whatever daylight saving did in between.
  const wall = 'YYYY-MM-DDTHH:mm:ss.SSS';
  return dayjs
    .tz(
      dayjs
        .utc(tz(dayjs(now)).format(wall))
        .subtract(FEEDBACK_KEPT_MONTHS, 'month')
        .format(wall),
      'America/Los_Angeles',
    )
    .toDate();
}
