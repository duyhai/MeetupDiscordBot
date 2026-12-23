import { Logger } from 'tslog';

const logger = new Logger({ name: 'feePurge' });

export const FEE_PURGE_EVERY_MS = 24 * 60 * 60 * 1000;

export interface FeePurgeOptions {
  env?: Record<string, string | undefined>;
  setIntervalFn?: typeof setInterval;
  log?: Pick<Logger<unknown>, 'warn' | 'error' | 'info'>;
  now?: () => Date;
}

/**
 * Deletes who-paid rows 90 days after their event and trail rows after a
 * year: once when the process starts and once a day after. The delete is by
 * age alone, so several processes running it, or a missed day, change
 * nothing. Without DATABASE_URL there are no rows, so it never starts.
 */
export function startFeePurge(
  fees: () => Promise<{
    purge(now: Date): Promise<{ fees: number; auditRows: number }>;
  }>,
  options: FeePurgeOptions = {},
): void {
  const env = options.env ?? process.env;
  const log = options.log ?? logger;
  if (!env.DATABASE_URL) {
    return;
  }
  const run = () => {
    fees()
      .then((store) => store.purge((options.now ?? (() => new Date()))()))
      .then((gone) => {
        if (gone.fees > 0 || gone.auditRows > 0) {
          log.info(
            `Event fee purge: ${gone.fees} fees and ${gone.auditRows} trail rows deleted`,
          );
        }
      })
      .catch((error: unknown) => {
        log.error(
          `Event fee purge failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
      });
  };
  run();
  (options.setIntervalFn ?? setInterval)(run, FEE_PURGE_EVERY_MS);
}
