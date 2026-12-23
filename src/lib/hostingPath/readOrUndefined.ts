import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';

const logger = new Logger({ name: 'hostDashboard' });

/** The longest a page waits for one of these reads, or a save. */
export const READ_DEADLINE_MS = 2_000;

/** fn's answer, or undefined (and a log line) when it fails or takes too long. */
export async function readOrUndefined<T>(
  what: string,
  fn: () => Promise<T>,
  deadlineMs: number = READ_DEADLINE_MS,
): Promise<T | undefined> {
  try {
    return await withDeadline(deadlineMs, fn);
  } catch (error: unknown) {
    logger.warn(
      `Hosting path ${what} read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}
