import { withDeadline } from './deadline.js';

/**
 * Runs one piece of work at a time in this process, in the order asked.
 * One that has waited `maxWaitMs` for its turn fails (WorkspaceDeadlineError)
 * and is never started; the ones behind it still wait for the work under way.
 */
export class OneAtATime {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly maxWaitMs: number) {}

  run<T>(work: () => Promise<T>): Promise<T> {
    const before = this.last;
    const mine = withDeadline(this.maxWaitMs, () => before).then(work);
    this.last = Promise.allSettled([before, mine]);
    return mine;
  }
}
