import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import {
  PostgresFeatureFlagRepository,
  StoredFlag,
} from '../repositories/postgresFeatureFlagRepository.js';
import { FeatureKey, isBuilt, isInAudience } from './flags.js';

const logger = new Logger({ name: 'features' });

/** How long a flag is kept: the longest another process takes to see a change. */
export const FLAG_TTL_MS = 30_000;
/** The longest a page waits for the answer; past it, the feature is hidden. */
export const FLAG_DEADLINE_MS = 1_000;

export interface FeatureService {
  /**
   * Whether this person sees the feature. Never rejects: a failed or slow
   * read is false. It hides or shows; it never replaces a permission check.
   */
  enabled(
    key: FeatureKey,
    who: { meetupMemberId: string; leadership: boolean },
  ): Promise<boolean>;
  /** Drops the kept flags, so a change applies here at once. */
  forget(): void;
}

export interface DecidingFeatureService extends FeatureService {
  /**
   * The same answer as `enabled`, but REJECTS when the flag cannot be read
   * in time. For the few callers that must tell "no" from "cannot tell":
   * one that ends a session on "no" must not end it on an outage.
   */
  decide(
    key: FeatureKey,
    who: { meetupMemberId: string; leadership: boolean },
  ): Promise<boolean>;
}

export function featureService(
  store: () => Promise<Pick<PostgresFeatureFlagRepository, 'get' | 'isTester'>>,
  options: { now?: () => number; ttlMs?: number; deadlineMs?: number } = {},
): DecidingFeatureService {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? FLAG_TTL_MS;
  const deadlineMs = options.deadlineMs ?? FLAG_DEADLINE_MS;
  // The reads themselves, so requests during a slow one share it.
  const kept = new Map<
    FeatureKey,
    { until: number; flag: Promise<StoredFlag> }
  >();

  function flagOf(key: FeatureKey): Promise<StoredFlag> {
    const found = kept.get(key);
    if (found && now() < found.until) {
      return found.flag;
    }
    const entry = {
      until: now() + ttlMs,
      flag: store().then((s) => s.get(key)),
    };
    kept.set(key, entry);
    // A failure is not kept: the next request reads again.
    entry.flag.catch(() => {
      if (kept.get(key) === entry) {
        kept.delete(key);
      }
    });
    return entry.flag;
  }

  const decide: DecidingFeatureService['decide'] = (key, who) => {
    // Not built: nobody, at any stored stage, and the store is not asked
    // (the testers list below must not let anyone in either). An answer,
    // not an outage: it holds whether or not the flag can be read.
    if (!isBuilt(key)) {
      return Promise.resolve(false);
    }
    return withDeadline(deadlineMs, async () => {
      const flag = await flagOf(key);
      if (isInAudience(key, flag, { ...who, betaTester: false })) {
        return true;
      }
      // The list is asked only when it decides, so someone already in
      // does not lose the feature when that read fails.
      return (
        !who.leadership &&
        (flag.stage === 'beta' || flag.stage === 'percent') &&
        (await (await store()).isTester(who.meetupMemberId))
      );
    });
  };

  return {
    decide,
    async enabled(key, who) {
      try {
        return await decide(key, who);
      } catch (error: unknown) {
        logger.warn(
          `Feature ${key} hidden, its flag could not be read: ${error instanceof Error ? error.name : 'Error'}`,
        );
        return false;
      }
    },
    forget() {
      kept.clear();
    },
  };
}

const production = featureService(() =>
  PostgresFeatureFlagRepository.instance(),
);

/** The one service both sites share, so forget() reaches every reader in the process. */
export function productionFeatures(): DecidingFeatureService {
  return production;
}
