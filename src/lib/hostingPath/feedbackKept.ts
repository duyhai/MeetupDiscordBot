import dayjs from 'dayjs';

import { countsAsHosted } from '../helpers/countedEvents.js';
import { FEEDBACK_KEPT_MONTHS } from '../repositories/postgresFeedbackRepository.js';
import type { PostgresSnapshotRepository } from '../repositories/postgresSnapshotRepository.js';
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

/**
 * Which of these members co-hosted: a past event that counts as hosted, with
 * at least one other host. Decides whether "has co-hosted" is kept about
 * someone nobody answered about. Rejects before the first full pull of
 * events, when an empty list means nothing.
 */
export async function coHostsAmong(
  events: Pick<PostgresSnapshotRepository, 'isReady' | 'hostedWith'>,
  memberIds: string[],
): Promise<string[]> {
  if (!(await events.isReady())) {
    throw new Error('the event snapshot is not ready');
  }
  const shared = (await events.hostedWith(memberIds)).filter(
    (event) => countsAsHosted(event) && event.hostIds.length > 1,
  );
  return memberIds.filter((id) =>
    shared.some((event) => event.hostIds.includes(id)),
  );
}
