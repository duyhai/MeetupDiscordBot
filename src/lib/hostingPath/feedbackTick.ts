/**
 * Asks hosts how a new host did, the day after they co-hosted together.
 * Same shape as the announce tick (src/lib/hosts/announceTick.ts): a Redis
 * lease so one process runs it at a time, the asks in Postgres so a restart
 * loses nothing, and a claim per ask before its message goes out, so nobody
 * is messaged twice. The row on the host's Home is the ask itself: the
 * Discord message is only a pointer to it, and a message that cannot be
 * sent loses nothing.
 *
 * The same tick welcomes people the day after their first co-hosted event
 * (welcomeMessage.ts), once per person, and deletes old feedback once a day.
 */
import dayjs from 'dayjs';
import { Client } from 'discord.js';
import crypto from 'node:crypto';
import { Logger } from 'tslog';

import { tz } from '../../util/timezone.js';
import { KeyValueCache } from '../cache/base.js';
import { countsAsHosted } from '../helpers/countedEvents.js';
import { LogEntry, logAlert } from '../helpers/discordLogger.js';
import type { AnnounceSchedulerOptions } from '../hosts/announceTick.js';
import type {
  FeedbackAsk,
  NewAsk,
  PostgresFeedbackRepository,
} from '../repositories/postgresFeedbackRepository.js';
import type { HostRecord, HostedWith } from './newHost.js';
import { tickCache } from './tickCache.js';
import type { WelcomeEvent } from './welcomeMessage.js';

const logger = new Logger({ name: 'feedbackTick' });

const DAY_MS = 24 * 60 * 60 * 1000;
export const FEEDBACK_TICK_MS = 10 * 60 * 1000;
export const FEEDBACK_LEASE_KEY = 'cohost-feedback-claim';
export const FEEDBACK_LEASE_TTL_SEC = 5 * 60;
/** Taken once a day by the tick that deletes old feedback. */
export const FEEDBACK_PURGE_KEY = 'cohost-feedback-purge';
export const FEEDBACK_PURGE_EVERY_SEC = 24 * 60 * 60;
/** How many days in a row the delete has failed, and when staff were told. */
export const FEEDBACK_PURGE_FAILS_KEY = 'cohost-feedback-purge-fails';
/** Staff are told when it has failed this many days in a row. */
export const PURGE_ALERT_AFTER_DAYS = 3;
/** Once told, they are told again after this many more failed days. */
export const PURGE_ALERT_REPEAT_DAYS = 7;
/** An event older than this is not asked about automatically. */
export const ASK_WITHIN_DAYS = 7;
export const REMIND_AFTER_DAYS = 3;
export const CLOSES_AFTER_DAYS = 14;
/** Messages go out from 10:00 up to 20:00, Pacific. */
export const SEND_HOURS = { from: 10, to: 20 };

/**
 * The most messages one tick sends: asks, then reminders, then welcomes. The rest
 * stay unclaimed for the next ticks, so widening the flag cannot send a burst.
 */
export const MAX_MESSAGES_PER_TICK = 20;

export type FeedbackNews = 'feedback-asked' | 'feedback-reminder';

const pacificDay = (date: Date | string) =>
  tz(dayjs(date)).format('YYYY-MM-DD');

/**
 * A counted event with several hosts, from `startedAt` on, at most
 * ASK_WITHIN_DAYS old, and on a Pacific day before today.
 */
function isDue(event: HostedWith, startedAt: Date, now: Date): boolean {
  const at = new Date(event.dateTime);
  return (
    countsAsHosted(event) &&
    event.hostIds.length > 1 &&
    at >= startedAt &&
    now.getTime() - at.getTime() < ASK_WITHIN_DAYS * DAY_MS &&
    pacificDay(at) < pacificDay(now)
  );
}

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
  return events
    .filter((event) => isDue(event, startedAt, now))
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

/**
 * Pure: who to welcome, and for which event. Someone still new (never the
 * only host) whose first counted event is one of these: a second one, or a
 * first one hosted alone, is never welcomed. No record: unknown, not new.
 */
export function welcomesFor(
  events: HostedWith[],
  records: Map<string, HostRecord>,
  startedAt: Date,
  now: Date,
): { memberId: string; event: HostedWith }[] {
  return events
    .filter((event) => isDue(event, startedAt, now))
    .flatMap((event) =>
      event.hostIds
        .filter((id) => {
          const record = records.get(id);
          return (
            record?.newHost === true &&
            !record.hosted.some(
              (other) =>
                other.dateTime < event.dateTime ||
                // Two at the same time: one of them is the first.
                (other.dateTime === event.dateTime &&
                  other.eventId < event.eventId),
            )
          );
        })
        .map((memberId) => ({ memberId, event })),
    );
}

export interface FeedbackTickDeps {
  now: () => Date;
  cache: () => Promise<KeyValueCache>;
  store: () => Promise<
    Pick<
      PostgresFeedbackRepository,
      | 'startedAt'
      | 'add'
      | 'untold'
      | 'dueReminders'
      | 'claim'
      | 'welcomeStartedAt'
      | 'claimWelcome'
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
  /** An active ban or suspension now. Rejects when that cannot be read. */
  barred: (memberId: string) => Promise<boolean>;
  /** undefined when their Meetup has no linked Discord. */
  discordIdFor: (memberId: string) => Promise<string | undefined>;
  /** One welcome to one person, about their first co-hosted event. */
  welcome: (
    discordId: string,
    event: WelcomeEvent,
    now: Date,
  ) => Promise<unknown>;
  /** A plain post for staff; it pings nobody. true once it is posted. */
  alert: (entry: LogEntry) => Promise<unknown>;
  /** Deletes feedback past its 12 months; how many rows. Works with the flag Off. */
  purge: (now: Date) => Promise<number>;
  newLeaseValue?: () => string;
}

export interface FeedbackTickResult {
  /** Messages asking, reminding and welcoming that this tick sent or tried to. */
  asked: number;
  reminded: number;
  welcomed: number;
  skipped: boolean;
}

interface Recent {
  /** Past events of the last ASK_WITHIN_DAYS with several hosts. */
  events: HostedWith[];
  /** Of everyone who hosted one of them. */
  records: Map<string, HostRecord>;
}

async function readRecent(deps: FeedbackTickDeps, now: Date): Promise<Recent> {
  const since = new Date(now.getTime() - ASK_WITHIN_DAYS * DAY_MS);
  const events = (await deps.recentEvents(since)).filter(
    (event) => event.hostIds.length > 1,
  );
  const ids = [...new Set(events.flatMap((event) => event.hostIds))];
  return {
    events,
    records:
      ids.length === 0
        ? new Map<string, HostRecord>()
        : await deps.records(ids),
  };
}

/** The ones of these members the flag includes. */
async function includedOf(
  deps: FeedbackTickDeps,
  memberIds: string[],
): Promise<Set<string>> {
  const ids = [...new Set(memberIds)];
  const answers = await Promise.all(ids.map((id) => deps.included(id)));
  return new Set(ids.filter((_id, i) => answers[i]));
}

/** Writes the asks that are due. */
async function addAsks(
  deps: FeedbackTickDeps,
  store: Awaited<ReturnType<FeedbackTickDeps['store']>>,
  { events, records }: Recent,
  now: Date,
): Promise<void> {
  const asks = asksFor(events, records, await store.startedAt(), now);
  const included = await includedOf(
    deps,
    asks.map((ask) => ask.askedId),
  );
  await store.add(asks.filter((ask) => included.has(ask.askedId)));
}

/**
 * One person's welcome; true when it was sent or tried. Claimed only once
 * nothing else stands in the way: someone barred, or with no linked
 * Discord, keeps their one welcome for as long as their event is recent.
 */
async function welcomeOne(
  deps: FeedbackTickDeps,
  store: Awaited<ReturnType<FeedbackTickDeps['store']>>,
  memberId: string,
  event: HostedWith,
  now: Date,
): Promise<boolean> {
  let claimed = false;
  try {
    if (await deps.barred(memberId)) {
      return false;
    }
    const discordId = await deps.discordIdFor(memberId);
    if (discordId === undefined) {
      return false;
    }
    claimed = await store.claimWelcome(memberId, now);
    if (claimed) {
      await deps.welcome(discordId, event, now);
    }
  } catch (error: unknown) {
    // Only the name: a message may carry an id.
    logger.warn(
      `Welcome not sent: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
  return claimed;
}

/**
 * Welcomes whoever is due. `recent` is undefined when it could not be read;
 * the start is still recorded, so events after it count.
 */
async function welcomeAll(
  deps: FeedbackTickDeps,
  store: Awaited<ReturnType<FeedbackTickDeps['store']>>,
  recent: Recent | undefined,
  now: Date,
  budget: number,
): Promise<number> {
  const startedAt = await store.welcomeStartedAt(now);
  if (!recent) {
    return 0;
  }
  const due = welcomesFor(recent.events, recent.records, startedAt, now);
  const included = await includedOf(
    deps,
    due.map(({ memberId }) => memberId),
  );
  let sent = 0;
  for (const { memberId, event } of due) {
    if (sent >= budget) {
      break;
    }
    if (
      included.has(memberId) &&
      // eslint-disable-next-line no-await-in-loop -- one by one, up to the budget
      (await welcomeOne(deps, store, memberId, event, now))
    ) {
      sent += 1;
    }
  }
  return sent;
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

/** Only the name: a message may carry an id. */
function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Counts a day the delete failed, and tells staff from the third in a row
 * on: deleting is a promise about privacy, so it must not fail unseen. An
 * alert that was not posted is tried again the next failed day; a posted one
 * is repeated every PURGE_ALERT_REPEAT_DAYS until a day works.
 */
async function countFailedPurge(
  deps: FeedbackTickDeps,
  cache: KeyValueCache,
): Promise<void> {
  // "days:alertedOn": the failed days in a row, and the one staff were last
  // told on (0 for not yet). Outlives the next day's try. An unreadable part
  // counts as 0: code from before the second part writes "NaN" over it, and
  // no comparison with that is ever true.
  const [failed = 0, alertedOn = 0] = (
    (await cache.get(FEEDBACK_PURGE_FAILS_KEY)) ?? '0:0'
  )
    .split(':')
    .map((part) => Number(part) || 0);
  const days = failed + 1;
  const save = async (toldOn: number) =>
    cache.set(
      FEEDBACK_PURGE_FAILS_KEY,
      `${days}:${toldOn}`,
      3 * FEEDBACK_PURGE_EVERY_SEC,
    );
  await save(alertedOn);
  const due =
    alertedOn === 0
      ? days >= PURGE_ALERT_AFTER_DAYS
      : days >= alertedOn + PURGE_ALERT_REPEAT_DAYS;
  if (!due) {
    return;
  }
  const posted = await deps.alert({
    title: 'Old co-host feedback is not being deleted',
    description:
      `Feedback should be deleted 12 months after its event. That has failed ${days} days in a row. ` +
      'It tries again every day. Details are in the process log.',
  });
  if (posted === true) {
    await save(days);
  } else {
    logger.error('Old feedback alert not posted: refused');
  }
}

/**
 * Deletes old feedback, once in FEEDBACK_PURGE_EVERY_SEC. Never throws. The
 * day is taken first, so a failed delete is tried again the next day: it
 * goes by age alone, so the next one catches up. Only a delete that itself
 * failed counts as a failed day.
 */
async function purgeOnceADay(
  deps: FeedbackTickDeps,
  cache: KeyValueCache,
): Promise<void> {
  try {
    if (
      !(await cache.exclusive_set(
        FEEDBACK_PURGE_KEY,
        '1',
        FEEDBACK_PURGE_EVERY_SEC,
      ))
    ) {
      return;
    }
  } catch (error: unknown) {
    // Redis, not the delete: the next tick tries, or the next day if Redis
    // took the key but its answer was lost.
    logger.warn(`Old feedback: today's delete not started: ${nameOf(error)}`);
    return;
  }
  try {
    const gone = await deps.purge(deps.now());
    logger.info(`Old feedback deleted: ${gone} rows`);
  } catch (error: unknown) {
    logger.error(`Old feedback not deleted: ${nameOf(error)}`);
    await countFailedPurge(deps, cache).catch((failed: unknown) => {
      logger.error(`Old feedback alert not posted: ${nameOf(failed)}`);
    });
    return;
  }
  await cache.remove(FEEDBACK_PURGE_FAILS_KEY).catch((error: unknown) => {
    logger.warn(`Old feedback fail count not cleared: ${nameOf(error)}`);
  });
}

/**
 * One tick. No messages with the flag Off, or outside SEND_HOURS. A snapshot
 * that cannot be read stops new asks and welcomes only: the stored asks are
 * still told and reminded. Old feedback is deleted last, once a day, whatever the hour
 * and the flag: turning the feature off must not keep old answers.
 */
export async function runFeedbackTick(
  deps: FeedbackTickDeps,
): Promise<FeedbackTickResult> {
  const { cache, release } = await tickCache(deps.cache);
  const lease = deps.newLeaseValue?.() ?? crypto.randomUUID();
  if (
    !(await cache.exclusive_set(
      FEEDBACK_LEASE_KEY,
      lease,
      FEEDBACK_LEASE_TTL_SEC,
    ))
  ) {
    return { asked: 0, reminded: 0, welcomed: 0, skipped: true };
  }
  try {
    const now = deps.now();
    const hour = tz(dayjs(now)).hour();
    if (
      hour < SEND_HOURS.from ||
      hour >= SEND_HOURS.to ||
      !(await deps.active())
    ) {
      return { asked: 0, reminded: 0, welcomed: 0, skipped: false };
    }
    const store = await deps.store();
    let recent: Recent | undefined;
    try {
      recent = await readRecent(deps, now);
      await addAsks(deps, store, recent, now);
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
    let welcomed = 0;
    try {
      welcomed = await welcomeAll(
        deps,
        store,
        recent,
        now,
        MAX_MESSAGES_PER_TICK - asked - reminded,
      );
    } catch (error: unknown) {
      logger.warn(
        `Welcomes not sent: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    return { asked, reminded, welcomed, skipped: false };
  } finally {
    await purgeOnceADay(deps, cache);
    await release(FEEDBACK_LEASE_KEY, lease).catch((error: unknown) => {
      logger.warn(
        `Feedback lease release failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    });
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
