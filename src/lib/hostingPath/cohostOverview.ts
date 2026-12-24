/**
 * Every co-host request, sorted for leadership: which list it is in, and
 * what comes first. Pure rules; the reads are in
 * repositories/postgresCohostOverviewRepository.ts.
 */
import type { HostEvent } from '../hosts/hostEvents.js';
import type { CohostRequest } from '../repositories/postgresCohostRepository.js';
import { isStuck } from './changeHosts.js';
import { REQUEST_CUTOFF_MS, hasLapsed } from './cohostRules.js';
import { FeedbackStep, PATH_STEPS, PathStep, stepToDo } from './progress.js';

/** An event as the bot last stored it, never read from Meetup for this. */
export interface OverviewEvent extends HostEvent {
  /** Cancelled or deleted on Meetup. */
  gone: boolean;
  /** When it was cancelled, deleted or renamed to say so; undefined: not, or not known. */
  offAt?: Date;
}

/** One request, without anything anybody wrote. */
export interface OverviewRow extends Pick<
  CohostRequest,
  'id' | 'status' | 'leaving' | 'createdAt' | 'updatedAt'
> {
  /** undefined: the bot has not stored this event. */
  event: OverviewEvent | undefined;
  /** Not stored, and it should be by now (isMissing). */
  missing: boolean;
}

export const REQUEST_LISTS = ['open', 'accepted', 'closed'] as const;
export type RequestList = (typeof REQUEST_LISTS)[number];

const startOf = (event: OverviewEvent) => new Date(event.dateTime).getTime();

/**
 * An event that is not stored may be new, but only until the bot reads
 * Meetup again. A read that began after the request was made, or moved to a
 * recreated event, would have stored it.
 */
export const isMissing = (
  event: OverviewEvent | undefined,
  updatedAt: Date,
  eventsReadAt: Date | undefined,
): boolean =>
  event === undefined && eventsReadAt !== undefined && eventsReadAt > updatedAt;

/** Still to happen. An event that is not stored, but may be new, counts. */
export function isComing({ event, missing }: OverviewRow, now: Date): boolean {
  if (event === undefined) {
    return !missing;
  }
  return !event.gone && startOf(event) > now.getTime();
}

/** Closed on its own (hasLapsed), but never because its event may be new. */
export const lapsedHere = (row: OverviewRow, now: Date): boolean =>
  (row.event !== undefined || row.missing) &&
  hasLapsed(row, row.event?.gone ? undefined : row.event, now);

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
      return isComing(row, now) ? 'open' : 'closed';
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
  const coming = isComing(a, now);
  if (coming !== isComing(b, now)) {
    return coming ? -1 : 1;
  }
  return (coming ? byStart(a, b) : byStart(b, a)) || byId(a, b);
};

/**
 * When a closed request closed. Nothing is written when one runs out of
 * time: that is 24 hours before its event (for a change that did not
 * finish, the start), or when the event was called off, if that came first.
 * Every other one closed with its last change, and so does one whose event
 * went at a time nobody knows.
 */
export function closedAt(row: OverviewRow, now: Date): Date {
  const { status, event, createdAt, updatedAt } = row;
  const waited = status === 'pending' || status === 'lapsed';
  const unfinished =
    status === 'needs_hand' || status === 'accepting' || status === 'removing';
  if (event === undefined || !(waited || unfinished)) {
    return updatedAt;
  }
  const ended = Math.min(
    startOf(event) - (waited ? REQUEST_CUTOFF_MS : 0),
    event.offAt?.getTime() ?? Infinity,
  );
  return ended <= (status === 'lapsed' ? updatedAt : now).getTime()
    ? new Date(Math.max(ended, createdAt.getTime()))
    : updatedAt;
}

const byClosed = (now: Date) => (a: OverviewRow, b: OverviewRow) =>
  closedAt(b, now).getTime() - closedAt(a, now).getTime() || byId(b, a);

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
  lists.closed.sort(byClosed(now));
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

/** How many people are at each step, each placed as on their own page. */
export function peopleAtSteps(groups: StepGroup[]): Record<PathStep, number> {
  const steps = Object.fromEntries(
    PATH_STEPS.map((step) => [step, 0]),
  ) as Record<PathStep, number>;
  groups.forEach(({ people, ...person }) => {
    steps[stepToDo(person)] += people;
  });
  return steps;
}
