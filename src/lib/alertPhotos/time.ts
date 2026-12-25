import { Logger } from 'tslog';

import { PostgresFeatureFlagRepository } from '../repositories/postgresFeatureFlagRepository.js';

const logger = new Logger({ name: 'alertPhotos' });

/**
 * No decode is started with less than this left: sharp counts its own time
 * limit in whole seconds, so none can then outlast the picture's.
 */
export const PICTURE_STEP_MIN_MS = 1000;
/** The longest one decode, or the making of the finished picture, may take. */
const PICTURE_STEP_MAX_S = 2;

class PictureTimeUp extends Error {
  override name = 'PictureTimeUp';
}

/** The time one alert's pictures have. */
export interface PictureTime {
  leftMs: () => number;
  /** Throws once the time is up. */
  check: () => void;
  /** sharp's time limit for one more step; throws when there is none left. */
  stepSeconds: () => number;
}

/** One alert's pictures at a time, so memory never holds two alerts' worth. */
let last: Promise<unknown> = Promise.resolve();

/**
 * What `work` makes, or undefined when it fails or takes longer than `ms`.
 * Never throws and never takes longer, so the alert's text goes out whatever
 * happens to its picture. Work left behind stops at its next step.
 */
export async function withinPictureTime<T>(
  ms: number,
  work: (time: PictureTime) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (ms < PICTURE_STEP_MIN_MS) {
    return undefined;
  }
  const until = Date.now() + ms;
  let over = false;
  const leftMs = (): number => {
    return over ? 0 : Math.max(0, until - Date.now());
  };
  const check = (): void => {
    if (leftMs() <= 0) {
      throw new PictureTimeUp();
    }
  };
  const time: PictureTime = {
    leftMs,
    check,
    stepSeconds: () => {
      const seconds = Math.floor(leftMs() / 1000);
      if (seconds < 1) {
        throw new PictureTimeUp();
      }
      return Math.min(PICTURE_STEP_MAX_S, seconds);
    },
  };
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PictureTimeUp()), ms);
  });
  const before = last;
  const made = (async () => {
    await before;
    check();
    return work(time);
  })();
  const outcome = Promise.race([made, timeUp]);
  // A picture that hangs holds up the next one only until its time is up.
  last = outcome.catch(() => undefined);
  try {
    return await outcome;
  } catch (error: unknown) {
    logger.warn(
      `An alert goes out without its picture: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  } finally {
    over = true;
    clearTimeout(timer);
  }
}

/** `read`, or undefined (and a log line without its content) when it fails. */
export async function orNothing<T>(
  what: string,
  read: () => Promise<T | undefined>,
): Promise<{ value?: T; failed: boolean }> {
  try {
    return { value: await read(), failed: false };
  } catch (error: unknown) {
    logger.warn(
      `Alert pictures: ${what} failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { failed: true };
  }
}

/**
 * The stored `alert-photos` flag: any stage but Off is fully on. No database
 * configured means Off.
 */
export async function alertPhotosEnabled(): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    return false;
  }
  const flags = await PostgresFeatureFlagRepository.instance();
  return (await flags.get('alert-photos')).stage !== 'off';
}
