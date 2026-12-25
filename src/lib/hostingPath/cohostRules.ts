import type { HostEvent } from '../hosts/hostEvents.js';
import type {
  CohostRequest,
  CohostStatus,
  Opening,
} from '../repositories/postgresCohostRepository.js';
import { EVENTS_NEEDED } from './progress.js';

/** Hosts one event may have, co-hosts included: Meetup's limit, as far as we know. */
export const MAX_HOSTS = 5;
/** Waiting requests one member may have at once. */
export const MAX_WAITING = 3;
/** Notes and comments, in code points. */
export const COHOST_TEXT_MAX = 1000;
/** Volunteering closes this long before the start. */
export const VOLUNTEER_CUTOFF_MS = 48 * 60 * 60 * 1000;
/** Waiting requests close this long before the start. */
export const REQUEST_CUTOFF_MS = 24 * 60 * 60 * 1000;

/** 'removing' too: until Meetup says they are gone, they are a co-host. */
const USES_A_SPOT: ReadonlySet<CohostStatus> = new Set<CohostStatus>([
  'accepting',
  'accepted',
  'needs_hand',
  'removing',
]);

/** What the rules about spots need of a request: nothing anybody wrote. */
export type SpotRequest = Pick<
  CohostRequest,
  'eventId' | 'meetupMemberId' | 'status'
>;

/** Taken on here as a co-host, or about to be. */
export const isTakenOn = (request: SpotRequest): boolean =>
  USES_A_SPOT.has(request.status);

/** An event's id and who hosts it, from any read of it. */
export interface EventHosts {
  id: string;
  hosts: { id: string }[];
}

/** The event's co-hosts taken on here: how many, and how many Meetup lists already. */
function taken(event: EventHosts, requests: SpotRequest[]) {
  const ids = requests
    .filter((r) => r.eventId === event.id && isTakenOn(r))
    .map((r) => r.meetupMemberId);
  const listed = ids.filter((id) => event.hosts.some((h) => h.id === id));
  return { count: ids.length, listed: listed.length };
}

/** Spots nobody has yet, with room for them under MAX_HOSTS. */
export function spotsLeft(
  event: EventHosts,
  opening: Opening,
  requests: SpotRequest[],
): number {
  const { count, listed } = taken(event, requests);
  const room = MAX_HOSTS - event.hosts.length - (count - listed);
  return Math.max(0, Math.min(opening.spots - count, room));
}

/** The most spots a host may set: co-hosts taken on here are among them. */
export function maxSpots(event: HostEvent, requests: CohostRequest[]): number {
  const { listed } = taken(event, requests);
  const others = event.hosts.length - listed;
  return Math.max(0, Math.min(MAX_HOSTS - 1, MAX_HOSTS - others));
}

/** False for a start that cannot be read. */
const startsAtLeast = (event: HostEvent, ms: number, now: Date) =>
  new Date(event.dateTime).getTime() - now.getTime() >= ms;

/** Whether people can still volunteer, spots aside: not cancelled, 2 days or more away. */
export const inTimeToVolunteer = (event: HostEvent, now: Date): boolean =>
  event.counted && startsAtLeast(event, VOLUNTEER_CUTOFF_MS, now);

/** Whether people waiting for this event can still be answered: not cancelled, a day or more away. */
export const inTimeToAnswer = (event: HostEvent, now: Date): boolean =>
  event.counted && startsAtLeast(event, REQUEST_CUTOFF_MS, now);

/** A reminder leaves the hosts at least this long to answer before the request closes. */
const ANSWER_TIME_MS = 12 * 60 * 60 * 1000;

/** Whether hosts reminded now still have time to answer: not cancelled, 36 hours or more away. */
export const worthReminding = (event: HostEvent, now: Date): boolean =>
  event.counted &&
  startsAtLeast(event, REQUEST_CUTOFF_MS + ANSWER_TIME_MS, now);

export function isOpen(
  event: HostEvent,
  opening: Opening | undefined,
  requests: SpotRequest[],
  now: Date,
): boolean {
  return (
    opening !== undefined &&
    inTimeToVolunteer(event, now) &&
    spotsLeft(event, opening, requests) > 0
  );
}

/**
 * A pending request whose event starts within a day reads as closed; nothing
 * has to run for it. So does one whose event was cancelled or is no longer
 * upcoming (`event` undefined). Never call it when the events could not be read.
 */
export function hasLapsed(
  request: Pick<CohostRequest, 'status'>,
  event: HostEvent | undefined,
  now: Date,
): boolean {
  return (
    request.status === 'pending' &&
    !(event !== undefined && inTimeToAnswer(event, now))
  );
}

/** Longer than the events list may lag behind Meetup, and behind a recreated event. */
export const SETTLED_MS = 10 * 60 * 1000;

/**
 * A lapsed request that may be closed for good. One that changed minutes
 * ago may be on a recreated event the events list does not have yet.
 */
export function closedForGood(
  request: CohostRequest,
  event: HostEvent | undefined,
  now: Date,
): boolean {
  return (
    hasLapsed(request, event, now) &&
    now.getTime() - request.updatedAt.getTime() >= SETTLED_MS
  );
}

export type VolunteerBlock =
  | 'not-ready'
  | 'suspended'
  | 'banned'
  | 'already-host'
  | 'closed'
  | 'unavailable';

/** What decides if someone may volunteer; undefined is "could not be read". */
export interface VolunteerFacts {
  isHost: boolean;
  attended: number | undefined;
  quizPassed: boolean | undefined;
  suspended: boolean | undefined;
  banned: boolean | undefined;
}

/** The path's first two steps; hosts skip them. undefined: could not be read. */
export function isReady(
  facts: Pick<VolunteerFacts, 'isHost' | 'attended' | 'quizPassed'>,
): boolean | undefined {
  if (facts.isHost) {
    return true;
  }
  if (facts.attended === undefined || facts.quizPassed === undefined) {
    return undefined;
  }
  return facts.attended >= EVENTS_NEEDED && facts.quizPassed;
}

/** Why this member may not volunteer for this event; undefined when they may. */
export function volunteerBlock(
  facts: VolunteerFacts,
  event: HostEvent,
  memberId: string,
  open: boolean,
): VolunteerBlock | undefined {
  const ready = isReady(facts);
  if (
    ready === undefined ||
    facts.suspended === undefined ||
    facts.banned === undefined
  ) {
    return 'unavailable';
  }
  if (facts.banned) {
    return 'banned';
  }
  if (facts.suspended) {
    return 'suspended';
  }
  if (event.hosts.some((h) => h.id === memberId)) {
    return 'already-host';
  }
  if (!ready) {
    return 'not-ready';
  }
  return open ? undefined : 'closed';
}
