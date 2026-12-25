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
 * - our site and Meetup contradict each other: there, until leadership
 *   counts it. "They were there": there.
 *
 * Nothing is taken out, and none of our tables is read, while the switch
 * `no-shows-both-sources` or check-in is off (facts.ts).
 */
import { createHash } from 'node:crypto';

import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import { isCancelledEvent } from '../helpers/countedEvents.js';
import { openAttendanceFacts } from './facts.js';
import { Known, noShowKey, settle } from './merge.js';

const logger = new Logger({ name: 'noShowAttendance' });

/** The longest a page waits for this before it shows Meetup's numbers alone. */
export const NOT_THERE_DEADLINE_MS = 1_000;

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
    return settled.decision === 'count';
  }
  // Forgiving settles whether it counts against them, not whether Meetup's
  // "attended" was right: only leadership's count does that.
  return (
    settled?.kind === 'forgiven' &&
    (known.meetup !== 'attended' || known.decision?.counts === true)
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

  /** Events Meetup counts for this member that they were not at. */
  missedBy(memberId: string): number {
    return [...this.byKey.values()].filter(
      (m) => m.onList && m.memberId === memberId,
    ).length;
  }

  /**
   * Meetup's total for an event without these people. The stored list can be
   * older than the total: whoever has left Meetup's list since (marked there
   * too, say) is already out of the total and is not taken out twice.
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

/** Only events that started after the switch was first on, are over and were held. */
export function notThereFrom(
  since: Date,
  facts: readonly AttendanceFact[],
): NotThere {
  return new NotThere(
    facts
      .filter(
        (f) =>
          f.dateTime > since &&
          f.status === 'PAST' &&
          !isCancelledEvent({ title: f.title, status: 'PAST' }) &&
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

/** Undefined while the switch is off. Rejects when it cannot be read in time. */
export function readNotThere(
  deadlineMs: number = NOT_THERE_DEADLINE_MS,
): Promise<NotThere | undefined> {
  return withDeadline(deadlineMs, async () => {
    const facts = await openAttendanceFacts();
    return facts && notThereFrom(facts.since, facts.about);
  });
}

export type ReadNotThere = () => Promise<NotThere | undefined>;

/**
 * For a page: when our marks cannot be read, Meetup's numbers stand, as with
 * the switch off. A person keeps the credit rather than losing a real one,
 * and no page breaks or shows 0.
 */
export async function notThereOrNone(
  read: ReadNotThere = () => readNotThere(),
): Promise<NotThere | undefined> {
  try {
    return await read();
  } catch (error: unknown) {
    logger.warn(
      `Our no-show marks could not be read, counting Meetup's alone: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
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
