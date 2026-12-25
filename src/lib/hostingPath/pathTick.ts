/**
 * What the hosting path's ticks have in common: a Redis lease so one process
 * runs a tick at a time, the hours messages may go out, and the scheduler.
 * The feedback tick came first and still has its own copy of these.
 */
import dayjs from 'dayjs';
import { Client } from 'discord.js';
import crypto from 'node:crypto';
import { Logger } from 'tslog';

import { tz } from '../../util/timezone.js';
import { KeyValueCache } from '../cache/base.js';
import { logAlert } from '../helpers/discordLogger.js';
import type { AnnounceSchedulerOptions } from '../hosts/announceTick.js';
import { SEND_HOURS } from './feedbackTick.js';
import { tickCache } from './tickCache.js';

const logger = new Logger({ name: 'pathTick' });

export interface PathTickDeps {
  now: () => Date;
  cache: () => Promise<KeyValueCache>;
  /** Whether the flag lets this tick run at all; false when it cannot be read. */
  active: () => Promise<boolean>;
}

export interface PathLease {
  key: string;
  ttlSec: number;
  /** How long one answer from Redis may take (tickCache); tests use a short one. */
  waitMs?: number;
  /** For news that is only useful now, whatever the hour: SEND_HOURS is not asked. */
  anyHour?: boolean;
}

/**
 * Runs `work` under the lease, inside SEND_HOURS (but for `anyHour`), with the
 * flag on.
 * undefined when any of those says no; rejects when Redis does not answer in
 * time. Every claim is in Postgres, so a lease that runs out early never
 * sends anything twice.
 */
export async function runPathTick<T>(
  deps: PathTickDeps,
  lease: PathLease,
  work: (now: Date) => Promise<T>,
): Promise<T | undefined> {
  const { cache, release } = await tickCache(deps.cache, lease.waitMs);
  const mine = crypto.randomUUID();
  if (!(await cache.exclusive_set(lease.key, mine, lease.ttlSec))) {
    return undefined;
  }
  try {
    const now = deps.now();
    const hour = tz(dayjs(now)).hour();
    if (
      (!lease.anyHour && (hour < SEND_HOURS.from || hour >= SEND_HOURS.to)) ||
      !(await deps.active())
    ) {
      return undefined;
    }
    return await work(now);
  } finally {
    await release(lease.key, mine).catch((error: unknown) => {
      logger.warn(
        `Lease ${lease.key} not released: ${error instanceof Error ? error.name : 'Error'}`,
      );
    });
  }
}

export interface PathSchedule {
  /** For the log. */
  name: string;
  everyMs: number;
  /** Alerted in Discord after each hour of failures in a row; each failure, for one that runs less often. */
  failing: { title: string; description: string };
}

/**
 * Ticks once now and every `everyMs`. A tick still running when the next one
 * fires is skipped. Without DATABASE_URL it never starts. While `mayAlert`
 * says no, failures only reach the log.
 */
export function startPathScheduler(
  client: Client,
  schedule: PathSchedule,
  runTick: () => Promise<unknown>,
  options: AnnounceSchedulerOptions = {},
  mayAlert: () => boolean = () => true,
): void {
  const env = options.env ?? process.env;
  const log = options.log ?? logger;
  if (!env.DATABASE_URL) {
    log.warn(`${schedule.name} scheduler disabled: DATABASE_URL is not set`);
    return;
  }
  let running = false;
  let failures = 0;
  // At least 1: a tick less often than hourly alerts on every failure.
  const perHour = Math.max(1, Math.round((60 * 60 * 1000) / schedule.everyMs));
  const tick = () => {
    if (running) {
      return;
    }
    running = true;
    // Called inside the promise: if it throws, this tick fails like any
    // other and the schedulers started after this one still start.
    new Promise<unknown>((resolve) => {
      resolve(runTick());
    })
      .then(() => {
        failures = 0;
      })
      .catch((error: unknown) => {
        failures += 1;
        log.error(
          `${schedule.name} tick failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        if (failures % perHour === 0 && mayAlert()) {
          logAlert(client, {
            title: schedule.failing.title,
            description: `${schedule.failing.description} It has failed ${failures} times in a row. Details are in the process log.`,
          }).catch(() => undefined);
        }
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  (options.setIntervalFn ?? setInterval)(tick, schedule.everyMs);
}
