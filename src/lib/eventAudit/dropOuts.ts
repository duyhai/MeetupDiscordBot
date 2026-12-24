/**
 * Who left an event's going list in its last 2 days, for the check-in page
 * (the group's 2-day RSVP rule). Part of the hourly event audit run, not a
 * watcher of its own: after the run has saved its snapshots it reads the
 * going list of each event about to start and compares it with the last
 * good one. Behind the `drop-out-tracking` flag: Off reads nothing from
 * Meetup and stores nobody.
 *
 * What it can say is "on the list at read A, off it at read B", never the
 * minute, and never who took them off: a host moving someone to not going,
 * or a member leaving the group, looks the same as a member cancelling.
 */
import { Logger } from 'tslog';

import { isMeetupUnauthorized } from '../helpers/organizerMeetupClient.js';
import { isQuietHour } from '../reports/buildSchedule.js';
import type { PostgresDropOutRepository } from '../repositories/postgresDropOutRepository.js';
import { PostgresFeatureFlagRepository } from '../repositories/postgresFeatureFlagRepository.js';
import { isRateLimited } from '../snapshot/ingest.js';
import type { ReadMeetup, RsvpList } from './meetup.js';
import { EventObservation } from './types.js';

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
 * A move noticed later than this before the (new) start is short notice:
 * whoever leaves after it may have left because of it.
 */
export const SHORT_NOTICE_MS = 72 * HOUR_MS;
/** Meetup requests one run may start events under; a list in flight reads all its pages. */
export const RSVP_REQUESTS_PER_RUN = 40;
/** A list read well this recently is not read again (Snapshot now pressed repeatedly). */
export const RSVP_READ_GAP_MS = 45 * MINUTE_MS;
/** A run stops starting reads this long after it began them. */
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
  /** The event was moved at short notice while they were going. */
  eventMoved: boolean;
}

/** One good, complete list, ready to be compared and stored. */
export interface GoingRead {
  eventId: string;
  startAt: Date;
  /** When the read began and ended. */
  from: Date;
  to: Date;
  going: ReadonlySet<string>;
  waiting: ReadonlySet<string>;
}

/** The 2-day line. With two start times the later one counts, in the member's favour. */
const lineOf = (a: Date, b: Date): number =>
  Math.max(a.getTime(), b.getTime()) - LATE_DROP_WINDOW_MS;

/**
 * What a complete read changes, from the going list before it. Undefined
 * when the read is not believed: an empty answer for an event that had
 * people (its hosts included) a moment ago is Meetup, not everyone leaving.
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
  /** The latest short-notice move the audit trail has for the event. */
  movedAt: Date | null;
  read: GoingRead;
}): { going: GoingMember[]; dropOuts: DropOut[] } | undefined {
  const { previous, lastReadAt, read } = input;
  if (previous.length > 0 && read.going.size + read.waiting.size === 0) {
    return undefined;
  }
  const before = new Map(previous.map((p) => [p.memberId, p]));
  const startAt = input.knownStartAt ?? read.startAt;
  const movedAt =
    startAt.getTime() === read.startAt.getTime() ? input.movedAt : read.to;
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
            .filter(
              ({ memberId }) =>
                !read.going.has(memberId) && !read.waiting.has(memberId),
            )
            .map((p) => ({
              ...p,
              goneBy: read.to,
              startAt,
              eventMoved:
                movedAt !== null &&
                (p.joinedAfter === null ||
                  movedAt.getTime() > p.joinedAfter.getTime()),
            })),
  };
}

export interface LateDropOut {
  memberId: string;
  /** They left some time between these two. */
  lastGoingAt: Date;
  goneBy: Date;
  /**
   * `inside`: they were still going at the 2-day line, so they left after
   * it. `straddles`: they may have left before the line or after it, and
   * the bot cannot tell which; never count this against them by itself.
   */
  timing: 'inside' | 'straddles';
  /** The event was moved at short notice while they were going, which may be why they left. */
  eventMoved: boolean;
  /** They were not on the list at this time, so joined after it; null when unknown. */
  joinedAfter: Date | null;
}

export interface EventDropOuts {
  /**
   * The first good read. null: this event was never watched, so an empty
   * list means "not known", not "nobody".
   */
  watchedSince: Date | null;
  /** The last good read: nothing later than this is known. */
  lastReadAt: Date | null;
  /** The watch began before the 2-day line, so nobody who left after it is missing up to lastReadAt. */
  coversWindow: boolean;
  dropOuts: LateDropOut[];
}

/**
 * What the check-in page shows, by the start time the event has now:
 * someone who left before the 2-day line of either start time (the one they
 * knew, or today's) is not late and is left out, as is anyone in `goingNow`,
 * the page's own fresher list. Most recent first.
 */
export function lateDropOuts(
  stored: {
    watchedSince: Date | null;
    lastReadAt: Date | null;
    dropOuts: readonly DropOut[];
  },
  options: { startsAt: Date; goingNow?: ReadonlySet<string> },
): EventDropOuts {
  const { startsAt, goingNow } = options;
  return {
    watchedSince: stored.watchedSince,
    lastReadAt: stored.lastReadAt,
    coversWindow:
      stored.watchedSince !== null &&
      stored.watchedSince.getTime() <= startsAt.getTime() - LATE_DROP_WINDOW_MS,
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
        eventMoved: d.eventMoved,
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
}

export type DropOutStore = Pick<
  PostgresDropOutRepository,
  'watched' | 'save' | 'forgetGone' | 'prune'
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
        // Nothing to compare with, or already read after the start.
        return lastRead(o) > 0 && !watched.get(o.eventId)?.finished;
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

/**
 * The run's drop-out step. `observations` is what this run just read, so
 * finding the events costs no request; each event's list is one request per
 * 100 people. A list that failed or is not good changes nothing: the next
 * run compares with the last good one. Never throws.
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
    const due = dueForRead(
      observations,
      await store.watched(observations.map((o) => o.eventId)),
      began,
    );
    if (due.length === 0) {
      return;
    }
    // Outside the credential call, which runs again from the start on a 401:
    // what is already read is not read twice, and the cap covers both.
    const reads: GoingRead[] = [];
    const tried = new Set<string>();
    let requests = 0;
    let failed = 0;
    let notGood = 0;
    let failingInARow = 0;
    try {
      await deps.readMeetup(async (reader) => {
        for (const event of due) {
          const from = deps.now();
          if (
            requests >= RSVP_REQUESTS_PER_RUN ||
            failingInARow >= RSVP_FAILURE_LIMIT ||
            from.getTime() - began.getTime() >= RSVP_READ_MAX_MS ||
            isQuietHour(from)
          ) {
            return;
          }
          if (tried.has(event.eventId)) {
            continue;
          }
          try {
            // eslint-disable-next-line no-await-in-loop -- one read at a time, as the audit's own
            const list = await reader.listRsvps(event.eventId, () => {
              requests += 1;
            });
            failingInARow = 0;
            tried.add(event.eventId);
            if (isGood(list, event)) {
              reads.push({
                eventId: event.eventId,
                startAt: list.startAt,
                from,
                to: deps.now(),
                going: list.going,
                waiting: list.waiting,
              });
            } else {
              notGood += 1;
            }
          } catch (error) {
            if (isMeetupUnauthorized(error) || isRateLimited(error)) {
              throw error;
            }
            tried.add(event.eventId);
            failed += 1;
            failingInARow += 1;
            logger.warn(
              `Drop-out tracking: the list of event ${event.eventId} could not be read: ${errorName(error)}`,
            );
          }
        }
      });
    } catch (error) {
      logger.warn(
        `Drop-out tracking: reading stopped early: ${isRateLimited(error) ? 'rate limited' : errorName(error)}`,
      );
    }
    let left = 0;
    for (const read of reads) {
      // eslint-disable-next-line no-await-in-loop -- one small transaction per event
      const saved = await store.save(read);
      if (saved === undefined) {
        notGood += 1;
      } else {
        left += saved.dropOuts;
      }
    }
    logger.info(
      `Drop-out tracking: ${due.length} lists due, ${requests} Meetup requests, ` +
        `${reads.length} read, ${notGood} not complete, ${failed} failed, ${left} left late`,
    );
  } catch (error) {
    logger.error(`Drop-out tracking failed: ${errorName(error)}`);
  }
}

/** Deletes by age, whatever the flag says: turning it Off must not keep rows for ever. Never throws. */
export async function pruneDropOuts(deps: Deps): Promise<void> {
  try {
    await (await deps.dropOuts.store()).prune(deps.now());
  } catch (error) {
    logger.error(`Drop-out prune failed: ${errorName(error)}`);
  }
}
