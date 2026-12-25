/**
 * The ways in to check-in from the host site: which of a person's events
 * show a button or a strip on Home, which ended ones still wait to be
 * finished, and which past ones My hosting opens. Reads only.
 *
 * Nothing here can break a page: every read has a time limit, and one that
 * fails leaves its part out. The switch is asked first, for this very
 * person, with the same question the check-in page asks; a "no", or a
 * switch that cannot be read, reads nothing else and shows nothing.
 */
import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import type { GroupEventFilter } from '../client/meetup/types.js';
import type { DecidingFeatureService } from '../features/service.js';
import { EventNotFoundError } from '../fees/rsvpRead.js';
import type { HostEvent } from '../hosts/hostEvents.js';
import {
  CHANGE_WINDOW_MS,
  CheckinEvent,
  DEFAULT_EVENT_LENGTH_MS,
  OPENS_BEFORE_START_MS,
  buildCheckinView,
  leftToMark,
  phaseOf,
} from './service.js';
import { pacificDate, pacificMidnight } from './when.js';
import { CHECKIN_ID, CheckinEventState, CheckinMark } from './types.js';

const logger = new Logger({ name: 'checkinEntry' });

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long Home waits for each round of reads. */
const READ_DEADLINE_MS = 4_000;
/**
 * How many days back the group's list goes: the 7 days marks can change,
 * and up to 3 days an event may run (meetupEvent.ts).
 */
const DAYS_BACK = 10;
/**
 * At most this many of a person's started events are looked up at once,
 * latest first: each costs a Meetup read. Finishing one makes room.
 */
const STARTED_MAX = 8;

export interface CheckinWho {
  meetupMemberId: string;
  leadership: boolean;
}

export interface CheckinEntryDeps {
  /** `decide`, not `enabled`: the page's own question. */
  features: Pick<DecidingFeatureService, 'decide'>;
  /** The group's events, kept 5 minutes per filter. */
  groupEvents: (filter: GroupEventFilter) => Promise<HostEvent[]>;
  /** One event's list, as the check-in page reads it. */
  event: (eventId: string) => Promise<CheckinEvent>;
  store: () => Promise<{
    stateOf(eventId: string): Promise<CheckinEventState>;
    marksOf(eventId: string): Promise<CheckinMark[]>;
  }>;
  /** From when our own no-show marks count in the staff numbers; undefined while they do not. */
  countedSince: () => Promise<Date | undefined>;
  now?: () => Date;
  deadlineMs?: number;
}

/** An event of theirs that has not ended. */
export interface CheckinAhead {
  event: HostEvent;
  phase: 'before' | 'open';
  startsAt: Date;
  opensAt: Date;
  /** From midnight (Pacific) of the day check-in opens, until the event ends. */
  onTheDay: boolean;
}

/** An event of theirs that ended, with check-in not finished. */
export interface CheckinToFinish {
  event: HostEvent;
  /** People this person still has to mark. */
  left: number;
  closesAt: Date;
  /** Whether a no-show marked here counts in the staff numbers. */
  countsHere: boolean;
}

export interface CheckinOnHome {
  /** By event id, soonest first. */
  ahead: Map<string, CheckinAhead>;
  /** Latest first. */
  toFinish: CheckinToFinish[];
  /** Events known to have ended: no longer "upcoming", whatever a kept list says. */
  over: Set<string>;
}

export interface CheckinOnHistory {
  /** Ids of the events whose marks can still be changed. */
  open: Set<string>;
  countsHere: (event: HostEvent) => boolean;
}

const nothing = (): CheckinOnHome => ({
  ahead: new Map(),
  toFinish: [],
  over: new Set(),
});

const nowOf = (deps: CheckinEntryDeps) => (deps.now ?? (() => new Date()))();

/** `read` within the limit; undefined, and one line in the log, when it fails. */
async function quietly<T>(
  deps: CheckinEntryDeps,
  what: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await withDeadline(deps.deadlineMs ?? READ_DEADLINE_MS, read);
  } catch (error: unknown) {
    logger.warn(
      `Check-in entry, ${what} not read: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

const included = async (deps: CheckinEntryDeps, who: CheckinWho) =>
  (await quietly(deps, 'switch', () =>
    deps.features.decide('check-in', who),
  )) === true;

const startOf = (event: HostEvent) => new Date(event.dateTime);

function aheadOf(
  event: HostEvent,
  startsAt: Date,
  phase: 'before' | 'open',
  now: Date,
): CheckinAhead {
  const opensAt = new Date(startsAt.getTime() - OPENS_BEFORE_START_MS);
  return {
    event,
    phase,
    startsAt,
    opensAt,
    onTheDay: pacificDate(now) >= pacificDate(opensAt),
  };
}

/** What Home shows for one event; undefined: nothing, and Home stays as it is. */
type Standing =
  | { ahead: CheckinAhead }
  | { over: true; toFinish?: Omit<CheckinToFinish, 'countsHere'> }
  | undefined;

async function standingOf(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  event: HostEvent,
  now: Date,
): Promise<Standing> {
  const listedStart = startOf(event);
  if (now.getTime() < listedStart.getTime() - OPENS_BEFORE_START_MS) {
    return { ahead: aheadOf(event, listedStart, 'before', now) };
  }
  const started = now >= listedStart;
  const state = started
    ? await quietly(deps, 'state', async () =>
        (await deps.store()).stateOf(event.id),
      )
    : undefined;
  if (state && state.finishedAt !== null) {
    return { over: true };
  }
  let live: CheckinEvent;
  try {
    live = await withDeadline(deps.deadlineMs ?? READ_DEADLINE_MS, () =>
      deps.event(event.id),
    );
  } catch (error: unknown) {
    if (error instanceof EventNotFoundError) {
      return undefined;
    }
    logger.warn(
      `Check-in entry, event not read: ${error instanceof Error ? error.name : 'Error'}`,
    );
    // The end is not known: open for as long as an event usually runs.
    const usualEnd = new Date(listedStart.getTime() + DEFAULT_EVENT_LENGTH_MS);
    return now < usualEnd
      ? { ahead: aheadOf(event, listedStart, 'open', now) }
      : undefined;
  }
  if (live.cancelled || !live.hostIds.includes(who.meetupMemberId)) {
    return undefined;
  }
  // The event itself is newer than the kept list: it may have been moved.
  const phase = phaseOf(live.startsAt, live.endsAt, now);
  if (phase === 'before' || phase === 'open') {
    return { ahead: aheadOf(event, live.startsAt, phase, now) };
  }
  if (phase === 'closed') {
    return { over: true };
  }
  const marks = state
    ? await quietly(deps, 'marks', async () =>
        (await deps.store()).marksOf(event.id),
      )
    : undefined;
  if (state === undefined || marks === undefined) {
    return undefined;
  }
  const view = buildCheckinView({
    eventId: event.id,
    event: live,
    marks,
    state,
    // Who was photo-checked changes where a person is listed, not whether
    // they still need a mark.
    checked: new Set(),
    photos: new Set(),
    now,
  });
  return view.total === 0
    ? { over: true }
    : {
        over: true,
        toFinish: {
          event,
          left: leftToMark(view, who.meetupMemberId).length,
          closesAt: view.closesAt,
        },
      };
}

/** This person's events, from the group's one shared list and their own. */
async function eventsOf(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  now: Date,
  own: Promise<HostEvent[]> | undefined,
): Promise<HostEvent[]> {
  // The same filter all day and for everyone, so the list is read once
  // every 5 minutes however many people open Home.
  const since = pacificMidnight(new Date(now.getTime() - DAYS_BACK * DAY_MS));
  const [group, mine] = await Promise.all([
    quietly(deps, 'group events', () =>
      deps.groupEvents({
        status: ['ACTIVE', 'PAST'],
        afterDateTime: since.toISOString(),
      }),
    ),
    // Home itself says so when their own list cannot be read.
    (own ?? Promise.resolve<HostEvent[]>([])).catch((): HostEvent[] => []),
  ]);
  const byId = new Map(
    [
      ...mine,
      ...(group ?? []).filter((event) =>
        event.hosts.some((host) => host.id === who.meetupMemberId),
      ),
    ]
      .filter(
        (event) =>
          CHECKIN_ID.test(event.id) && !Number.isNaN(startOf(event).getTime()),
      )
      .map((event) => [event.id, event]),
  );
  return [...byId.values()].sort(
    (a, b) => startOf(a).getTime() - startOf(b).getTime(),
  );
}

/**
 * What check-in adds to Home. `own` is the person's own upcoming list where
 * the page reads one anyway. Never rejects.
 */
export async function homeCheckins(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  own?: Promise<HostEvent[]>,
): Promise<CheckinOnHome> {
  // Not waited for when the switch says no: a rejection is still handled.
  own?.catch(() => undefined);
  if (!(await included(deps, who))) {
    return nothing();
  }
  const now = nowOf(deps);
  const events = await eventsOf(deps, who, now, own);
  const started = events.filter((event) => startOf(event) <= now);
  const looked = [
    ...started.slice(-STARTED_MAX),
    ...events.filter((event) => startOf(event) > now),
  ];
  const standings = await Promise.all(
    looked.map((event) => standingOf(deps, who, event, now)),
  );
  const home = nothing();
  const waiting: Omit<CheckinToFinish, 'countsHere'>[] = [];
  standings.forEach((standing, i) => {
    if (standing === undefined) {
      return;
    }
    if ('ahead' in standing) {
      home.ahead.set(looked[i].id, standing.ahead);
      return;
    }
    home.over.add(looked[i].id);
    if (standing.toFinish) {
      waiting.unshift(standing.toFinish);
    }
  });
  if (waiting.length > 0) {
    const counts = await countsHereOf(deps);
    home.toFinish = waiting.map((one) => ({
      ...one,
      countsHere: counts(one.event),
    }));
  }
  return home;
}

/** Unreadable is "not counted": the note asking for both marks stays. */
async function countsHereOf(
  deps: CheckinEntryDeps,
): Promise<(event: HostEvent) => boolean> {
  const since = await quietly(deps, 'no-show switch', deps.countedSince);
  return (event) => since !== undefined && startOf(event) > since;
}

/**
 * What check-in adds to My hosting; undefined when it is not for this
 * person. An event is open for 7 days from its start, which is never longer
 * than its marks can be changed. Never rejects.
 */
export async function historyCheckins(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  past: readonly HostEvent[],
): Promise<CheckinOnHistory | undefined> {
  if (!(await included(deps, who))) {
    return undefined;
  }
  const now = nowOf(deps).getTime();
  return {
    open: new Set(
      past
        .filter((event) => {
          const start = startOf(event).getTime();
          return (
            CHECKIN_ID.test(event.id) &&
            start <= now &&
            now < start + CHANGE_WINDOW_MS
          );
        })
        .map((event) => event.id),
    ),
    countsHere: await countsHereOf(deps),
  };
}
