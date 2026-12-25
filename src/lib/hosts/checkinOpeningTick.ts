/**
 * Tells an event's hosts and co-hosts, once each and privately, that
 * check-in is open: from one hour before the start until the start.
 *
 * Only people the check-in switch includes, asked for each one as the page
 * asks it, and only people the host site lets in (`reach`). The event is
 * read again right before sending, so a cancelled or moved one gets
 * nothing. Each message is claimed in Postgres before it goes out: a
 * restart or a second process never sends it twice, not even one that was
 * refused: the strip and the button on Home are there anyway. Staff are
 * told when that is more than one closed inbox. What fails before the claim
 * is tried again at the next tick.
 *
 * A host can stop these messages (checkinReminders.ts). Their choice is
 * read first, and once more right before the claim; one that cannot be read
 * sends nothing and claims nothing.
 */
import { Logger } from 'tslog';

import type { CheckinWho } from '../checkin/entry.js';
import {
  CHANGE_WINDOW_MS,
  CheckinEvent,
  OPENS_BEFORE_START_MS,
} from '../checkin/service.js';
import { CHECKIN_ID } from '../checkin/types.js';
import { longDate, shortTime } from '../checkin/when.js';
import { EventNotFoundError } from '../fees/rsvpRead.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import { safeTitle } from '../hostingPath/cohostMessages.js';
import {
  PathSchedule,
  PathTickDeps,
  runPathTick,
} from '../hostingPath/pathTick.js';
import { OPEN_CHECKIN, ReminderOf } from './checkinReminders.js';
import type { HostEvent } from './hostEvents.js';

const logger = new Logger({ name: 'checkinOpeningTick' });

export const OPENING_LEASE_KEY = 'checkin-opening-claim';
export const OPENING_LEASE_TTL_SEC = 5 * 60;

export const OPENING_SCHEDULE: PathSchedule = {
  name: 'Check-in opening',
  everyMs: 2 * 60 * 1000,
  failing: {
    title: 'Hosts are not being told that check-in is open',
    description:
      'Check-in itself works, and hosts can open it from Home, but some messages do not go out.',
  },
};

export interface OpeningMessage {
  content: string;
  /** The link button's words, and the page it opens. */
  button: string;
  path: string;
}

export interface OpeningTickDeps extends PathTickDeps {
  /** The group's upcoming events; may be some minutes old. */
  upcoming: (now: Date) => Promise<HostEvent[]>;
  /** One event as Meetup has it this moment. */
  freshEvent: (eventId: string) => Promise<CheckinEvent>;
  /**
   * How to reach a member; undefined when the host site turns them away or
   * no Discord account is linked. Rejects when it cannot tell.
   */
  reach: (
    meetupMemberId: string,
  ) => Promise<{ discordId: string; leadership: boolean } | undefined>;
  /** The switch, for this person. Rejects when it cannot be read. */
  includes: (who: CheckinWho) => Promise<boolean>;
  /** Whether they stopped these messages. Rejects when it cannot tell. */
  stopped: (meetupMemberId: string) => Promise<boolean>;
  store: () => Promise<{
    told(eventId: string): Promise<Set<string>>;
    claim(eventId: string, memberId: string): Promise<boolean>;
  }>;
  send: (
    discordId: string,
    message: OpeningMessage,
    whose: ReminderOf,
  ) => Promise<unknown>;
  alert: (entry: LogEntry) => Promise<unknown>;
}

export const checkinPathOf = (eventId: string) =>
  `/host/events/${eventId}/checkin`;

/** The message, word for word. */
export function openingWords(event: CheckinEvent): OpeningMessage {
  const closesAt = new Date(event.endsAt.getTime() + CHANGE_WINDOW_MS);
  return {
    content:
      `Check-in is open for **${safeTitle(event.title, 200)}**, which starts at ${shortTime(event.startsAt)}.\n` +
      `Mark people as they arrive. You can change a mark until ${longDate(closesAt)}.`,
    button: OPEN_CHECKIN,
    path: checkinPathOf(event.eventId),
  };
}

/** Between opening and the start: later it would only be old news. */
const opening = (startsAt: Date, now: Date) =>
  now >= new Date(startsAt.getTime() - OPENS_BEFORE_START_MS) && now < startsAt;

/** Discord's answer when a person takes no messages from the bot. */
const INBOX_CLOSED = 50007;

interface Told {
  sent: number;
  /** Not decided on: tried again at the next tick. */
  failed: number;
  /** Claimed, but Discord did not take it. */
  refused: number;
  /** Of those, the ones that are not simply a closed inbox. */
  broken: number;
}

type Store = Awaited<ReturnType<OpeningTickDeps['store']>>;

/**
 * One event's hosts, one by one. The going list is only read when somebody
 * is left to tell, and then once.
 */
async function tellHosts(
  deps: OpeningTickDeps,
  store: Store,
  listed: HostEvent,
): Promise<Told> {
  const count: Told = { sent: 0, failed: 0, refused: 0, broken: 0 };
  const note = (what: string, error: unknown) =>
    logger.warn(
      `Check-in opening, ${what}: ${error instanceof Error ? error.name : 'Error'}`,
    );
  /** Their Discord account, when they are to be told; undefined when not, or when that cannot be told now. */
  const recipient = async (memberId: string) => {
    try {
      if (await deps.stopped(memberId)) {
        return undefined;
      }
      const person = await deps.reach(memberId);
      return person &&
        (await deps.includes({
          meetupMemberId: memberId,
          leadership: person.leadership,
        }))
        ? person.discordId
        : undefined;
    } catch (error: unknown) {
      count.failed += 1;
      note('a host could not be looked up', error);
      return undefined;
    }
  };
  /** Looked at last: they may have pressed Stop a moment ago. */
  const stillWanted = async (memberId: string) => {
    try {
      return !(await deps.stopped(memberId));
    } catch (error: unknown) {
      count.failed += 1;
      note('a choice could not be read', error);
      return false;
    }
  };
  /* eslint-disable no-await-in-loop -- claim, then send, one by one */
  try {
    const told = await store.told(listed.id);
    let someone = false;
    for (const { id } of listed.hosts) {
      someone ||= !told.has(id) && (await recipient(id)) !== undefined;
    }
    if (!someone) {
      return count;
    }
    count.failed = 0;
    const event = await deps.freshEvent(listed.id);
    if (event.cancelled || !opening(event.startsAt, deps.now())) {
      return count;
    }
    for (const memberId of new Set(event.hostIds)) {
      const discordId = told.has(memberId)
        ? undefined
        : await recipient(memberId);
      if (
        discordId !== undefined &&
        (await stillWanted(memberId)) &&
        opening(event.startsAt, deps.now()) &&
        (await store.claim(listed.id, memberId))
      ) {
        try {
          await deps.send(discordId, openingWords(event), {
            memberId,
            eventId: listed.id,
          });
          count.sent += 1;
        } catch (error: unknown) {
          // Claimed, so never again: perhaps it did arrive.
          count.refused += 1;
          if ((error as { code?: unknown } | null)?.code !== INBOX_CLOSED) {
            count.broken += 1;
          }
          note('a message was not sent', error);
        }
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof EventNotFoundError)) {
      count.failed += 1;
      note('an event could not be read', error);
    }
  }
  /* eslint-enable no-await-in-loop */
  return count;
}

/**
 * Staff hear when Discord fails, or takes none of several messages. One
 * closed inbox is that person's own choice. Never rejects.
 */
async function reportRefused(deps: OpeningTickDeps, all: Told): Promise<void> {
  const tried = all.sent + all.refused;
  if (all.broken === 0 && !(all.refused > 1 && all.sent === 0)) {
    return;
  }
  await deps
    .alert({
      title: 'Some hosts were not told that check-in is open',
      description:
        `Discord did not take ${all.refused} of ${tried} messages just now. They are not sent again. ` +
        'Check-in itself works, and hosts can open it from Home.',
    })
    .catch(() => undefined);
}

/** One tick; the messages that went out, or undefined when it did not run. */
export async function runOpeningTick(
  deps: OpeningTickDeps,
): Promise<number | undefined> {
  return runPathTick(
    deps,
    {
      key: OPENING_LEASE_KEY,
      ttlSec: OPENING_LEASE_TTL_SEC,
      anyHour: true,
    },
    async (now) => {
      const events = (await deps.upcoming(now)).filter(
        (event) =>
          CHECKIN_ID.test(event.id) && opening(new Date(event.dateTime), now),
      );
      if (events.length === 0) {
        return 0;
      }
      const store = await deps.store();
      const all: Told = { sent: 0, failed: 0, refused: 0, broken: 0 };
      for (const event of events) {
        // eslint-disable-next-line no-await-in-loop -- one event after another
        const result = await tellHosts(deps, store, event);
        all.sent += result.sent;
        all.failed += result.failed;
        all.refused += result.refused;
        all.broken += result.broken;
      }
      await reportRefused(deps, all);
      if (all.failed > 0) {
        // The tick counts as failed, so that this going on is alerted.
        throw new Error(
          `could not tell about ${all.failed} host(s) or event(s)`,
        );
      }
      return all.sent;
    },
  );
}
