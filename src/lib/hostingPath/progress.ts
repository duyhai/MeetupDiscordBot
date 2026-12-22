import { countsAsAttended } from '../helpers/countedEvents.js';
import type { SnapshotReader } from '../repositories/postgresSnapshotRepository.js';

/** How many events someone attends before the quiz and co-hosting. */
export const EVENTS_NEEDED = 3;

/** The five steps, in order. */
export const PATH_STEPS = [
  'attend',
  'quiz',
  'cohost',
  'feedback',
  'request',
] as const;
export type PathStep = (typeof PATH_STEPS)[number];

export interface PathProgress {
  attended: number;
  needed: number;
  quizPassed: boolean;
  /** The first step not done. */
  current: PathStep;
}

/** Someone who is already a host skips to requesting their own events. */
export function pathProgress({
  attended,
  quizPassed,
  isHost,
}: {
  attended: number;
  quizPassed: boolean;
  isHost: boolean;
}): PathProgress {
  let current: PathStep = 'cohost';
  if (isHost) {
    current = 'request';
  } else if (attended < EVENTS_NEEDED) {
    current = 'attend';
  } else if (!quizPassed) {
    current = 'quiz';
  }
  return { attended, needed: EVENTS_NEEDED, quizPassed, current };
}

export type AttendanceStore = Pick<SnapshotReader, 'isReady' | 'memberEvents'>;

/**
 * Past events with a YES or ATTENDED RSVP, cancelled ones left out, from the
 * daily snapshot. Rejects when the snapshot cannot answer, including before
 * its first full pull: an empty list then would read as 0 events.
 */
export async function attendedCount(
  store: AttendanceStore,
  meetupMemberId: string,
): Promise<number> {
  if (!(await store.isReady())) {
    throw new Error('the event snapshot is not ready');
  }
  return (await store.memberEvents(meetupMemberId)).filter(countsAsAttended)
    .length;
}
