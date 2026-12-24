/**
 * Every co-host request, sorted for leadership: which list it is in, and
 * what comes first. Pure rules; the reads are in
 * repositories/postgresCohostOverviewRepository.ts.
 */
import type { HostEvent } from '../hosts/hostEvents.js';
import type { CohostRequest } from '../repositories/postgresCohostRepository.js';
import { isStuck } from './changeHosts.js';
import { hasLapsed } from './cohostRules.js';
import {
  FeedbackStep,
  PATH_STEPS,
  PathStep,
  pathProgress,
} from './progress.js';

/** An event as the bot last stored it, never read from Meetup for this. */
export interface OverviewEvent extends HostEvent {
  /** Cancelled or deleted on Meetup. */
  gone: boolean;
}

/** One request, without anything anybody wrote. */
export interface OverviewRow extends Pick<
  CohostRequest,
  'id' | 'status' | 'leaving' | 'createdAt' | 'updatedAt'
> {
  /** undefined: the bot has not stored this event (yet). */
  event: OverviewEvent | undefined;
}

export const REQUEST_LISTS = ['open', 'accepted', 'closed'] as const;
export type RequestList = (typeof REQUEST_LISTS)[number];

const startOf = (event: OverviewEvent) => new Date(event.dateTime).getTime();

/** Still to happen. An event the bot has not stored counts: it may be new. */
export const isComing = (event: OverviewEvent | undefined, now: Date) =>
  event === undefined || (!event.gone && startOf(event) > now.getTime());

/** Closed on its own (hasLapsed), but never because its event is not stored. */
export const lapsedHere = (row: OverviewRow, now: Date): boolean =>
  row.event !== undefined &&
  hasLapsed(row, row.event.gone ? undefined : row.event, now);

/**
 * open: someone still has to do something. closed: ended, or nothing can be
 * done any more. The same cut-offs as the request's own page.
 */
export function listOf(row: OverviewRow, now: Date): RequestList {
  switch (row.status) {
    case 'accepted':
      return 'accepted';
    case 'pending':
      return lapsedHere(row, now) ? 'closed' : 'open';
    case 'needs_hand':
    case 'accepting':
    case 'removing':
      return isComing(row.event, now) ? 'open' : 'closed';
    default:
      return 'closed';
  }
}

/** 0: a change on Meetup did not finish. 1: waits for an answer. 2: being changed right now. */
function urgency(row: OverviewRow, now: Date): 0 | 1 | 2 {
  if (row.status === 'needs_hand' || isStuck(row, now)) {
    return 0;
  }
  return row.status === 'pending' ? 1 : 2;
}

/** Sooner first; an event that is not stored last. */
const byStart = (a: OverviewRow, b: OverviewRow): number => {
  if (a.event === undefined || b.event === undefined) {
    return Number(a.event === undefined) - Number(b.event === undefined);
  }
  return startOf(a.event) - startOf(b.event);
};
const byId = (a: OverviewRow, b: OverviewRow) => Number(a.id) - Number(b.id);

/**
 * THE rule for "most urgent first", the only place that decides it: changes
 * that did not finish, then whoever has waited longest for an answer. A tie
 * goes to the sooner event, then to the older request. Someone being added
 * or removed right now comes last: nobody has to do anything.
 */
const byUrgency = (now: Date) => (a: OverviewRow, b: OverviewRow) =>
  urgency(a, now) - urgency(b, now) ||
  a.createdAt.getTime() - b.createdAt.getTime() ||
  byStart(a, b) ||
  byId(a, b);
/** The same rule, in words, for the page. */
export const URGENCY_RULE =
  'Changes that did not finish come first, then whoever has waited longest.';

/** Coming events soonest first, then the past and cancelled ones, latest first. */
const byEvent = (now: Date) => (a: OverviewRow, b: OverviewRow) => {
  const coming = isComing(a.event, now);
  if (coming !== isComing(b.event, now)) {
    return coming ? -1 : 1;
  }
  return (coming ? byStart(a, b) : byStart(b, a)) || byId(a, b);
};

const byLastChange = (a: OverviewRow, b: OverviewRow) =>
  b.updatedAt.getTime() - a.updatedAt.getTime() || byId(b, a);

/** Every request in its one list, in the order the page shows. */
export function listsOf(
  rows: OverviewRow[],
  now: Date,
): Record<RequestList, OverviewRow[]> {
  const lists: Record<RequestList, OverviewRow[]> = {
    open: [],
    accepted: [],
    closed: [],
  };
  rows.forEach((row) => lists[listOf(row, now)].push(row));
  lists.open.sort(byUrgency(now));
  lists.accepted.sort(byEvent(now));
  lists.closed.sort(byLastChange);
  return lists;
}

/** People who stand at the same place on the hosting path. */
export interface StepGroup {
  /** At most EVENTS_NEEDED: more says nothing new. */
  attended: number;
  quizPassed: boolean;
  isHost: boolean;
  feedback: FeedbackStep;
  people: number;
}

/** How many people are at each step, each placed by pathProgress like on their own page. */
export function peopleAtSteps(groups: StepGroup[]): Record<PathStep, number> {
  const steps = Object.fromEntries(
    PATH_STEPS.map((step) => [step, 0]),
  ) as Record<PathStep, number>;
  groups.forEach(({ people, ...person }) => {
    steps[pathProgress(person).current] += people;
  });
  return steps;
}
