/**
 * The ways in to check-in from the host site: which of a person's events
 * show a button or a strip on Home, which ended ones still wait to be
 * finished, and which past ones My hosting opens. Reads only.
 *
 * Nothing here can break a page or hold it up: one time limit goes around
 * everything read for it. When it runs out, what is known by then is shown.
 * A read that fails leaves its part out. The switch is asked first, for this very
 * person, with the same question the check-in page asks; a "no", or a
 * switch that cannot be read, reads nothing else and shows nothing. Only
 * the second is "not read" to Home.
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
/**
 * How long a page waits for check-in: all of its reads together. Home gives
 * event fees what is left of the same time (hostPages.ts).
 */
export const READ_DEADLINE_MS = 4_000;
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
  /**
   * False when something could not be read in time: nothing to finish is
   * then no answer. True for someone the switch leaves out.
   */
  read: boolean;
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
  read: true,
});

const nowOf = (deps: CheckinEntryDeps) => (deps.now ?? (() => new Date()))();

const failed = (what: string, error: unknown) =>
  logger.warn(
    `Check-in entry, ${what} not read: ${error instanceof Error ? error.name : 'Error'}`,
  );

/** True once the page has its answer: nothing more is read for it. */
interface Look {
  over: boolean;
  /** Something that decides what waits could not be read. */
  missed: boolean;
}

/** The switch's answer for this person, from earlier in the same request. */
export interface CheckinAsked {
  on: boolean;
  /** It could not be read: `on` is then false, and no answer. */
  unread?: boolean;
  /** How long that took: it counts towards the page's one time limit. */
  tookMs: number;
}

/**
 * The deps for a page that has the switch's answer already: it is not asked
 * twice, and its wait is part of the limit. Undefined when the answer was no;
 * a switch that could not be read stays unreadable.
 */
export function alreadyAsked(
  deps: CheckinEntryDeps,
  asked: CheckinAsked | undefined,
): CheckinEntryDeps | undefined {
  if (asked === undefined) {
    return deps;
  }
  return asked.on || asked.unread
    ? {
        ...deps,
        features: {
          decide: async () => {
            if (asked.unread) {
              throw new Error('the switch was not read');
            }
            return true;
          },
        },
        deadlineMs: Math.max(
          0,
          (deps.deadlineMs ?? READ_DEADLINE_MS) - asked.tookMs,
        ),
      }
    : undefined;
}

/** `read`'s answer; undefined, and one line in the log, when it fails. */
async function quietly<T>(
  look: Look,
  what: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  if (look.over) {
    return undefined;
  }
  try {
    return await read();
  } catch (error: unknown) {
    failed(what, error);
    return undefined;
  }
}

/** `work`, or as much of it as fits in the time limit. Never rejects. */
async function inTime(
  deps: CheckinEntryDeps,
  work: (look: Look) => Promise<void>,
): Promise<void> {
  const look: Look = { over: false, missed: false };
  try {
    await withDeadline(deps.deadlineMs ?? READ_DEADLINE_MS, () => work(look));
  } catch (error: unknown) {
    failed('everything', error);
  } finally {
    look.over = true;
  }
}

/** The switch's answer; undefined when it cannot be read. */
const included = (deps: CheckinEntryDeps, look: Look, who: CheckinWho) =>
  quietly(look, 'switch', () => deps.features.decide('check-in', who));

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

/** From the kept list alone, for an event whose own list is not read (yet). */
function listedStanding(event: HostEvent, now: Date): Standing {
  const startsAt = startOf(event);
  if (now.getTime() < startsAt.getTime() - OPENS_BEFORE_START_MS) {
    return { ahead: aheadOf(event, startsAt, 'before', now) };
  }
  // The end is not known: open for as long as an event usually runs.
  return now.getTime() < startsAt.getTime() + DEFAULT_EVENT_LENGTH_MS
    ? { ahead: aheadOf(event, startsAt, 'open', now) }
    : undefined;
}

async function standingOf(
  deps: CheckinEntryDeps,
  look: Look,
  who: CheckinWho,
  event: HostEvent,
  now: Date,
  countedSince: () => Promise<Date | undefined>,
): Promise<Standing> {
  const listedStart = startOf(event);
  if (now.getTime() < listedStart.getTime() - OPENS_BEFORE_START_MS) {
    return listedStanding(event, now);
  }
  const started = now >= listedStart;
  const state = started
    ? await quietly(look, 'state', async () =>
        (await deps.store()).stateOf(event.id),
      )
    : undefined;
  if (state && state.finishedAt !== null) {
    return { over: true };
  }
  if (look.over) {
    return undefined;
  }
  let live: CheckinEvent;
  try {
    live = await deps.event(event.id);
  } catch (error: unknown) {
    if (error instanceof EventNotFoundError) {
      return undefined;
    }
    failed('event', error);
    look.missed = true;
    return listedStanding(event, now);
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
    ? await quietly(look, 'marks', async () =>
        (await deps.store()).marksOf(event.id),
      )
    : undefined;
  if (state === undefined || marks === undefined) {
    look.missed = true;
    return undefined;
  }
  // A no-show on Meetup is as good as a mark here, once both count: asked
  // only when there is one.
  const since = [...(live.meetupSays?.values() ?? [])].includes('no-show')
    ? await countedSince()
    : undefined;
  const view = buildCheckinView({
    eventId: event.id,
    event: live,
    marks,
    state,
    // Who was photo-checked changes where a person is listed, not whether
    // they still need a mark.
    checked: new Set(),
    photos: new Set(),
    noShows: since && { since, decisions: [], forgiveness: [] },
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

/**
 * What check-in adds to Home. `own` is the person's own upcoming list where
 * the page reads one anyway. Never rejects, and never takes longer than the
 * time limit.
 */
export async function homeCheckins(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  own?: Promise<HostEvent[]>,
): Promise<CheckinOnHome> {
  // Not waited for when the switch says no: a rejection is still handled.
  own?.catch(() => undefined);
  const now = nowOf(deps);
  /** Everything looked at, filled in as answers arrive. */
  const known = new Map<string, { event: HostEvent; standing: Standing }>();
  let counts: (event: HostEvent) => boolean = () => false;
  let counted: Promise<Date | undefined> | undefined;
  // Until every read is in, the switch first. Running out of time leaves it so.
  let read = false;

  await inTime(deps, async (look) => {
    const on = await included(deps, look, who);
    if (!on) {
      read = on === false;
      return;
    }
    /** Asked once, and only when something on Home depends on it. */
    const countedSince = () => {
      counted ??= quietly(look, 'no-show switch', deps.countedSince);
      return counted;
    };
    const lookAt = async (events: HostEvent[]) => {
      const fresh = events.filter(
        (event) =>
          CHECKIN_ID.test(event.id) &&
          !Number.isNaN(startOf(event).getTime()) &&
          !known.has(event.id),
      );
      const started = (event: HostEvent) => startOf(event) <= now;
      const room =
        STARTED_MAX -
        [...known.values()].filter(({ event }) => started(event)).length;
      const latestFirst = fresh
        .filter(started)
        .sort((a, b) => startOf(b).getTime() - startOf(a).getTime());
      if (latestFirst.length > Math.max(0, room)) {
        look.missed = true;
      }
      await Promise.all(
        [
          ...latestFirst.slice(0, Math.max(0, room)),
          ...fresh.filter((event) => !started(event)),
        ].map(async (event) => {
          // The list's word, until the event itself is read.
          const one = { event, standing: listedStanding(event, now) };
          known.set(event.id, one);
          one.standing = await standingOf(
            deps,
            look,
            who,
            event,
            now,
            countedSince,
          );
          if (one.standing && 'toFinish' in one.standing) {
            counts = countsHereOf(await countedSince());
          }
        }),
      );
    };
    // The same filter all day and for everyone, so the list is read once
    // every 5 minutes however many people open Home.
    const since = pacificMidnight(new Date(now.getTime() - DAYS_BACK * DAY_MS));
    await Promise.all([
      quietly(look, 'group events', () =>
        deps.groupEvents({
          status: ['ACTIVE', 'PAST'],
          afterDateTime: since.toISOString(),
        }),
      ).then((group) => {
        if (group === undefined) {
          look.missed = true;
        }
        return lookAt(
          (group ?? []).filter((event) =>
            event.hosts.some((host) => host.id === who.meetupMemberId),
          ),
        );
      }),
      // Home itself says so when their own list cannot be read.
      (own ?? Promise.resolve<HostEvent[]>([]))
        .catch((): HostEvent[] => [])
        .then(lookAt),
    ]);
    read = !look.missed;
  });

  const home = { ...nothing(), read };
  const soonestFirst = [...known.values()].sort(
    (a, b) => startOf(a.event).getTime() - startOf(b.event).getTime(),
  );
  for (const { event, standing } of soonestFirst) {
    if (standing && 'ahead' in standing) {
      home.ahead.set(event.id, standing.ahead);
    } else if (standing && 'over' in standing) {
      home.over.add(event.id);
      if (standing.toFinish) {
        home.toFinish.unshift({
          ...standing.toFinish,
          countsHere: counts(event),
        });
      }
    }
  }
  return home;
}

/** Unreadable is "not counted": the note asking for both marks stays. */
const countsHereOf =
  (since: Date | undefined) =>
  (event: HostEvent): boolean =>
    since !== undefined && startOf(event) > since;

/**
 * What check-in adds to My hosting; undefined when it is not for this
 * person. An event is open for 7 days from its start, which is never longer
 * than its marks can be changed. Never rejects, and never takes longer than
 * the time limit.
 */
export async function historyCheckins(
  deps: CheckinEntryDeps,
  who: CheckinWho,
  past: readonly HostEvent[],
): Promise<CheckinOnHistory | undefined> {
  let answer: CheckinOnHistory | undefined;
  await inTime(deps, async (look) => {
    if (!(await included(deps, look, who))) {
      return;
    }
    const now = nowOf(deps).getTime();
    const open = new Set(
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
    );
    answer = { open, countsHere: () => false };
    const since = await quietly(look, 'no-show switch', deps.countedSince);
    answer = { open, countsHere: countsHereOf(since) };
  });
  return answer;
}
