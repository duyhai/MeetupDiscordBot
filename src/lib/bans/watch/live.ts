import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { BanWatchEntry } from '../types.js';
import {
  BanHit,
  banWatchEnabled,
  productionBanAlertDeps,
  reportBanHits,
} from './alert.js';
import { BanSubject, buildBanAlertIndex, matchSubject } from './match.js';

const logger = new Logger({ name: 'banWatchLive' });

/** The longest a verify, link or join waits on the check before going on. */
export const BAN_LIVE_CEILING_MS = 2000;
/** How long one process reuses the flag state and the ban list. */
export const BAN_LIVE_CACHE_MS = 60_000;

export type BanLiveSource = 'verify' | 'link' | 'server-join';

export interface BanLiveDeps {
  enabled: () => Promise<boolean>;
  watchList: () => Promise<BanWatchEntry[]>;
  report: (hits: readonly BanHit[]) => Promise<unknown>;
  /** This Discord account is not in the server any more (see markLeft). */
  leftServer: (discordId: string) => Promise<void>;
  /**
   * Shared by every check that uses these deps. After a check runs out of
   * time before it has the flag and the list, checks are skipped until
   * `until` (epoch ms), so a hung read holds up one caller, not each one.
   */
  breaker?: { until: number };
}

/**
 * Someone left the server, was kicked or was banned there: should they come
 * back, the ban watch alerts again, also on the same day. Never throws and
 * logs no id; with the flag Off it stops at the flag.
 */
export async function noteServerLeave(
  deps: Pick<BanLiveDeps, 'enabled' | 'leftServer'>,
  discordId: string,
): Promise<void> {
  try {
    if (await deps.enabled()) {
      await deps.leftServer(discordId);
    }
  } catch (error: unknown) {
    logger.warn(
      `Ban watch: noting who left the server failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
}

/** Who is checked. By id only: a name alone never alerts. */
export type BanLiveSubject = Pick<BanSubject, 'meetupId' | 'discordId'>;

async function check(
  deps: BanLiveDeps,
  source: BanLiveSource,
  subject: BanLiveSubject,
  progress: { read: boolean },
): Promise<'done'> {
  if (!(await deps.enabled())) {
    progress.read = true;
    return 'done';
  }
  const list = await deps.watchList();
  progress.read = true;
  if (list.length === 0) {
    return 'done';
  }
  if (source === 'server-join' && subject.discordId !== undefined) {
    // Just added, so they were not in the server: an alert from before is
    // about an earlier stay, whether or not anyone saw them leave.
    await noteServerLeave(deps, subject.discordId);
  }
  const ids: BanLiveSubject = {};
  if (subject.meetupId !== undefined) ids.meetupId = subject.meetupId;
  if (subject.discordId !== undefined) ids.discordId = subject.discordId;
  const matches = matchSubject(buildBanAlertIndex(list), ids);
  if (matches.length === 0) {
    return 'done';
  }
  await deps.report(matches.map((match) => ({ source, match, subject: ids })));
  return 'done';
}

/**
 * Compares someone verifying, linking an account or joining the server
 * through the site against the ban list, and alerts leadership on a match.
 * It only reports: it never throws and never changes what its caller does
 * next. Waits at most BAN_LIVE_CEILING_MS; a post still under way then is
 * left to finish on its own. When the flag or the list could not be read in
 * that time, the checks of the next BAN_LIVE_CACHE_MS return at once. With
 * the flag Off it stops at the flag: no ban is read and nothing is posted.
 */
export async function checkBanLive(
  deps: BanLiveDeps,
  source: BanLiveSource,
  subject: BanLiveSubject,
): Promise<void> {
  if (deps.breaker !== undefined && Date.now() < deps.breaker.until) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    // Subscribed by the race, so a check that fails after the ceiling is
    // still handled (never an unhandled rejection).
    const progress = { read: false };
    const run = check(deps, source, subject, progress);
    const ceiling = new Promise<'ceiling'>((resolve) => {
      timer = setTimeout(() => resolve('ceiling'), BAN_LIVE_CEILING_MS);
      timer.unref();
    });
    if ((await Promise.race([run, ceiling])) === 'ceiling') {
      run.catch(() => undefined);
      if (!progress.read && deps.breaker !== undefined) {
        deps.breaker.until = Date.now() + BAN_LIVE_CACHE_MS;
      }
      logger.warn(
        `Ban watch: the ${source} check stopped at its ceiling` +
          (progress.read ? '' : '; checks are skipped for a minute'),
      );
    }
  } catch (error: unknown) {
    logger.warn(
      `Ban watch: the ${source} check failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `read`, remembered for `ms`: callers inside the window share one answer
 * (and one in-flight read). A failed read is not remembered.
 */
export function rememberFor<T>(
  ms: number,
  read: () => Promise<T>,
  now: () => number = Date.now,
): () => Promise<T> {
  let held: { at: number; value: Promise<T> } | undefined;
  return () => {
    const at = now();
    if (held !== undefined && at - held.at < ms) {
      return held.value;
    }
    const value = read();
    const mine = { at, value };
    held = mine;
    value.catch(() => {
      if (held === mine) {
        held = undefined;
      }
    });
    return value;
  };
}

const cachedEnabled = rememberFor(BAN_LIVE_CACHE_MS, banWatchEnabled);
const cachedWatchList = rememberFor(BAN_LIVE_CACHE_MS, async () =>
  (await PostgresBanRepository.instance()).watchList(),
);

const breaker = { until: 0 };

/**
 * Production wiring. The flag state and the ban list are each read at most
 * once a minute per process, so with the flag Off a verify, link or join
 * costs one small flag read a minute at most, and nothing else. One breaker
 * for the process: a database that does not answer costs one caller the
 * ceiling, then nobody for a minute.
 */
export function productionBanLiveDeps(client: Client): BanLiveDeps {
  return {
    enabled: cachedEnabled,
    watchList: cachedWatchList,
    report: (hits) => reportBanHits(productionBanAlertDeps(client), hits),
    leftServer: async (discordId) =>
      (await PostgresBanRepository.instance()).markLeft('server', [discordId]),
    breaker,
  };
}
