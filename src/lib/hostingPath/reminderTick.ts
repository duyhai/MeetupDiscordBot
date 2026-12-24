/**
 * Reminds an event's hosts, once, about a co-host request nobody answered.
 * The request is claimed in Postgres before its message goes out, so a
 * restart or a second process never reminds twice; one that then fails is
 * only logged, and the request still waits on its own page.
 */
import { Logger } from 'tslog';

import type { HostEvent } from '../hosts/hostEvents.js';
import type { PostgresCohostRepository } from '../repositories/postgresCohostRepository.js';
import { worthReminding } from './cohostRules.js';
import { PathSchedule, PathTickDeps, runPathTick } from './pathTick.js';

const logger = new Logger({ name: 'reminderTick' });

const DAY_MS = 24 * 60 * 60 * 1000;
export const REMINDER_LEASE_KEY = 'cohost-reminder-claim';
export const REMINDER_LEASE_TTL_SEC = 5 * 60;
/** How long a request waits before its one reminder. */
export const REMIND_AFTER_DAYS = 2;
/**
 * One that has waited this long without a reminder gets none: the flag was
 * Off or the bot was down, and turning it back on must not send old ones.
 */
export const REMIND_WITHIN_DAYS = 7;
/** Messages, not requests: an event may have several hosts. A tick may pass it by one event's hosts. */
export const MAX_REMINDERS_PER_TICK = 20;

export const REMINDER_SCHEDULE: PathSchedule = {
  name: 'Co-host reminder',
  everyMs: 10 * 60 * 1000,
  failing: {
    title: 'Hosts are not being reminded about co-host requests',
    description:
      'Requests still wait on the request page, but no reminders go out.',
  },
};

export interface ReminderTickDeps extends PathTickDeps {
  store: () => Promise<
    Pick<PostgresCohostRepository, 'unanswered' | 'claimReminder'>
  >;
  /** The group's upcoming events; rejects when they cannot be read. */
  upcoming: () => Promise<HostEvent[]>;
  /** The event's hosts who can answer its requests. */
  hostsToTell: (event: HostEvent) => Promise<string[]>;
  /**
   * Whether the request page offers Accept for this event, not only Decline
   * (COHOST_WRITE_EVENTS).
   */
  canAccept: (eventId: string) => boolean;
  tell: (
    event: HostEvent,
    requestId: string,
    toMemberIds: string[],
  ) => Promise<void>;
}

/** One tick; resolves to the messages it sent or tried to. */
export async function runReminderTick(deps: ReminderTickDeps): Promise<number> {
  const sent = await runPathTick(
    deps,
    { key: REMINDER_LEASE_KEY, ttlSec: REMINDER_LEASE_TTL_SEC },
    async (now) => {
      const store = await deps.store();
      const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS);
      const waiting = await store.unanswered(
        daysAgo(REMIND_WITHIN_DAYS),
        daysAgo(REMIND_AFTER_DAYS),
      );
      if (waiting.length === 0) {
        return 0;
      }
      const upcoming = await deps.upcoming();
      let messages = 0;
      for (const request of waiting) {
        if (messages >= MAX_REMINDERS_PER_TICK) {
          break;
        }
        const event = upcoming.find((e) => e.id === request.eventId);
        if (
          event === undefined ||
          !worthReminding(event, now) ||
          !deps.canAccept(event.id) ||
          // Already a host on Meetup: there is nothing left to answer.
          event.hosts.some((host) => host.id === request.meetupMemberId)
        ) {
          continue;
        }
        try {
          // eslint-disable-next-line no-await-in-loop -- claim, then send, one by one
          const to = await deps.hostsToTell(event);
          if (to.length === 0) {
            continue;
          }
          // Asked again before each one: switched Off, a run stops here.
          // eslint-disable-next-line no-await-in-loop
          if (!(await deps.active())) {
            break;
          }
          if (
            // eslint-disable-next-line no-await-in-loop
            !(await store.claimReminder(request.id, event.id, now))
          ) {
            continue;
          }
          messages += to.length;
          // eslint-disable-next-line no-await-in-loop
          await deps.tell(event, request.id, to);
        } catch (error: unknown) {
          logger.warn(
            `Co-host reminder not sent: ${error instanceof Error ? error.name : 'Error'}`,
          );
        }
      }
      return messages;
    },
  );
  return sent ?? 0;
}
