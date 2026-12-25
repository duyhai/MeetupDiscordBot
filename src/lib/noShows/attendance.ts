/**
 * Who was not at an event they had said yes to, because a host marked them
 * as a no-show on our own site. Every number that counts events attended
 * takes these people out, as Meetup's own no-shows already are: a person
 * marked there is no longer in its yes and attended lists, nor in the
 * snapshot made from them.
 *
 * The rule is the report's own (merge.ts), read the other way round:
 * - a no-show that counts: not there;
 * - forgiven: it does not count against them, but they were still not there;
 * - our no-show against Meetup's "attended": not there either, unless
 *   leadership says "They were there".
 *
 * Nothing is taken out, and none of our tables is read, while the switch
 * `no-shows-both-sources` or check-in is off (facts.ts).
 */
import { createHash } from 'node:crypto';

import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import type { EventStatus } from '../client/meetup/types.js';
import { isCancelledEvent } from '../helpers/countedEvents.js';
import { openAttendanceFacts } from './facts.js';
import { Known, differenceCounts, noShowKey, settle } from './merge.js';

const logger = new Logger({ name: 'noShowAttendance' });

/** The longest a page waits for this before it shows Meetup's numbers alone. */
export const NOT_THERE_DEADLINE_MS = 1_000;
/** A read the pages share is no longer shared after this long without an answer. */
export const SHARED_READ_GIVE_UP_MS = 3_000;

/** Our side of one person at one event of the snapshot, as stored. */
export interface AttendanceFact {
  eventId: string;
  memberId: string;
  title: string;
  status: string;
  dateTime: Date;
  /** How many yes and attended RSVPs the snapshot holds for the event. */
  storedCount: number;
  /** What the snapshot has for this person; absent when they are on no list. */
  meetup?: 'yes' | 'attended';
  site?: Known['site'];
  decision?: Known['decision'];
  forgiveness?: Known['forgiveness'];
}

/** Whether this comes to someone who was not at the event. */
export function wasNotThere(known: Known): boolean {
  const settled = settle(known);
  if (settled?.kind === 'counted') {
    return true;
  }
  if (settled?.kind === 'difference') {
    return differenceCounts(settled);
  }
  // Forgiving settles whether it counts against them, not whether they came.
  // Against Meetup's "attended", leadership's answer does, and without one
  // our mark; a late drop-out is no mark.
  return (
    settled?.kind === 'forgiven' &&
    (known.meetup !== 'attended' ||
      (known.decision?.counts ?? settled.siteSays !== 'late-drop'))
  );
}

/** Pairs of the same length, for a query's two array parameters. */
export interface NotTherePairs {
  eventIds: string[];
  memberIds: string[];
}

export const NO_PAIRS: NotTherePairs = { eventIds: [], memberIds: [] };

interface Missed {
  eventId: string;
  memberId: string;
  /** On Meetup's yes or attended list, so its totals include them. */
  onList: boolean;
  storedCount: number;
}

export class NotThere {
  private readonly byKey: ReadonlyMap<string, Missed>;

  private readonly onListAt = new Map<string, Missed[]>();

  constructor(missed: readonly Missed[]) {
    this.byKey = new Map(missed.map((m) => [noShowKey(m), m]));
    for (const m of this.byKey.values()) {
      if (m.onList) {
        const at = this.onListAt.get(m.eventId);
        if (at) {
          at.push(m);
        } else {
          this.onListAt.set(m.eventId, [m]);
        }
      }
    }
  }

  has(eventId: string, memberId: string): boolean {
    return this.byKey.has(noShowKey({ eventId, memberId }));
  }

  /**
   * Events this member was not at. Meetup may have taken them off some of
   * these itself, so this is not what to subtract from its live count.
   */
  missedBy(memberId: string): string[] {
    return [...this.byKey.values()]
      .filter((m) => m.memberId === memberId)
      .map((m) => m.eventId);
  }

  /**
   * Meetup's total for an event without these people. The stored list can be
   * older than the total: whoever has left Meetup's list since (marked there
   * too, say) is already out of the total and is not taken out twice.
   *
   * Two numbers cannot say who left. When someone else cancelled since the
   * stored list, a no-show is taken for the one who left and the total is one
   * too high; when someone was added since, it can be one too low. Both are
   * rare and end with the next daily snapshot.
   */
  countAt(eventId: string, meetupCount: number): number {
    const missed = this.onListAt.get(eventId) ?? [];
    if (missed.length === 0) {
      return meetupCount;
    }
    const alreadyOut = Math.max(0, missed[0].storedCount - meetupCount);
    return Math.max(0, meetupCount - Math.max(0, missed.length - alreadyOut));
  }

  pairs(): NotTherePairs {
    const all = [...this.byKey.values()];
    return {
      eventIds: all.map((m) => m.eventId),
      memberIds: all.map((m) => m.memberId),
    };
  }

  /**
   * One short value for who is taken out, at these events or at all of them:
   * another one whenever that changes. '' for nobody, as with the switch off.
   */
  print(eventIds?: ReadonlySet<string>): string {
    const keys = [...this.byKey.values()]
      .filter((m) => eventIds === undefined || eventIds.has(m.eventId))
      .map(noShowKey)
      .sort();
    return keys.length === 0
      ? ''
      : createHash('sha256').update(keys.join(',')).digest('hex').slice(0, 16);
  }
}

/**
 * Only events that started after the switch was first on and were not
 * cancelled. One the daily snapshot still has as upcoming is included: a
 * badge or a lookup right after the event reads Meetup live, where it is past
 * already. Numbers from the snapshot count past events only, so there it
 * changes nothing.
 */
export function notThereFrom(
  since: Date,
  facts: readonly AttendanceFact[],
): NotThere {
  return new NotThere(
    facts
      .filter(
        (f) =>
          f.dateTime > since &&
          !isCancelledEvent({
            title: f.title,
            status: f.status as EventStatus,
          }) &&
          wasNotThere(f),
      )
      .map(({ eventId, memberId, meetup, storedCount }) => ({
        eventId,
        memberId,
        onList: meetup !== undefined,
        storedCount,
      })),
  );
}

async function read(timeoutMs: number): Promise<NotThere | undefined> {
  const facts = await openAttendanceFacts({ timeoutMs });
  return facts && notThereFrom(facts.since, facts.about);
}

/** The pages' read that has no answer yet, if any. */
let pageRead: Promise<NotThere | undefined> | undefined;

/**
 * Pages that ask at the same time share one read, so a slow or stuck
 * database costs them one connection of the small pool together, not one
 * each. It stays shared after the pages stopped waiting, but not for ever:
 * past SHARED_READ_GIVE_UP_MS the next page starts a new one, so one read
 * that never answers does not turn our marks off, and a database that hangs
 * gets one more read per that time at most. A late answer goes nowhere.
 */
function sharedPageRead(): Promise<NotThere | undefined> {
  if (pageRead === undefined) {
    const mine = withDeadline(SHARED_READ_GIVE_UP_MS, () =>
      read(NOT_THERE_DEADLINE_MS),
    );
    pageRead = mine;
    const done = () => {
      pageRead = undefined;
    };
    mine.then(done, done);
  }
  return pageRead;
}

/**
 * Undefined while the switch is off. Rejects when it cannot be read in time.
 * Only a job that nobody waits for asks for longer than a page's limit; it
 * gets a read of its own.
 */
export function readNotThere(
  deadlineMs: number = NOT_THERE_DEADLINE_MS,
): Promise<NotThere | undefined> {
  const own = deadlineMs > NOT_THERE_DEADLINE_MS;
  return withDeadline(deadlineMs, async () => {
    return own ? read(deadlineMs) : sharedPageRead();
  });
}

export type ReadNotThere = () => Promise<NotThere | undefined>;

/**
 * Never rejects. `unread`: the switch counts, or cannot be read, and our
 * marks could not be read; for whoever keeps or gives something for good.
 */
export async function tryNotThere(
  ask: ReadNotThere = () => readNotThere(),
): Promise<{ notThere?: NotThere; unread: boolean }> {
  try {
    return { notThere: await ask(), unread: false };
  } catch (error: unknown) {
    logger.warn(
      `Our no-show marks could not be read, counting Meetup's alone: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { unread: true };
  }
}

/**
 * For a page: when our marks cannot be read, Meetup's numbers stand, as with
 * the switch off. A person keeps the credit rather than losing a real one,
 * and no page breaks or shows 0.
 */
export async function notThereOrNone(
  ask?: ReadNotThere,
): Promise<NotThere | undefined> {
  return (await tryNotThere(ask)).notThere;
}

/** The same events with our no-shows out of their attendance; an unknown one stays unknown. */
export function withoutNoShows<T extends { id: string; attendance?: number }>(
  events: T[],
  notThere: NotThere | undefined,
): T[] {
  if (!notThere) {
    return events;
  }
  return events.map((event) => {
    if (event.attendance === undefined) {
      return event;
    }
    const attendance = notThere.countAt(event.id, event.attendance);
    return { ...event, attendance };
  });
}
