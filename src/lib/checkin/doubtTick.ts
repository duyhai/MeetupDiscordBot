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
 * Runs at every hour, as the notes themselves do. Gives back how many went.
 */
export async function runDoubtTick(deps: DoubtTickDeps): Promise<number> {
  if (!(await deps.active())) {
    return 0;
  }
  const store = await deps.store();
  const waiting = await store.waitingDoubts(
    new Date(deps.now().getTime() - DOUBT_KEPT_MS),
    DOUBTS_PER_TICK,
  );
  let went = 0;
  for (const { eventId, memberId, host } of waiting) {
    let about = {
      eventTitle: 'An event that is no longer on Meetup',
      eventUrl: `https://www.meetup.com/${Configuration.meetup.groupUrlName}/events/${eventId}/`,
    };
    try {
      // eslint-disable-next-line no-await-in-loop -- one note at a time
      const event = await deps.event(eventId);
      about = { eventTitle: event.title, eventUrl: event.eventUrl };
    } catch (error: unknown) {
      if (!(error instanceof EventNotFoundError)) {
        // Meetup cannot say which event it is: with the next tick.
        logger.warn(
          `Check-in note waits, its event could not be read: ${error instanceof Error ? error.name : 'Error'}`,
        );
        continue;
      }
    }
    // eslint-disable-next-line no-await-in-loop
    const { sent } = await sendCheckinNote(
      {
        post: deps.alert,
        claim: (input) => store.claimNote(input),
        sent: (id) => store.noteSent(id),
        release: (id) => store.releaseNote(id),
      },
      { kind: 'not-sure', eventId, ...about, hostId: host, memberId },
    );
    if (sent === 'not-sent') {
      // Discord does not take them now: no use asking for the others.
      break;
    }
    went += sent === 'sent' ? 1 : 0;
  }
  return went;
}
