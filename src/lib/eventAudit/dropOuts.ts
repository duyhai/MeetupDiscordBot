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
 * a drop-out rather than name someone who did not drop out: named means that
 * two hourly runs in a row did not have them, each asking twice, and a list
 * that shrank a lot is not believed.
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
/**
 * A read after the start catches the final hour, and another one an hour
 * later settles whoever it did not have; tried for this long.
 */
export const WATCH_AFTER_START_MS = 3 * HOUR_MS;
/**
 * More than one person gone (or, just after the first read, joined) at once
 * is believed only up to a quarter of the list, and never more than ten people. An hour normally costs a list one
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
  /** The last good read without them (one read, so not certain); null when they were on the first one. */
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
  /** When a change of the event's start or venue was last seen before they left. */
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
  /** Asked twice in a row, both good: whoever was on either is on it. Only such a read can say someone is missing. */
  readTwice: boolean;
}

/** Who was going before and is now neither going nor waiting. */
export const missingFrom = (
  before: Iterable<string>,
  list: Pick<RsvpList, 'going' | 'waiting'>,
): string[] =>
  [...before].filter((id) => !list.going.has(id) && !list.waiting.has(id));

/** Whether this many of a list's people can have changed at once (GONE_AT_ONCE_FRACTION). */
function isBelievable(all: number, changed: number): boolean {
  return (
    changed <= 1 ||
    (changed <= all * GONE_AT_ONCE_FRACTION && changed <= GONE_AT_ONCE_MAX)
  );
}

/**
 * Whether the second read contradicts the first: so many new people at once
 * that the first list was most likely short. The watch then starts at the
 * second one. Starting an hour later costs little; a watch that began with
 * half a list would say that nobody left when the other half did.
 */
export function startsOver(known: Iterable<string>, read: GoingRead): boolean {
  const before = new Set(known);
  const joined = [...read.going].filter((id) => !before.has(id)).length;
  return !isBelievable(read.going.size, joined);
}

/** The 2-day line. With two start times the later one counts, in the member's favour. */
const lineOf = (a: Date, b: Date): number =>
  Math.max(a.getTime(), b.getTime()) - LATE_DROP_WINDOW_MS;

/**
 * What a good read changes, from the going list before it. Undefined when
 * the read is not believed, and then nothing at all is stored, so the next
 * run compares with the same list again: someone is missing and it was not
 * asked twice, nobody is going (hosts are on the list, so it is never truly
 * empty), or too many are missing at once.
 *
 * - Someone going before and now neither going nor waiting is missing. That
 *   names nobody yet: only a next good read, in another run, that does not
 *   have them either confirms it.
 * - Moved to the waitlist is not leaving, and someone only ever waitlisted
 *   never had a spot to give up.
 * - Left for certain before the 2-day line, or on the list once the event
 *   had begun: nothing is kept about them.
 */
export function compareGoing(input: {
  previous: readonly GoingMember[];
  /** Missing from the last good read, not confirmed yet. */
  pending: readonly GoingMember[];
  /** End of the last good read, null when this is the first. */
  lastReadAt: Date | null;
  /** The start stored at that read, null when this is the first. */
  knownStartAt: Date | null;
  /** When the audit's snapshots last saw the event's start or venue change. */
  changedAt: Date | null;
  /** The event's hosts while it was watched. */
  hosts: ReadonlySet<string>;
  read: GoingRead;
}):
  | { going: GoingMember[]; missing: DropOut[]; confirmed: string[] }
  | undefined {
  const { previous, pending, lastReadAt, read } = input;
  const known = new Map([...pending, ...previous].map((p) => [p.memberId, p]));
  const missing = new Set(
    missingFrom(
      previous.map((p) => p.memberId),
      read,
    ),
  );
  const confirmed = missingFrom(
    pending.map((p) => p.memberId),
    read,
  );
  if (
    read.going.size === 0 ||
    (missing.size + confirmed.length > 0 && !read.readTwice) ||
    !isBelievable(previous.length, missing.size)
  ) {
    return undefined;
  }
  const startAt = input.knownStartAt ?? read.startAt;
  const movedAt =
    startAt.getTime() === read.startAt.getTime() ? input.changedAt : read.to;
  const tooEarly = read.to.getTime() <= lineOf(startAt, read.startAt);
  return {
    going: [...read.going].map((memberId) => {
      const before = known.get(memberId);
      return {
        memberId,
        joinedAfter: before ? before.joinedAfter : lastReadAt,
        lastGoingAt: read.from,
      };
    }),
    missing: previous
      .filter(
        (p) =>
          !tooEarly &&
          missing.has(p.memberId) &&
          p.lastGoingAt.getTime() < read.startAt.getTime(),
      )
      .map((p) => ({
        ...p,
        goneBy: read.to,
        startAt,
        movedAt,
        isHost: input.hosts.has(p.memberId),
      })),
    confirmed,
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
 * Two hourly runs in a row did not have them, each asking twice. Meetup
 * leaving the same person out of all of that would still name them, until a
 * later read has them again; after the final read none does.
 */
export interface LateDropOut {
  memberId: string;
  /** They left the list some time between these two. */
  lastGoingAt: Date;
  goneBy: Date;
  /**
   * Only `inside` says that they left in the event's last 2 days.
   * - `inside`: still going at the 2-day line, and gone by the start.
   * - `straddles`: they may have left before the 2-day line or after it.
   * - `after-start`: they may have left after the event began, so they may
   *   well have been there.
   * The bot cannot tell which for the last two: treat them as not known, and
   * never as a late cancellation.
   */
  timing: 'inside' | 'straddles' | 'after-start';
  /**
   * When the bot last saw the event's start or venue change before they
   * left (they may have left because of it); null when it saw no change. It
   * can be weeks before, and before they joined: compare `joinedAfter`.
   */
  movedAt: Date | null;
  /** The last good read that did not have them, so they most likely joined after it; null when unknown. */
  joinedAfter: Date | null;
}

export interface EventDropOuts {
  /**
   * How much an empty (or any) list below means:
   * - `not-watched`: nothing is known (never read; cancelled or deleted; or
   *   Meetup did not say whether the event is still on).
   * - `partial`: some of the last 2 days was not seen, or not confirmed by a
   *   second run yet, so others may have left too. Always so before the
   *   start; see `lastReadAt`.
   * - `complete`: good reads from before the 2-day line to after the start,
   *   none more than COMPLETE_GAP_MS apart. Only then does an empty list
   *   mean that nobody was seen leaving.
   */
  state: 'not-watched' | 'partial' | 'complete';
  /** The first good read of the watch; a later one when the watch had to start again. */
  watchedSince: Date | null;
  /** The last good read: nothing later than this is known. */
  lastReadAt: Date | null;
  dropOuts: LateDropOut[];
}

/** How an event was watched, as stored. */
export interface WatchTimes {
  watchedSince: Date;
  lastReadAt: Date;
  /** The last read began after the start the event had then, and left nobody to confirm. */
  finished: boolean;
  /** The longest time between two good reads. */
  longestGapMs: number;
}

/** With two start times, the earlier one is when the event may have begun. */
function timingOf(d: DropOut, startsAt: Date): LateDropOut['timing'] {
  if (d.goneBy.getTime() > Math.min(d.startAt.getTime(), startsAt.getTime())) {
    return 'after-start';
  }
  return d.lastGoingAt.getTime() >= lineOf(d.startAt, startsAt)
    ? 'inside'
    : 'straddles';
}

/**
 * What the check-in page shows, by the start time the event has now:
 * someone who left before the 2-day line of either start time (the one they
 * knew, or today's) is not late and is left out, as are hosts and anyone in
 * `goingNow`, the page's own fresher list. Most recent first.
 */
export function lateDropOuts(
  stored: { watch: WatchTimes | null; dropOuts: readonly DropOut[] },
  options: { startsAt: Date; goingNow: ReadonlySet<string> },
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
          !d.isHost &&
          d.goneBy.getTime() > lineOf(d.startAt, startsAt) &&
          d.lastGoingAt.getTime() < startsAt.getTime() &&
          !goingNow.has(d.memberId),
      )
      .map((d): LateDropOut => ({
        memberId: d.memberId,
        lastGoingAt: d.lastGoingAt,
        goneBy: d.goneBy,
        timing: timingOf(d, startsAt),
        movedAt: d.movedAt,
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
  /** Member ids going at the last good read, or missing from it and not confirmed yet. */
  going: ReadonlySet<string>;
}

export type DropOutStore = Pick<
  PostgresDropOutRepository,
  'watched' | 'unseen' | 'save' | 'forget' | 'forgetGone' | 'prune'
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
        if (lastRead(o) === 0 || finished) {
          return false;
        }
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
 * what this run just read, so finding the events costs no request (only one
 * that began and is in no listing is asked about by id); each event's list
 * is one request per 100 people, and is read a second time at once when
 * someone is missing from it. A list that failed or is not good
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
    const unseen = await store.unseen(began);
    const watched = await store.watched([
      ...observations.map((o) => o.eventId),
      ...unseen,
    ]);
    const listed = dueForRead(observations, watched, began);
    if (listed.length + unseen.length === 0 || isQuietHour(began)) {
      return;
    }
    // Outside the credential call, which runs again from the start on a 401:
    // an event already dealt with (its write included) is not touched
    // twice, and the budget covers both passes.
    const asked = new Set<string>();
    const done = new Set<string>();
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

    /** One read of the event's list; undefined when it is not good. */
    const readList = async (
      reader: AuditMeetupReader,
      event: EventObservation,
    ): Promise<RsvpList | undefined> => {
      const list = await reader.listRsvps(event.eventId, beforeRequest);
      if (isCancelledStatus(list.status)) {
        // Restored by the next run, the audit would never know.
        await store.forget(event.eventId);
        return undefined;
      }
      return isGood(list, event) ? list : undefined;
    };

    /** The event's list, ready to save; undefined when it is not good. */
    const readGood = async (
      reader: AuditMeetupReader,
      event: EventObservation,
    ): Promise<GoingRead | undefined> => {
      const from = deps.now();
      const first = await readList(reader, event);
      if (first === undefined) {
        return undefined;
      }
      const { eventId } = event;
      const before = watched.get(eventId)?.going ?? [];
      if (missingFrom(before, first).length === 0) {
        const { startAt, going, waiting } = first;
        const to = deps.now();
        return { eventId, from, to, startAt, going, waiting, readTwice: false };
      }
      const second = await readList(reader, event);
      return (
        second && {
          eventId,
          from,
          to: deps.now(),
          ...together(first, second),
          readTwice: true,
        }
      );
    };

    /**
     * Whether an event that has begun and is in no listing took place: read
     * by id, once a run. Cancelled or gone, it is forgotten; on, its list is
     * read like the others'; without an answer the store says nothing about
     * it (PostgresDropOutRepository.dropOutsOf).
     */
    const readUnseen = async (
      reader: AuditMeetupReader,
      eventId: string,
    ): Promise<EventObservation[]> => {
      beforeRequest();
      const answer = await reader.getEvent(eventId);
      if (answer === null || isCancelledStatus(answer.status)) {
        await store.forget(eventId);
        return [];
      }
      return dueForRead([answer], watched, began);
    };

    const saveOne = async (read: GoingRead): Promise<void> => {
      const saved = await store.save(read);
      if (saved === undefined) {
        count.held += 1;
      } else {
        count.saved += 1;
        count.left += saved.dropOuts;
      }
    };

    /** One event's reads; undefined when they failed or are not good. */
    const attempt = async <T>(
      eventId: string,
      fn: () => Promise<T>,
    ): Promise<T | undefined> => {
      try {
        const answer = await fn();
        failingInARow = 0;
        if (answer === undefined) {
          count.held += 1;
        }
        return answer;
      } catch (error) {
        if (
          error instanceof ReadingStopped ||
          isMeetupUnauthorized(error) ||
          isRateLimited(error)
        ) {
          throw error;
        }
        count.failed += 1;
        failingInARow += 1;
        logger.warn(
          `Drop-out tracking: event ${eventId} could not be read: ${errorName(error)}`,
        );
        return undefined;
      }
    };

    const begun: EventObservation[] = [];
    try {
      await deps.readMeetup(async (reader) => {
        for (const eventId of unseen) {
          if (failingInARow >= RSVP_FAILURE_LIMIT) {
            return;
          }
          if (asked.has(eventId)) {
            continue;
          }
          // eslint-disable-next-line no-await-in-loop -- one read at a time, as the audit's own
          const due = await attempt(eventId, () => readUnseen(reader, eventId));
          asked.add(eventId);
          begun.push(...(due ?? []));
        }
        for (const event of [...begun, ...listed]) {
          if (failingInARow >= RSVP_FAILURE_LIMIT) {
            return;
          }
          if (done.has(event.eventId)) {
            continue;
          }
          // eslint-disable-next-line no-await-in-loop -- see above
          const read = await attempt(event.eventId, () =>
            readGood(reader, event),
          );
          done.add(event.eventId);
          if (read === undefined) {
            continue;
          }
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
      `Drop-out tracking: ${listed.length + begun.length} lists due, ` +
        `${unseen.length} events in no listing, ${count.requests} Meetup requests, ` +
        `${count.saved} saved, ${count.held} not believed, ${count.failed} failed, ${count.left} named`,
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
