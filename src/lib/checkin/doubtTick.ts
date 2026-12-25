import { Logger } from 'tslog';

import Configuration from '../../configuration.js';
import { EventNotFoundError } from '../fees/rsvpRead.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import type { PostgresCheckinRepository } from '../repositories/postgresCheckinRepository.js';
import { sendCheckinNote } from './notes.js';
import type { CheckinEvent } from './service.js';

const logger = new Logger({ name: 'checkinDoubts' });

const DAY_MS = 24 * 60 * 60 * 1000;
/** Older than this and leadership is not told any more. */
export const DOUBT_KEPT_MS = 30 * DAY_MS;
/** Notes one tick sends at most; the rest go with the next ones. */
export const DOUBTS_PER_TICK = 20;

export const DOUBT_SCHEDULE = {
  name: 'Check-in notes',
  everyMs: 5 * 60 * 1000,
  failing: {
    title: 'Check-in notes are not being sent',
    description:
      'When a host is not sure about a photo and the note does not go at once, the bot sends it later. That is not working now.',
  },
};

export interface DoubtTickDeps {
  now: () => Date;
  /** Whether check-in is on for anybody; nothing is read while it is not. */
  active: () => Promise<boolean>;
  store: () => Promise<
    Pick<
      PostgresCheckinRepository,
      'waitingDoubts' | 'claimNote' | 'noteSent' | 'releaseNote'
    >
  >;
  /** As the routes read it; rejects with EventNotFoundError when it is gone. */
  event: (meetupEventId: string) => Promise<CheckinEvent>;
  alert: (entry: LogEntry) => Promise<unknown>;
}

/**
 * Sends leadership every "not sure" they have not been told about: its note
 * could not be posted, or the site stopped before it was. What is waiting
 * is read from the store (waitingDoubts), so nothing is lost with a
 * restart, and each note is claimed there first, so it goes once whoever
 * sends it: two processes, or a host pressing "Send the note again".
 *
 * It only sends notes. It never writes a mark, a match or a no-show.
 *
 * An event that cannot be read holds up its own notes only: the rest of the
 * tick goes on without it. When notes wait and none of their events could
 * be read, the tick fails, so the scheduler's alert goes out.
 *
 * Runs at every hour, as the notes themselves do. Gives back how many went.
 */
export async function runDoubtTick(deps: DoubtTickDeps): Promise<number> {
  if (!(await deps.active())) {
    return 0;
  }
  const store = await deps.store();
  const since = new Date(deps.now().getTime() - DOUBT_KEPT_MS);
  /** What each event is called in its notes; null: it could not be read. */
  const events = new Map<
    string,
    { eventTitle: string; eventUrl: string } | null
  >();
  const about = async (eventId: string) => {
    const known = events.get(eventId);
    if (known !== undefined) {
      return known;
    }
    let found: { eventTitle: string; eventUrl: string } | null;
    try {
      const event = await deps.event(eventId);
      found = { eventTitle: event.title, eventUrl: event.eventUrl };
    } catch (error: unknown) {
      if (error instanceof EventNotFoundError) {
        found = {
          eventTitle: 'An event that is no longer on Meetup',
          eventUrl: `https://www.meetup.com/${Configuration.meetup.groupUrlName}/events/${eventId}/`,
        };
      } else {
        // Meetup cannot say which event it is: with the next tick.
        logger.warn(
          `Check-in notes wait, their event could not be read: ${error instanceof Error ? error.name : 'Error'}`,
        );
        found = null;
      }
    }
    events.set(eventId, found);
    return found;
  };
  const unread = () =>
    [...events].filter(([, found]) => found === null).map(([id]) => id);

  let tried = 0;
  let went = 0;
  let more = true;
  while (more) {
    const left = unread();
    // eslint-disable-next-line no-await-in-loop -- one look after the other
    const waiting = await store.waitingDoubts(since, DOUBTS_PER_TICK, left);
    for (const { eventId, memberId, host } of waiting) {
      // eslint-disable-next-line no-await-in-loop -- one note at a time
      const event = await about(eventId);
      if (event === null) {
        continue;
      }
      if (tried >= DOUBTS_PER_TICK) {
        return went;
      }
      tried += 1;
      // eslint-disable-next-line no-await-in-loop
      const { sent } = await sendCheckinNote(
        {
          post: deps.alert,
          claim: (input) => store.claimNote(input),
          sent: (id) => store.noteSent(id),
          release: (id) => store.releaseNote(id),
        },
        {
          kind: 'not-sure',
          eventId,
          ...event,
          sentBy: host,
          via: 'host',
          memberId,
        },
      );
      if (sent === 'not-sent') {
        // Discord does not take them now: no use asking for the others.
        return went;
      }
      went += sent === 'sent' ? 1 : 0;
    }
    // Look again only when unreadable events took places from newer notes.
    more = waiting.length === DOUBTS_PER_TICK && unread().length > left.length;
  }
  if (events.size > 0 && unread().length === events.size) {
    throw new Error('none of the events with waiting notes could be read');
  }
  return went;
}
