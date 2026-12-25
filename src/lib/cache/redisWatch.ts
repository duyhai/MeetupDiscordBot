/**
 * Tells the staff when Redis stops answering. The real client then waits
 * instead of failing, so a job that needs Redis stands still without an
 * error. This only reads, and keeps what it knows in memory: it needs no
 * Redis to say that Redis is gone.
 */
import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { timedCacheFactory } from '../../web/timedCache.js';
import { LogEntry, logAlert } from '../helpers/discordLogger.js';
import type { KeyValueCache } from './base.js';

const logger = new Logger({ name: 'redisWatch' });

export const REDIS_WATCH_MS = 5 * 60 * 1000;
/** The scheduler ticks wait as long for one answer. */
export const REDIS_WATCH_WAIT_MS = 30 * 1000;
/** Failed checks in a row before the staff hear about it. */
export const REDIS_WATCH_FAILURES = 3;
/** Never written: only whether Redis answers matters. */
export const REDIS_WATCH_KEY = 'redis-watch';

export const REDIS_DOWN: LogEntry = {
  title: 'Redis is not answering',
  description:
    'These jobs stand still until it does: event change alerts, the daily identity digest ' +
    'with its ban check, the group snapshot and the Wrapped refresh. ' +
    'They normally go on by themselves once Redis is back. Details are in the process log.',
};
export const REDIS_BACK: LogEntry = { title: 'Redis is answering again' };

export interface RedisWatchOptions {
  env?: Record<string, string | undefined>;
  setIntervalFn?: typeof setInterval;
  log?: Pick<Logger<unknown>, 'warn'>;
}

/**
 * Checks now and every REDIS_WATCH_MS. One alert after REDIS_WATCH_FAILURES
 * failed checks in a row, one line when Redis answers again, nothing in
 * between. Without REDISCLOUD_URL the cache is in memory, so it never
 * starts. Never throws, and nothing waits for it.
 */
export function startRedisWatch(
  client: Client,
  getCache: () => Promise<KeyValueCache>,
  options: RedisWatchOptions = {},
): void {
  const env = options.env ?? process.env;
  const log = options.log ?? logger;
  if (!env.REDISCLOUD_URL) {
    return;
  }
  const connect = timedCacheFactory(getCache, REDIS_WATCH_WAIT_MS);
  let failures = 0;
  /** What the staff were last told, once that arrived. */
  let toldDown = false;
  let telling = false;

  /**
   * One message at a time. One that did not arrive is tried again at the
   * next check; after one that did, Redis may have changed meanwhile.
   */
  const tell = async (): Promise<void> => {
    const down = toldDown ? failures > 0 : failures >= REDIS_WATCH_FAILURES;
    if (telling || down === toldDown) {
      return;
    }
    telling = true;
    const arrived = await logAlert(
      client,
      down ? REDIS_DOWN : REDIS_BACK,
    ).catch(() => false);
    telling = false;
    if (arrived) {
      toldDown = down;
      await tell();
    }
  };

  const check = async (): Promise<void> => {
    try {
      await (await connect()).get(REDIS_WATCH_KEY);
      failures = 0;
    } catch (error: unknown) {
      failures += 1;
      log.warn(
        `Redis check failed, ${failures} in a row: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    await tell();
  };
  const run = () => {
    check().catch(() => undefined);
  };
  run();
  (options.setIntervalFn ?? setInterval)(run, REDIS_WATCH_MS);
}
