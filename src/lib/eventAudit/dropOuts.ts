/**
 * Who left an event's going list in its last 2 days, for the check-in page
 * (the group's 2-day RSVP rule). Part of the hourly event audit run, not a
 * watcher of its own: after the run has saved its snapshots it reads the
 * going list of each event about to start and compares it with the last
 * good one. Behind the `drop-out-tracking` flag: Off reads nothing from
 * Meetup and stores nobody.
 *
 * What it can say is "on the list at read A, off it at read B", never the
 * minute, and never who took them off (see LateDropOut). It is built to miss
 * a drop-out rather than name someone who did not drop out: gone means two
 * reads in a row without them, and a list that shrank a lot is not believed.
 */
import { Logger } from 'tslog';

import { isMeetupUnauthorized } from '../helpers/organizerMeetupClient.js';
import { isQuietHour } from '../reports/buildSchedule.js';
import type { PostgresDropOutRepository } from '../repositories/postgresDropOutRepository.js';
import { PostgresFeatureFlagRepository } from '../repositories/postgresFeatureFlagRepository.js';
import { isRateLimited } from '../snapshot/ingest.js';
import type { AuditMeetupReader, ReadMeetup, RsvpList } from './meetup.js';
import { EventObservation, isCancelledStatus } from './types.js';

const logger = new Logger({ name: 'eventAuditDropOuts' });

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The rule: leaving the going list later than this before the start is late. */
export const LATE_DROP_WINDOW_MS = 48 * HOUR_MS;
/**
 * Lists are read from this long before the start: four hours ahead of the
 * 2-day line, so a skipped run or two still leaves a read before it.
 */
export const WATCH_BEFORE_START_MS = LATE_DROP_WINDOW_MS + 4 * HOUR_MS;
/** One last read after the start catches the final hour; tried for this long. */
export const WATCH_AFTER_START_MS = 3 * HOUR_MS;
/**
 * More than one person gone at once is believed only up to a quarter of the
 * list, and never more than ten people. An hour normally costs a list one
 * or two; a bigger loss is Meetup answering short (its count agreeing does
 * not help, it comes from the same place) or an event falling apart, and
 * neither is a reason to name people. Ten, because a lost last page of a
 * list over 100 can be less than a quarter of it.
 */
export const GONE_AT_ONCE_FRACTION = 0.25;
export const GONE_AT_ONCE_MAX = 10;
/** Good reads further apart than this leave a hole: hourly runs, one of them skipped, and some slack. */
export const COMPLETE_GAP_MS = 3 * HOUR_MS;
/** Meetup requests one run may make for lists, second reads included; a list cut off by it is dropped. */
export const RSVP_REQUESTS_PER_RUN = 40;
/** A list read well this recently is not read again (Snapshot now pressed repeatedly). */
export const RSVP_READ_GAP_MS = 45 * MINUTE_MS;
/** No request starts this long after the run's first. */
export const RSVP_READ_MAX_MS = 2 * MINUTE_MS;
/** This many lists failing in a row is Meetup, not the events. */
export const RSVP_FAILURE_LIMIT = 3;

/** Someone on the going list at the last good read. */
export interface GoingMember {
  memberId: string;
  /** The last good read without them; null when they were on the first one. */
  joinedAfter: Date | null;
  /** When the last good read that had them began. */
  lastGoingAt: Date;
}

/** Someone who left the going list, as stored. */
export interface DropOut extends GoingMember {
  /** When the good read that no longer had them ended. */
  goneBy: Date;
  /** The start time the event had while they were still going. */
  startAt: Date;
  /** When a change of the event's start or venue was last seen before they left, unless they joined after it. */
  movedAt: Date | null;
  /** A host or co-host of the event while it was watched. */
  isHost: boolean;
}

/** One good list (or two taken together), ready to be compared and stored. */
export interface GoingRead {
  eventId: string;
  startAt: Date;
  /** When the read began and ended. */
  from: Date;
  to: Date;
  going: ReadonlySet<string>;
  waiting: ReadonlySet<string>;
  /** Two reads in a row, both good: whoever was on either is on it. Only such a read can say someone is gone. */
  confirmed: boolean;
}

/** Who was going before and is now neither going nor waiting. */
export const missingFrom = (
  before: Iterable<string>,
  list: Pick<RsvpList, 'going' | 'waiting'>,
): string[] =>
  [...before].filter((id) => !list.going.has(id) && !list.waiting.has(id));

/** Whether this many people gone at once can be people leaving (GONE_AT_ONCE_FRACTION). */
function isBelievable(before: number, gone: number): boolean {
  return (
    gone <= 1 ||
    (gone <= before * GONE_AT_ONCE_FRACTION && gone <= GONE_AT_ONCE_MAX)
  );
}

/** The 2-day line. With two start times the later one counts, in the member's favour. */
const lineOf = (a: Date, b: Date): number =>
  Math.max(a.getTime(), b.getTime()) - LATE_DROP_WINDOW_MS;

/**
 * What a good read changes, from the going list before it. Undefined when
 * the read is not believed, and then nothing at all is stored, so the next
 * run compares with the same list again: someone is missing and only one
 * read says so, nobody is going where someone was (hosts are on the list,
 * so it is never truly empty), or too many are gone at once.
 *
 * - Someone going before and now neither going nor waiting has left. Moved
 *   to the waitlist is not leaving, and someone only ever waitlisted never
 *   had a spot to give up.
 * - Left for certain before the 2-day line: nothing is kept about them.
 */
export function compareGoing(input: {
  previous: readonly GoingMember[];
  /** End of the last good read, null when this is the first. */
  lastReadAt: Date | null;
  /** The start stored at that read, null when this is the first. */
  knownStartAt: Date | null;
  /** When the audit's snapshots last saw the event's start or venue change. */
  changedAt: Date | null;
  /** The event's hosts while it was watched. */
  hosts: ReadonlySet<string>;
  read: GoingRead;
}): { going: GoingMember[]; dropOuts: DropOut[] } | undefined {
  const { previous, lastReadAt, read } = input;
  const before = new Map(previous.map((p) => [p.memberId, p]));
  const missing = new Set(missingFrom(before.keys(), read));
  if (
    (previous.length > 0 && read.going.size === 0) ||
    (missing.size > 0 && !read.confirmed) ||
    !isBelievable(previous.length, missing.size)
  ) {
    return undefined;
  }
  const startAt = input.knownStartAt ?? read.startAt;
  const changedAt =
    startAt.getTime() === read.startAt.getTime() ? input.changedAt : read.to;
  const line = lineOf(startAt, read.startAt);
  return {
    going: [...read.going].map((memberId) => {
      const known = before.get(memberId);
      return {
        memberId,
        joinedAfter: known ? known.joinedAfter : lastReadAt,
        lastGoingAt: read.from,
      };
    }),
    dropOuts:
      read.to.getTime() <= line
        ? []
        : previous
            .filter(({ memberId }) => missing.has(memberId))
            .map((p) => {
              const joinedSince =
                changedAt !== null &&
                p.joinedAfter !== null &&
                p.joinedAfter.getTime() >= changedAt.getTime();
              return {
                ...p,
                goneBy: read.to,
                startAt,
                movedAt: joinedSince ? null : changedAt,
                isHost: input.hosts.has(p.memberId),
              };
            }),
  };
}

/**
 * Someone who was on the going list and then was not. That is ALL it says.
 * It does not say they cancelled: a host moving them to not going or
 * removing them, their removal from the group (a ban included), leaving the
 * group and a deleted Meetup account all look exactly the same here. So a
 * page may ask the host about them; it must not state that they dropped
 * out, and nothing may count it as a no-show without the host's answer.
 *
 * It can also be Meetup leaving someone out of both reads. An hourly read
 * that has them again clears that, but nothing is read after the final read
 * (the one after the start), so someone left out there stays named. Someone
 * who left only after the event began can be named too: see `goneBy`.
 */
export interface LateDropOut {
  memberId: string;
  /** They left the list some time between these two. */
  lastGoingAt: Date;
  goneBy: Date;
  /**
   * `inside`: they were still going at the 2-day line, so they left after
   * it. `straddles`: they may have left before the line or after it, and
   * the bot cannot tell which; never count this against them by itself.
   */
  timing: 'inside' | 'straddles';
  /**
   * When the bot last saw the event's start or venue change while they may
   * have been on the list (they may have left because of it); null when it
   * saw no change, or they joined after it. It can be weeks before.
   */
  movedAt: Date | null;
  /** They hosted or co-hosted the event while it was watched. */
  isHost: boolean;
  /** They were not on the list at this time, so joined after it; null when unknown. */
  joinedAfter: Date | null;
}

export interface EventDropOuts {
  /**
   * How much an empty (or any) list below means:
   * - `not-watched`: nothing is known (never read, or cancelled or deleted).
   * - `partial`: some of the last 2 days was not seen, so others may have
   *   left too. Always so before the start; see `lastReadAt`.
   * - `complete`: good reads from before the 2-day line to after the start,
   *   none more than COMPLETE_GAP_MS apart. Only then does an empty list
   *   mean that nobody was seen leaving.
   */
  state: 'not-watched' | 'partial' | 'complete';
  /** The first good read. */
  watchedSince: Date | null;
  /** The last good read: nothing later than this is known. */
  lastReadAt: Date | null;
  dropOuts: LateDropOut[];
}

/** How an event was watched, as stored. */
export interface WatchTimes {
  watchedSince: Date;
  lastReadAt: Date;
  /** The last read began after the start the event had then. */
  finished: boolean;
  /** The longest time between two good reads. */
  longestGapMs: number;
}

/**
 * What the check-in page shows, by the start time the event has now:
 * someone who left before the 2-day line of either start time (the one they
 * knew, or today's) is not late and is left out, as is anyone in `goingNow`,
 * the page's own fresher list. Most recent first.
 */
export function lateDropOuts(
  stored: { watch: WatchTimes | null; dropOuts: readonly DropOut[] },
  options: { startsAt: Date; goingNow?: ReadonlySet<string> },
): EventDropOuts {
  const { startsAt, goingNow } = options;
  const { watch } = stored;
  if (watch === null) {
    return {
      state: 'not-watched',
      watchedSince: null,
      lastReadAt: null,
      dropOuts: [],
    };
  }
  const complete =
    watch.watchedSince.getTime() <= startsAt.getTime() - LATE_DROP_WINDOW_MS &&
    watch.finished &&
    watch.lastReadAt.getTime() >= startsAt.getTime() &&
    watch.longestGapMs <= COMPLETE_GAP_MS;
  return {
    state: complete ? 'complete' : 'partial',
    watchedSince: watch.watchedSince,
    lastReadAt: watch.lastReadAt,
    dropOuts: stored.dropOuts
      .filter(
        (d) =>
          d.goneBy.getTime() > lineOf(d.startAt, startsAt) &&
          goingNow?.has(d.memberId) !== true,
      )
      .map((d): LateDropOut => ({
        memberId: d.memberId,
        lastGoingAt: d.lastGoingAt,
        goneBy: d.goneBy,
        timing:
          d.lastGoingAt.getTime() >= lineOf(d.startAt, startsAt)
            ? 'inside'
            : 'straddles',
        movedAt: d.movedAt,
        isHost: d.isHost,
        joinedAfter: d.joinedAfter,
      }))
      .sort(
        (a, b) =>
          b.goneBy.getTime() - a.goneBy.getTime() ||
          a.memberId.localeCompare(b.memberId),
      ),
  };
}

/** What is stored about a watched event, as the run needs it. */
export interface WatchState {
  lastReadAt: Date | null;
  /** The read after the start is done: nothing more to read. */
  finished: boolean;
  /** Member ids going at the last good read. */
  going: ReadonlySet<string>;
}

export type DropOutStore = Pick<
  PostgresDropOutRepository,
  'watched' | 'save' | 'forget' | 'forgetGone' | 'prune'
>;

export interface DropOutTracking {
  /** Whether the stored `drop-out-tracking` stage is anything but Off. */
  enabled(): Promise<boolean>;
  store(): Promise<DropOutStore>;
}

interface Deps {
  now(): Date;
  readMeetup: ReadMeetup;
  dropOuts: DropOutTracking;
}

/** The job acts for nobody in particular, so any stage but Off runs it. */
export async function dropOutTrackingEnabled(): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    return false;
  }
  const flags = await PostgresFeatureFlagRepository.instance();
  return (await flags.get('drop-out-tracking')).stage !== 'off';
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

const READABLE = new Set(['ACTIVE', 'PAST']);

/** The events whose list is due, the longest unread first. */
export function dueForRead(
  observations: readonly EventObservation[],
  watched: ReadonlyMap<string, WatchState>,
  now: Date,
): EventObservation[] {
  const at = now.getTime();
  const lastRead = (o: EventObservation) =>
    watched.get(o.eventId)?.lastReadAt?.getTime() ?? 0;
  return observations
    .filter((o) => {
      const untilStart = o.startAt.getTime() - at;
      if (
        !READABLE.has(o.status) ||
        untilStart > WATCH_BEFORE_START_MS ||
        untilStart <= -WATCH_AFTER_START_MS
      ) {
        return false;
      }
      if (untilStart <= 0) {
        // Nothing to compare with, or already read after this start.
        const finished =
          watched.get(o.eventId)?.finished === true &&
          lastRead(o) >= o.startAt.getTime();
        return lastRead(o) > 0 && !finished;
      }
      return at - lastRead(o) >= RSVP_READ_GAP_MS;
    })
    .sort(
      (a, b) =>
        lastRead(a) - lastRead(b) || a.startAt.getTime() - b.startAt.getTime(),
    );
}

/**
 * Whether a list may be compared: complete, of an event that is on, and not
 * short of the going count the listing gave in the same run.
 */
function isGood(list: RsvpList, listed: EventObservation): boolean {
  return (
    list.complete &&
    READABLE.has(list.status) &&
    listed.rsvpYes !== null &&
    list.going.size >= listed.rsvpYes
  );
}

/** The run's budget is spent: a request is not made, and the list it was for is dropped. */
class ReadingStopped extends Error {}

/** Two good reads of one list in a row: on either is on it, going before waiting. */
function together(first: RsvpList, second: RsvpList) {
  const going = new Set([...first.going, ...second.going]);
  return {
    startAt: second.startAt,
    going,
    waiting: new Set(
      [...first.waiting, ...second.waiting].filter((id) => !going.has(id)),
    ),
  };
}

/**
 * The run's drop-out step, the last thing the run does. `observations` is
 * what this run just read, so finding the events costs no request; each
 * event's list is one request per 100 people, and is read a second time at
 * once when someone is missing from it. A list that failed or is not good
 * changes nothing: the next run compares with the last good one. Each list
 * is stored before the next is read, so a restart loses at most one.
 * Never throws.
 */
export async function trackDropOuts(
  deps: Deps,
  observations: readonly EventObservation[],
): Promise<void> {
  try {
    if (!(await deps.dropOuts.enabled())) {
      return;
    }
  } catch (error) {
    logger.warn(
      `Drop-out tracking skipped, its flag could not be read: ${errorName(error)}`,
    );
    return;
  }
  try {
    const store = await deps.dropOuts.store();
    const began = deps.now();
    await store.forgetGone(began);
    const watched = await store.watched(observations.map((o) => o.eventId));
    const due = dueForRead(observations, watched, began);
    if (due.length === 0 || isQuietHour(began)) {
      return;
    }
    // Outside the credential call, which runs again from the start on a 401:
    // an event already dealt with (its write included) is not touched
    // twice, and the budget covers both passes.
    const tried = new Set<string>();
    const count = { requests: 0, saved: 0, held: 0, failed: 0, left: 0 };
    let failingInARow = 0;
    const beforeRequest = () => {
      const now = deps.now();
      if (
        count.requests >= RSVP_REQUESTS_PER_RUN ||
        now.getTime() - began.getTime() >= RSVP_READ_MAX_MS ||
        isQuietHour(now)
      ) {
        throw new ReadingStopped();
      }
      count.requests += 1;
    };

    /** The event's list, ready to save; undefined when it is not good. */
    const readGood = async (
      reader: AuditMeetupReader,
      event: EventObservation,
    ): Promise<GoingRead | undefined> => {
      const from = deps.now();
      const first = await reader.listRsvps(event.eventId, beforeRequest);
      if (isCancelledStatus(first.status)) {
        // Restored by the next run, the audit would never know.
        await store.forget(event.eventId);
        return undefined;
      }
      if (!isGood(first, event)) {
        return undefined;
      }
      const base = { eventId: event.eventId, from };
      const before = watched.get(event.eventId)?.going ?? [];
      if (missingFrom(before, first).length === 0) {
        const { startAt, going, waiting } = first;
        const to = deps.now();
        return { ...base, to, startAt, going, waiting, confirmed: false };
      }
      const second = await reader.listRsvps(event.eventId, beforeRequest);
      return isGood(second, event)
        ? {
            ...base,
            to: deps.now(),
            ...together(first, second),
            confirmed: true,
          }
        : undefined;
    };

    const saveOne = async (read: GoingRead | undefined): Promise<void> => {
      const saved = read && (await store.save(read));
      if (saved === undefined) {
        count.held += 1;
      } else {
        count.saved += 1;
        count.left += saved.dropOuts;
      }
    };

    try {
      await deps.readMeetup(async (reader) => {
        for (const event of due) {
          if (failingInARow >= RSVP_FAILURE_LIMIT) {
            return;
          }
          if (tried.has(event.eventId)) {
            continue;
          }
          let read: GoingRead | undefined;
          try {
            // eslint-disable-next-line no-await-in-loop -- one read at a time, as the audit's own
            read = await readGood(reader, event);
          } catch (error) {
            if (
              error instanceof ReadingStopped ||
              isMeetupUnauthorized(error) ||
              isRateLimited(error)
            ) {
              throw error;
            }
            tried.add(event.eventId);
            count.failed += 1;
            failingInARow += 1;
            logger.warn(
              `Drop-out tracking: the list of event ${event.eventId} could not be read: ${errorName(error)}`,
            );
            continue;
          }
          failingInARow = 0;
          tried.add(event.eventId);
          try {
            // eslint-disable-next-line no-await-in-loop -- one small transaction, before the next read
            await saveOne(read);
          } catch (error) {
            count.failed += 1;
            logger.error(
              `Drop-out tracking: the list of event ${event.eventId} could not be saved: ${errorName(error)}`,
            );
          }
        }
      });
    } catch (error) {
      if (!(error instanceof ReadingStopped)) {
        logger.warn(
          `Drop-out tracking: reading stopped early: ${isRateLimited(error) ? 'rate limited' : errorName(error)}`,
        );
      }
    }
    logger.info(
      `Drop-out tracking: ${due.length} lists due, ${count.requests} Meetup requests, ` +
        `${count.saved} saved, ${count.held} not believed, ${count.failed} failed, ${count.left} left late`,
    );
  } catch (error) {
    logger.error(`Drop-out tracking failed: ${errorName(error)}`);
  }
}

/**
 * Forgets events that are cancelled, deleted or far off again, and deletes
 * by age, whatever the flag says: turning it Off must not keep rows about
 * an event that never happened, or for ever. Never throws.
 */
export async function pruneDropOuts(deps: Deps): Promise<void> {
  for (const step of ['forgetGone', 'prune'] as const) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one after the other
      const store = await deps.dropOuts.store();
      // eslint-disable-next-line no-await-in-loop -- see above
      await store[step](deps.now());
    } catch (error) {
      logger.error(`Drop-out ${step} failed: ${errorName(error)}`);
    }
  }
}
