/**
 * One post a day in #cohost-finder listing the events newly opened to
 * co-hosts. A shared effect: it runs only with the `hosting-path` flag and
 * its own, `cohost-daily-post`, both at Everyone. The day and its events are
 * claimed in Postgres before the post goes out, so a restart in between
 * loses that post and never sends two. A claimed day is settled once the
 * post is confirmed or leadership has been told: until then later ticks
 * alert again.
 */
import dayjs from 'dayjs';
import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { tz } from '../../util/timezone.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import type { AnnounceSchedulerOptions } from '../hosts/announceTick.js';
import { HostEvent, pacificDay } from '../hosts/hostEvents.js';
import type { PostgresCohostRepository } from '../repositories/postgresCohostRepository.js';
import { safeTitle } from './cohostMessages.js';
import {
  PathSchedule,
  PathTickDeps,
  runPathTick,
  startPathScheduler,
} from './pathTick.js';

const logger = new Logger({ name: 'dailyPost' });

const HOUR_MS = 60 * 60 * 1000;
export const DAILY_POST_LEASE_KEY = 'cohost-daily-post-claim';
export const DAILY_POST_LEASE_TTL_SEC = 5 * 60;
/** Redis unreachable for this long is a failed tick. Well under the lease's own time. */
export const LEASE_WAIT_MS = 30 * 1000;
/** How far back the first post ever looks. */
const FIRST_LOOK_MS = 24 * HOUR_MS;
/** How far back any later one looks, after days without the flag or the bot. */
const LONGEST_LOOK_MS = 72 * HOUR_MS;
/** Meetup's list may lag: an event opened this recently waits for the next post. */
const LIST_LAG_MS = 10 * 60 * 1000;
/** A post claimed this long ago is not still being sent (discord.js gives up after about a minute). */
export const ALERT_AFTER_MS = 10 * 60 * 1000;

export const POST_MAX_EVENTS = 10;
const TITLE_MAX = 100;
/** Under Discord's 2,000: titles grow when their Markdown is escaped. */
const LIST_MAX_CHARS = 1600;

export const DAILY_POST_SCHEDULE: PathSchedule = {
  name: 'Co-host daily post',
  everyMs: 10 * 60 * 1000,
  failing: {
    title: 'The daily co-host post is not going out',
    description:
      'It tries again every 10 minutes. Check that the bot can see and write in the #cohost-finder channel.',
  },
};

/**
 * A title for the public post: also no link, invite or Discord code
 * (<#...>, <t:...>) in it works. A zero-width space breaks each: before the
 * "//" of a link, after "<", and after the dot of a bare address such as
 * discord.gg/abc.
 */
const plainTitle = (title: string) =>
  safeTitle(title, TITLE_MAX).replace(
    /:(?=\/\/)|<|\.(?=[a-z][a-z0-9-]+[/:])/gi,
    '$&\u200b',
  );

/** Titles, dates and one link: never who hosts. Events in the order given. */
export function dailyPostContent(events: HostEvent[], link: string): string {
  const lines: string[] = [];
  let length = 0;
  for (const event of events.slice(0, POST_MAX_EVENTS)) {
    const day = tz(dayjs(event.dateTime)).format('ddd, MMM D');
    const line = `• **${plainTitle(event.title)}**, ${day}`;
    if (length + line.length > LIST_MAX_CHARS) {
      break;
    }
    length += line.length + 1;
    lines.push(line);
  }
  const more = events.length - lines.length;
  return [
    events.length === 1
      ? 'A new event is looking for a co-host:'
      : 'New events are looking for a co-host:',
    ...lines,
    ...(more > 0 ? [`and ${more} more`] : []),
    `See what is open and volunteer: <${link}>`,
  ].join('\n');
}

export interface DailyPostDeps extends PathTickDeps {
  store: () => Promise<
    Pick<
      PostgresCohostRepository,
      | 'lastPost'
      | 'startLooking'
      | 'openedBetween'
      | 'claimPost'
      | 'unsettledPosts'
      | 'settlePost'
    >
  >;
  /** Of these events, the ones open to co-hosts now, soonest first; rejects when it cannot tell. */
  openAmong: (eventIds: string[]) => Promise<HostEvent[]>;
  /**
   * How to post in the channel; rejects when the bot cannot. Discord drops a
   * second message with the same `nonce`: discord.js repeats a send by itself
   * after a timeout or a server error, when the first may have arrived.
   */
  channel: () => Promise<(content: string, nonce: string) => Promise<unknown>>;
  /** Resolves to true only when the alert arrived. */
  alert: (entry: LogEntry) => Promise<unknown>;
  link: string;
}

type DailyPostStore = Awaited<ReturnType<DailyPostDeps['store']>>;

/** Never rejects: at worst, leadership is asked to check a post once too often. */
async function settle(store: DailyPostStore, day: string): Promise<void> {
  await store.settlePost(day).catch((error: unknown) => {
    logger.warn(
      `Co-host daily post not settled: ${error instanceof Error ? error.name : 'Error'}`,
    );
  });
}

/** Settles the day only when the alert arrived; else a later tick alerts again. */
async function alertUnconfirmed(
  deps: DailyPostDeps,
  store: DailyPostStore,
  day: string,
): Promise<void> {
  const arrived = await deps
    .alert({
      title: `The co-host post of ${dayjs(day).format('ddd, MMM D')} may not have gone out`,
      description:
        'The bot has no confirmation of the post in #cohost-finder. Please check the channel: ' +
        'the bot does not post it again, so nothing is posted twice. ' +
        `The events are still listed at ${deps.link}`,
    })
    .catch(() => false);
  if (arrived === true) {
    await settle(store, day);
  }
}

/** One tick; resolves to how many events it posted, or tried to. */
export async function runDailyPost(deps: DailyPostDeps): Promise<number> {
  const posted = await runPathTick(
    deps,
    {
      key: DAILY_POST_LEASE_KEY,
      ttlSec: DAILY_POST_LEASE_TTL_SEC,
      waitMs: LEASE_WAIT_MS,
    },
    async (now) => {
      const store = await deps.store();
      const day = pacificDay(now);
      const back = (ms: number) => new Date(now.getTime() - ms);
      for (const late of await store.unsettledPosts(back(ALERT_AFTER_MS))) {
        // eslint-disable-next-line no-await-in-loop -- one alert at a time, oldest first
        await alertUnconfirmed(deps, store, late);
      }
      const last = await store.lastPost();
      if (last?.day === day) {
        return 0;
      }
      if (last === undefined) {
        const start = back(FIRST_LOOK_MS);
        await store.startLooking(pacificDay(start), start);
      }
      const until = back(LIST_LAG_MS);
      const after =
        last === undefined
          ? back(FIRST_LOOK_MS)
          : new Date(
              Math.max(
                last.seenUntil.getTime(),
                back(LONGEST_LOOK_MS).getTime(),
              ),
            );
      const opened = await store.openedBetween(after, until);
      const open = opened.length === 0 ? [] : await deps.openAmong(opened);
      // Before the claim: a channel the bot cannot use must not cost the day.
      const send = open.length === 0 ? undefined : await deps.channel();
      // The reads above take a while: switched Off meanwhile, it stops here.
      if (!(await deps.active())) {
        return 0;
      }
      // Also with nothing to post, so a day is looked at once.
      const claimed = await store.claimPost(
        day,
        until,
        open.map((e) => e.id),
      );
      const events = open.filter((e) => claimed.includes(e.id));
      if (send === undefined || events.length === 0) {
        return 0;
      }
      try {
        await send(dailyPostContent(events, deps.link), `cohost-${day}`);
        await settle(store, day);
      } catch (error: unknown) {
        // It may have arrived all the same, so it is not sent again.
        logger.warn(
          `Co-host daily post not sent: ${error instanceof Error ? error.name : 'Error'}`,
        );
        await alertUnconfirmed(deps, store, day);
      }
      return events.length;
    },
  );
  return posted ?? 0;
}

/**
 * Without a channel it never starts: whoever read the id has logged why,
 * once. The hourly failure alert is for a post that is known to be On: while
 * the switches were last read as Off, or never read, failures only reach the
 * log.
 */
export function startDailyPost(
  client: Client,
  channelId: string | undefined,
  makeDeps: (channelId: string) => DailyPostDeps,
  options: AnnounceSchedulerOptions = {},
): void {
  if (channelId === undefined) {
    return;
  }
  let knownOn = false;
  const tick = async () => {
    const deps = makeDeps(channelId);
    const active = async () => {
      knownOn = await deps.active();
      return knownOn;
    };
    try {
      return await runDailyPost({ ...deps, active });
    } catch (error) {
      // It may have failed before it read them; unreadable, the last answer stays.
      await active().catch(() => undefined);
      throw error;
    }
  };
  startPathScheduler(client, DAILY_POST_SCHEDULE, tick, options, () => knownOn);
}
