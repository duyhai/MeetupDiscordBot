import { countsAsAttended, countsAsHosted } from '../helpers/countedEvents.js';
import type {
  HostedWith,
  SnapshotReader,
} from '../repositories/postgresSnapshotRepository.js';
import { feedbackGoneBefore } from './feedbackKept.js';
import { ASK_WITHIN_DAYS } from './feedbackTick.js';

const DAY_MS = 24 * 60 * 60 * 1000;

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

/**
 * Where the feedback step is. none: nobody was asked about them. waiting:
 * a host was asked and can still answer. done: a host answered. passed:
 * every ask closed with no answer, so the step is not needed.
 */
export type FeedbackStep = 'none' | 'waiting' | 'done' | 'passed';

/**
 * Any answer: done, for good; a later ask never reopens the step. Else any
 * open ask: waiting. Else asked but closed: passed. Only whether each ask
 * was answered comes in, never which answer.
 */
export function feedbackStep(
  asks: { answered: boolean; closesAt: Date }[],
  now: Date,
): FeedbackStep {
  if (asks.length === 0) {
    return 'none';
  }
  if (asks.some((ask) => ask.answered)) {
    return 'done';
  }
  return asks.some((ask) => ask.closesAt > now) ? 'waiting' : 'passed';
}

/**
 * The feedback step for one person, from the store's reads made for their
 * own page, with the event a host is still asked about while waiting.
 *
 * Feedback is deleted after 12 months, and that must not undo a step. An
 * answer that was deleted is still 'done' (feedbackDone). With nothing else
 * left, an event they co-hosted long enough ago that its questions are gone
 * reads as 'passed', as an unanswered one did before. `hosted` is their
 * hosting record, read only once something can have been deleted. Rejects
 * when a read it needs does.
 */
export async function feedbackOf(
  store: {
    progressOf: (
      memberId: string,
    ) => Promise<{ eventTitle: string; answered: boolean; closesAt: Date }[]>;
    feedbackDone: (memberId: string) => Promise<boolean>;
    startedAt: () => Promise<Date>;
  },
  hosted: (memberId: string) => Promise<HostedWith[]>,
  memberId: string,
  now: Date,
): Promise<{ step: FeedbackStep; eventTitle?: string }> {
  const asks = await store.progressOf(memberId);
  const step = feedbackStep(asks, now);
  if (step !== 'done' && (await store.feedbackDone(memberId))) {
    return { step: 'done' };
  }
  if (step === 'none') {
    // Leadership can ask about an event from just before the start.
    const from = new Date(
      (await store.startedAt()).getTime() - ASK_WITHIN_DAYS * DAY_MS,
    );
    const until = feedbackGoneBefore(now);
    const askedOnce =
      from < until &&
      (await hosted(memberId)).some(
        (event) =>
          countsAsHosted(event) &&
          event.hostIds.includes(memberId) &&
          event.hostIds.length > 1 &&
          new Date(event.dateTime) >= from &&
          new Date(event.dateTime) < until,
      );
    return { step: askedOnce ? 'passed' : 'none' };
  }
  const open = asks.find((ask) => !ask.answered && ask.closesAt > now);
  return step === 'waiting' && open
    ? { step, eventTitle: open.eventTitle }
    : { step };
}

/**
 * Someone who is already a host skips to requesting their own events.
 * Once a host was asked about them they have co-hosted, whatever the
 * earlier steps say: waiting is the feedback step, done and passed go on
 * to their own event.
 */
export function pathProgress({
  attended,
  quizPassed,
  isHost,
  feedback = 'none',
}: {
  attended: number;
  quizPassed: boolean;
  isHost: boolean;
  feedback?: FeedbackStep;
}): PathProgress {
  let current: PathStep = 'cohost';
  if (feedback === 'waiting') {
    current = 'feedback';
  } else if (feedback !== 'none' || isHost) {
    current = 'request';
  } else if (attended < EVENTS_NEEDED) {
    current = 'attend';
  } else if (!quizPassed) {
    current = 'quiz';
  }
  return { attended, needed: EVENTS_NEEDED, quizPassed, current };
}

/** The feedback steps that mean a host was asked about them. */
const COHOSTED: readonly FeedbackStep[] = ['waiting', 'done', 'passed'];

/**
 * Steps 1 to 3 are done: enough events attended, the quiz passed, and a
 * host was asked about them (so they have co-hosted). The feedback step
 * never holds it back: waiting, answered and "not needed" all open their
 * own event request. The one rule for who, not yet a host, may ask for
 * their own event on the site.
 */
export function canRequestOwnEvent({
  attended,
  quizPassed,
  feedback,
}: {
  attended: number;
  quizPassed: boolean;
  feedback: FeedbackStep;
}): boolean {
  // Only what is known to be good opens it: anything else, a value of the
  // wrong kind included, is closed.
  return (
    typeof attended === 'number' &&
    Number.isFinite(attended) &&
    attended >= EVENTS_NEEDED &&
    quizPassed === true &&
    COHOSTED.includes(feedback)
  );
}

/**
 * The step someone has to do next: what their own page marks and what
 * leadership counts. A host, or all of steps 1 to 3 done: the feedback step
 * or their own event. A host asked about someone who still owes step 1 or 2
 * does not skip it: the form would refuse them, so that step is the one.
 */
export function stepToDo(person: {
  attended: number;
  quizPassed: boolean;
  isHost: boolean;
  feedback: FeedbackStep;
}): PathStep {
  const feedback =
    person.isHost || canRequestOwnEvent(person) ? person.feedback : 'none';
  return pathProgress({ ...person, feedback }).current;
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
