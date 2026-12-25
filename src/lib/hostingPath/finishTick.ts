/**
 * Finishes co-host requests that still need a hand, once Meetup lists the
 * volunteer: someone added them there after the site's own try went wrong.
 * It only reads Meetup and never changes anything there. The request is
 * finished in Postgres before anyone is told, so a restart or a second
 * process never tells twice; a message that then fails is only logged.
 */
import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import type { HostEvent } from '../hosts/hostEvents.js';
import type {
  CohostRequest,
  PostgresCohostRepository,
} from '../repositories/postgresCohostRepository.js';
import { CheckListedDeps, STUCK_CLAIM_MS, rightAsItIs } from './changeHosts.js';
import { PathSchedule, PathTickDeps, runPathTick } from './pathTick.js';

const logger = new Logger({ name: 'finishTick' });

export const FINISH_LEASE = {
  key: 'cohost-finish-claim',
  ttlSec: 5 * 60,
  waitMs: 30 * 1000,
};
/** Each one is a read from Meetup; the newest requests come first. */
export const MAX_CHECKS_PER_TICK = 10;
/** A read that takes longer fails: one hung answer must not stop the tick. */
const READ_MS = 20 * 1000;

export const FINISH_SCHEDULE: PathSchedule = {
  name: 'Co-host finish',
  everyMs: 10 * 60 * 1000,
  failing: {
    title: 'Co-host requests are not finishing',
    description:
      'Co-host requests that need a hand are not finishing by themselves. A host can still finish them on the request page.',
  },
};

export interface FinishTickDeps
  extends PathTickDeps, Omit<CheckListedDeps, 'store'> {
  store: () => Promise<
    CheckListedDeps['store'] &
      Pick<PostgresCohostRepository, 'unfinished' | 'acceptListed'>
  >;
  /** The group's upcoming events; rejects when they cannot be read. */
  upcoming: () => Promise<HostEvent[]>;
  /** Tells the volunteer and the event's hosts; never throws or waits. */
  announce: (request: CohostRequest, event: HostEvent) => void;
  /** Tests only. */
  readMs?: number;
}

/** One tick; resolves to how many requests it finished. */
export async function runFinishTick(deps: FinishTickDeps): Promise<number> {
  const inTime = <T>(read: () => Promise<T>) =>
    withDeadline(deps.readMs ?? READ_MS, read);
  const finished = await runPathTick(deps, FINISH_LEASE, async (now) => {
    const store = await deps.store();
    const stuckBefore = new Date(now.getTime() - STUCK_CLAIM_MS);
    const waiting = await store.unfinished(stuckBefore);
    if (waiting.length === 0) {
      return 0;
    }
    // At most 5 minutes old, and already read for the pages: it says which
    // requests are worth a fresh read of their event.
    const upcoming = await inTime(deps.upcoming);
    const listed = waiting.flatMap((request) => {
      const event = upcoming.find((e) => e.id === request.eventId);
      return event?.counted === true &&
        new Date(event.dateTime).getTime() > now.getTime() &&
        event.hosts.some((host) => host.id === request.meetupMemberId)
        ? [{ request, event }]
        : [];
    });
    let count = 0;
    for (const { request, event } of listed.slice(0, MAX_CHECKS_PER_TICK)) {
      try {
        // Asked again before each one: switched Off, a run stops here.
        // eslint-disable-next-line no-await-in-loop -- one by one
        if (!(await deps.active())) {
          break;
        }
        if (
          // eslint-disable-next-line no-await-in-loop
          (await inTime(() => rightAsItIs({ ...deps, store }, request))) &&
          // eslint-disable-next-line no-await-in-loop
          (await store.acceptListed(request.id, request.version, stuckBefore))
        ) {
          count += 1;
          deps.announce(request, event);
        }
      } catch (error: unknown) {
        logger.warn(
          `Co-host request not checked: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }
    return count;
  });
  return finished ?? 0;
}
