/**
 * Asks hosts how a new host did, the day after they co-hosted together.
 * Same shape as the announce tick (src/lib/hosts/announceTick.ts): a Redis
 * lease so one process runs it at a time, the asks in Postgres so a restart
 * loses nothing, and a claim per ask before its message goes out, so nobody
 * is messaged twice. The row on the host's Home is the ask itself: the
 * Discord message is only a pointer to it, and a message that cannot be
 * sent loses nothing.
 */
import dayjs from 'dayjs';
import { Client } from 'discord.js';
import crypto from 'node:crypto';
import { Logger } from 'tslog';

import { tz } from '../../util/timezone.js';
import { KeyValueCache } from '../cache/base.js';
import { countsAsHosted } from '../helpers/countedEvents.js';
import { logAlert } from '../helpers/discordLogger.js';
import type { AnnounceSchedulerOptions } from '../hosts/announceTick.js';
import { releaseOwnedKey } from '../reports/buildLease.js';
import type {
  FeedbackAsk,
  NewAsk,
  PostgresFeedbackRepository,
} from '../repositories/postgresFeedbackRepository.js';
import type { HostRecord, HostedWith } from './newHost.js';

const logger = new Logger({ name: 'feedbackTick' });

const DAY_MS = 24 * 60 * 60 * 1000;
export const FEEDBACK_TICK_MS = 10 * 60 * 1000;
export const FEEDBACK_LEASE_KEY = 'cohost-feedback-claim';
export const FEEDBACK_LEASE_TTL_SEC = 5 * 60;
/** Taken once a day by the tick that deletes old feedback. */
export const FEEDBACK_PURGE_KEY = 'cohost-feedback-purge';
export const FEEDBACK_PURGE_EVERY_SEC = 24 * 60 * 60;
/** An event older than this is not asked about automatically. */
export const ASK_WITHIN_DAYS = 7;
export const REMIND_AFTER_DAYS = 3;
export const CLOSES_AFTER_DAYS = 14;
/** Messages go out from 10:00 up to 20:00, Pacific. */
export const SEND_HOURS = { from: 10, to: 20 };

/**
 * The most messages one tick sends, asks first, then reminders. The rest
 * stay unclaimed for the next ticks, so widening the flag cannot send a burst.
 */
export const MAX_MESSAGES_PER_TICK = 20;

export type FeedbackNews = 'feedback-asked' | 'feedback-reminder';

const pacificDay = (date: Date | string) =>
  tz(dayjs(date)).format('YYYY-MM-DD');

/**
 * Pure: who to ask about these events. Every other host of a counted event
 * is asked about each new host on it, from the Pacific day after the event,
 * for events from `startedAt` on and at most ASK_WITHIN_DAYS old. "New" is
 * the record as it is now, which includes the event itself. Someone with
 * no record is not asked about: that is unknown, not new.
 */
export function asksFor(
  events: HostedWith[],
  records: Map<string, HostRecord>,
  startedAt: Date,
  now: Date,
): NewAsk[] {
  const today = pacificDay(now);
  return events
    .filter((event) => {
      const at = new Date(event.dateTime);
      return (
        countsAsHosted(event) &&
        event.hostIds.length > 1 &&
        at >= startedAt &&
        now.getTime() - at.getTime() < ASK_WITHIN_DAYS * DAY_MS &&
        pacificDay(at) < today
      );
    })
    .flatMap((event) => {
      const eventAt = new Date(event.dateTime);
      return event.hostIds
        .filter((id) => records.get(id)?.newHost === true)
        .flatMap((aboutId) =>
          event.hostIds
            .filter((askedId) => askedId !== aboutId)
            .map((askedId) => ({
              eventId: event.eventId,
              eventTitle: event.title,
              eventAt,
              aboutId,
              askedId,
              closesAt: new Date(
                eventAt.getTime() + CLOSES_AFTER_DAYS * DAY_MS,
              ),
            })),
        );
    });
}

export interface FeedbackTickDeps {
  now: () => Date;
  cache: () => Promise<KeyValueCache>;
  store: () => Promise<
    Pick<
      PostgresFeedbackRepository,
      'startedAt' | 'add' | 'untold' | 'dueReminders' | 'claim'
    >
  >;
  /** Live past events from `since` on, with their hosts. */
  recentEvents: (since: Date) => Promise<HostedWith[]>;
  /** Rejects when the snapshot cannot be trusted (see freshHostRecords). */
  records: (memberIds: string[]) => Promise<Map<string, HostRecord>>;
  /** The flag includes this host; false when it cannot be read. */
  included: (askedId: string) => Promise<boolean>;
  /** The flag is not Off. */
  active: () => Promise<boolean>;
  /** One message to one host about one event: every ask is theirs, for it. */
  tell: (news: FeedbackNews, asks: FeedbackAsk[]) => Promise<void>;
  /** Deletes feedback past its 12 months; how many rows. Works with the flag Off. */
  purge: (now: Date) => Promise<number>;
  newLeaseValue?: () => string;
}

export interface FeedbackTickResult {
  /** Messages asking, and reminding, that this tick sent or tried to. */
  asked: number;
  reminded: number;
  skipped: boolean;
}

/** Writes the asks that are due. Nothing is written when anything cannot be read. */
async function addAsks(
  deps: FeedbackTickDeps,
  store: Awaited<ReturnType<FeedbackTickDeps['store']>>,
  now: Date,
): Promise<void> {
  const startedAt = await store.startedAt();
  const since = new Date(
    Math.max(startedAt.getTime(), now.getTime() - ASK_WITHIN_DAYS * DAY_MS),
  );
  const events = (await deps.recentEvents(since)).filter(
    (event) => event.hostIds.length > 1,
  );
  if (events.length === 0) {
    return;
  }
  const records = await deps.records([
    ...new Set(events.flatMap((event) => event.hostIds)),
  ]);
  const asks = asksFor(events, records, startedAt, now);
  const askedIds = [...new Set(asks.map((ask) => ask.askedId))];
  const included = new Set(
    (
      await Promise.all(
        askedIds.map(async (id) => {
          const included = await deps.included(id);
          return included ? id : '';
        }),
      )
    ).filter((id) => id !== ''),
  );
  await store.add(asks.filter((ask) => included.has(ask.askedId)));
}

/**
 * One message per host and event, however many new hosts it had. The asks
 * are claimed first: a message that fails is logged and not sent again.
 */
async function tellAll(
  deps: FeedbackTickDeps,
  store: Awaited<ReturnType<FeedbackTickDeps['store']>>,
  news: FeedbackNews,
  asks: FeedbackAsk[],
  now: Date,
  budget: number,
): Promise<number> {
  const groups = new Map<string, FeedbackAsk[]>();
  asks.forEach((ask) => {
    const key = `${ask.askedId} ${ask.eventId}`;
    groups.set(key, [...(groups.get(key) ?? []), ask]);
  });
  let sent = 0;
  for (const group of groups.values()) {
    if (sent >= budget) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const claimed = await store.claim(
      group.map((ask) => ask.id),
      news === 'feedback-asked' ? 'told' : 'reminded',
      now,
    );
    const mine = group.filter((ask) => claimed.includes(ask.id));
    if (mine.length === 0) {
      continue;
    }
    sent += 1;
    try {
      // eslint-disable-next-line no-await-in-loop
      await deps.tell(news, mine);
    } catch (error: unknown) {
      logger.warn(
        `Feedback message (${news}) not sent: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
  }
  return sent;
}

/**
 * Deletes old feedback, once in FEEDBACK_PURGE_EVERY_SEC. Never throws. The
 * day is taken first, so a failed delete is tried again the next day: the
 * delete goes by age alone, and a missed day loses nothing.
 */
async function purgeOnceADay(
  deps: FeedbackTickDeps,
  cache: KeyValueCache,
): Promise<void> {
  try {
    if (
      await cache.exclusive_set(
        FEEDBACK_PURGE_KEY,
        '1',
        FEEDBACK_PURGE_EVERY_SEC,
      )
    ) {
      const gone = await deps.purge(deps.now());
      logger.info(`Old feedback deleted: ${gone} rows`);
    }
  } catch (error: unknown) {
    logger.error(
      `Old feedback not deleted: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
}

/**
 * One tick. No messages with the flag Off, or outside SEND_HOURS. A snapshot
 * that cannot be read stops new asks only: the stored ones are still told
 * and reminded. Old feedback is deleted last, once a day, whatever the hour
 * and the flag: turning the feature off must not keep old answers.
 */
export async function runFeedbackTick(
  deps: FeedbackTickDeps,
): Promise<FeedbackTickResult> {
  const cache = await deps.cache();
  const lease = deps.newLeaseValue?.() ?? crypto.randomUUID();
  if (
    !(await cache.exclusive_set(
      FEEDBACK_LEASE_KEY,
      lease,
      FEEDBACK_LEASE_TTL_SEC,
    ))
  ) {
    return { asked: 0, reminded: 0, skipped: true };
  }
  try {
    const now = deps.now();
    const hour = tz(dayjs(now)).hour();
    if (
      hour < SEND_HOURS.from ||
      hour >= SEND_HOURS.to ||
      !(await deps.active())
    ) {
      return { asked: 0, reminded: 0, skipped: false };
    }
    const store = await deps.store();
    try {
      await addAsks(deps, store, now);
    } catch (error: unknown) {
      logger.warn(
        `Feedback asks not written: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    const asked = await tellAll(
      deps,
      store,
      'feedback-asked',
      await store.untold(now),
      now,
      MAX_MESSAGES_PER_TICK,
    );
    const reminded = await tellAll(
      deps,
      store,
      'feedback-reminder',
      await store.dueReminders(
        now,
        new Date(now.getTime() - REMIND_AFTER_DAYS * DAY_MS),
      ),
      now,
      MAX_MESSAGES_PER_TICK - asked,
    );
    return { asked, reminded, skipped: false };
  } finally {
    await purgeOnceADay(deps, cache);
    await releaseOwnedKey(cache, FEEDBACK_LEASE_KEY, lease).catch(
      (error: unknown) => {
        logger.warn(
          `Feedback lease release failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
      },
    );
  }
}

/**
 * Ticks once now and every FEEDBACK_TICK_MS. A tick still running when the
 * next one fires is skipped. Without DATABASE_URL it never starts.
 */
export function startFeedbackScheduler(
  client: Client,
  makeDeps: () => FeedbackTickDeps,
  options: AnnounceSchedulerOptions = {},
): void {
  const env = options.env ?? process.env;
  const log = options.log ?? logger;
  if (!env.DATABASE_URL) {
    log.warn('Feedback scheduler disabled: DATABASE_URL is not set');
    return;
  }
  let running = false;
  let failures = 0;
  const perHour = Math.round((60 * 60 * 1000) / FEEDBACK_TICK_MS);
  const tick = () => {
    if (running) {
      return;
    }
    running = true;
    // makeDeps runs inside the promise: if it throws, this tick fails like
    // any other and the schedulers started after this one still start.
    new Promise<FeedbackTickResult>((resolve) => {
      resolve(runFeedbackTick(makeDeps()));
    })
      .then(() => {
        failures = 0;
      })
      .catch((error: unknown) => {
        failures += 1;
        log.error(
          `Feedback tick failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        // An hour of failures: say so once in Discord, then once an hour.
        if (failures % perHour === 0) {
          logAlert(client, {
            title: 'Hosts are not being asked about new co-hosts',
            description:
              `The feedback tick has failed ${failures} times in a row; the ` +
              'questions stay on Home and no messages go out. Details are in the process log.',
          }).catch(() => undefined);
        }
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  (options.setIntervalFn ?? setInterval)(tick, FEEDBACK_TICK_MS);
}
