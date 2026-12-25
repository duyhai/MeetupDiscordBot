/**
 * Tells an event's hosts and co-hosts, once each and privately, that
 * check-in is open: from one hour before the start until the start.
 *
 * Only people the check-in switch includes, asked for each one as the page
 * asks it, and only people the host site lets in (`reach`). The event is
 * read again right before sending, so a cancelled or moved one gets
 * nothing. Each message is claimed in Postgres before it goes out: a
 * restart or a second process never sends it twice, and one that is refused
 * is only logged, since the strip and the button on Home are there anyway.
 * What fails before the claim is tried again at the next tick.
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
import { safeTitle } from '../hostingPath/cohostMessages.js';
import {
  PathSchedule,
  PathTickDeps,
  runPathTick,
} from '../hostingPath/pathTick.js';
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
  store: () => Promise<{
    told(eventId: string): Promise<Set<string>>;
    claim(eventId: string, memberId: string): Promise<boolean>;
  }>;
  send: (discordId: string, message: OpeningMessage) => Promise<unknown>;
}

/** The message, word for word. */
export function openingWords(event: CheckinEvent): OpeningMessage {
  const closesAt = new Date(event.endsAt.getTime() + CHANGE_WINDOW_MS);
  return {
    content:
      `Check-in is open for **${safeTitle(event.title, 200)}**, which starts at ${shortTime(event.startsAt)}.\n` +
      `Mark people as they arrive. You can change a mark until ${longDate(closesAt)}.`,
    button: 'Open check-in',
    path: `/host/events/${event.eventId}/checkin`,
  };
}

/** Between opening and the start: later it would only be old news. */
const opening = (startsAt: Date, now: Date) =>
  now >= new Date(startsAt.getTime() - OPENS_BEFORE_START_MS) && now < startsAt;

type Store = Awaited<ReturnType<OpeningTickDeps['store']>>;

/**
 * One event's hosts, one by one. The going list is only read when somebody
 * is left to tell, and then once.
 */
async function tellHosts(
  deps: OpeningTickDeps,
  store: Store,
  listed: HostEvent,
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const note = (what: string, error: unknown) =>
    logger.warn(
      `Check-in opening, ${what}: ${error instanceof Error ? error.name : 'Error'}`,
    );
  /** Their Discord account, when they are to be told; undefined when not, or when that cannot be told now. */
  const recipient = async (memberId: string) => {
    try {
      const person = await deps.reach(memberId);
      return person &&
        (await deps.includes({
          meetupMemberId: memberId,
          leadership: person.leadership,
        }))
        ? person.discordId
        : undefined;
    } catch (error: unknown) {
      failed += 1;
      note('a host could not be looked up', error);
      return undefined;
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
      return { sent, failed };
    }
    failed = 0;
    const event = await deps.freshEvent(listed.id);
    if (event.cancelled || !opening(event.startsAt, deps.now())) {
      return { sent, failed };
    }
    for (const memberId of new Set(event.hostIds)) {
      const discordId = told.has(memberId)
        ? undefined
        : await recipient(memberId);
      if (
        discordId !== undefined &&
        opening(event.startsAt, deps.now()) &&
        (await store.claim(listed.id, memberId))
      ) {
        try {
          await deps.send(discordId, openingWords(event));
          sent += 1;
        } catch (error: unknown) {
          // Claimed, so never again: perhaps it did arrive.
          note('a message was not sent', error);
        }
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof EventNotFoundError)) {
      failed += 1;
      note('an event could not be read', error);
    }
  }
  /* eslint-enable no-await-in-loop */
  return { sent, failed };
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
      let sent = 0;
      let failed = 0;
      for (const event of events) {
        // eslint-disable-next-line no-await-in-loop -- one event after another
        const result = await tellHosts(deps, store, event);
        sent += result.sent;
        failed += result.failed;
      }
      if (failed > 0) {
        // The tick counts as failed, so that this going on is alerted.
        throw new Error(`could not tell about ${failed} host(s) or event(s)`);
      }
      return sent;
    },
  );
}
