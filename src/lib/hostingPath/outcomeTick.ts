/**
 * Tells people what became of their own request to host: their event was
 * approved or not, their co-host request closed without an answer, or the
 * event of an open one was cancelled. Whatever a host does with a request is
 * told at once by cohostTell.ts, never here. Each outcome is taken in Postgres
 * before its message goes out, so a restart or a second process never tells
 * twice; a message that then fails is only logged, and the site shows the
 * outcome either way. It only reads Meetup.
 */
import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import { isCancelledStatus } from '../eventAudit/types.js';
import type { HostEvent } from '../hosts/hostEvents.js';
import type { PostgresCohostRepository } from '../repositories/postgresCohostRepository.js';
import type {
  DecidedEvent,
  OpenCohostRequest,
  PostgresHostOutcomeRepository,
} from '../repositories/postgresHostOutcomeRepository.js';
import {
  REQUEST_CUTOFF_MS,
  SETTLED_MS,
  inTimeToAnswer,
} from './cohostRules.js';
import type { LiveEvent } from './liveEvent.js';
import {
  CohostOutcome,
  OutcomeLinks,
  cohostOutcomeText,
  eventOutcomeText,
} from './outcomeMessages.js';
import { PathSchedule, PathTickDeps, runPathTick } from './pathTick.js';

const logger = new Logger({ name: 'outcomeTick' });

export const OUTCOME_LEASE = { key: 'host-outcome-claim', ttlSec: 5 * 60 };
/**
 * Older news is not sent: the flag was Off, the person was not included yet
 * or the bot was down. Longer than a night, when no messages go out.
 */
export const OUTCOME_NEWS_MS = 2 * 24 * 60 * 60 * 1000;
export const MAX_OUTCOMES_PER_TICK = 20;
/** Fresh reads of one event from Meetup. */
export const MAX_READS_PER_TICK = 10;
/** A read that takes longer fails: one hung answer must not stop the tick. */
const READ_MS = 20 * 1000;

export const OUTCOME_SCHEDULE: PathSchedule = {
  name: 'Host outcome',
  everyMs: 10 * 60 * 1000,
  // index.ts keeps it to the log: this feature posts in no channel.
  failing: {
    title: 'People are not hearing what became of their requests to host',
    description: 'The site still shows it.',
  },
};

export interface OutcomeTickDeps extends PathTickDeps {
  outcomes: () => Promise<
    Pick<
      PostgresHostOutcomeRepository,
      | 'startedAt'
      | 'decided'
      | 'claimEvent'
      | 'open'
      | 'markSeen'
      | 'claimCohost'
    >
  >;
  cohosts: () => Promise<{
    closeUnanswered: (
      ...args: Parameters<PostgresCohostRepository['closeUnanswered']>
    ) => Promise<{ version: number } | undefined>;
  }>;
  /** The group's upcoming events; rejects when they cannot be read. */
  upcoming: () => Promise<HostEvent[]>;
  /** One event, read fresh; undefined when Meetup has none. Rejects when it cannot tell. */
  read: (eventId: string) => Promise<LiveEvent | undefined>;
  /** undefined when their Meetup has no linked Discord. */
  discordIdFor: (memberId: string) => Promise<string | undefined>;
  /** Whether the flag includes them now, as a leader too. */
  included: (memberId: string, discordId: string) => Promise<boolean>;
  /** Rejects when either cannot be read; never "no" instead. */
  standing: (
    memberId: string,
    discordId: string,
  ) => Promise<{ banned: boolean; suspended: boolean }>;
  send: (discordId: string, text: string) => Promise<unknown>;
  links: OutcomeLinks;
  /**
   * The request whose event was read last, kept from one tick to the next:
   * the reads go on after it, so requests with nothing to tell hold back no
   * other. Ids only grow; '0' starts at the oldest.
   */
  lastRead: { requestId: string };
  /** Tests only. */
  readMs?: number;
}

/** Whom to write to, and whether the words may ask them to try again. */
interface Reader {
  discordId: string;
  mayInvite: boolean;
}

/**
 * undefined: they get nothing, and nothing is taken. No linked Discord, not
 * in the flag, or banned: the host site is closed to them.
 */
async function readerOf(
  deps: OutcomeTickDeps,
  memberId: string,
  askedWith: string | null = null,
): Promise<Reader | undefined> {
  const discordId =
    (await deps.discordIdFor(memberId)) ?? askedWith ?? undefined;
  if (discordId === undefined || !(await deps.included(memberId, discordId))) {
    return undefined;
  }
  const { banned, suspended } = await deps.standing(memberId, discordId);
  return banned ? undefined : { discordId, mayInvite: !suspended };
}

/**
 * A request that may have news, by what is known without a fresh read of its
 * event: nobody answered it in time, it was closed already, or its event is
 * not coming up any more though it was a short while ago. An open one that
 * changed minutes ago waits: its event may have been recreated, or the list
 * be behind.
 */
function mayHaveNews(
  request: OpenCohostRequest,
  listed: HostEvent | undefined,
  startedAt: Date,
  now: Date,
): boolean {
  const { status } = request;
  if (
    status !== 'lapsed' &&
    now.getTime() - request.updatedAt.getTime() < SETTLED_MS
  ) {
    return false;
  }
  if (listed !== undefined) {
    return (
      (status === 'lapsed' ||
        (status === 'pending' && !inTimeToAnswer(listed, now))) &&
      !listed.hosts.some((host) => host.id === request.meetupMemberId)
    );
  }
  const { seen, createdAt } = request;
  if (seen !== null && seen.startsAt <= now) {
    return false;
  }
  // It was coming up when they asked. Only since this began: an older one
  // may have been cancelled at any time before.
  const last = Math.max(
    seen?.at.getTime() ?? 0,
    createdAt >= startedAt ? createdAt.getTime() : 0,
  );
  return last > now.getTime() - OUTCOME_NEWS_MS;
}

/**
 * What became of it, by its event as Meetup has it right now; undefined:
 * nothing to tell. While the group's list still has the event it is not
 * called cancelled: one of the two is wrong, and the list is soon read again.
 */
function outcomeOf(
  request: OpenCohostRequest,
  event: LiveEvent | undefined,
  isListed: boolean,
  startedAt: Date,
  now: Date,
): CohostOutcome | undefined {
  const cancelled = isListed ? undefined : 'cancelled';
  if (event === undefined) {
    return cancelled;
  }
  const start = new Date(event.dateTime).getTime();
  if (start <= now.getTime()) {
    return undefined;
  }
  if (isCancelledStatus(event.status)) {
    return cancelled;
  }
  const closed = start - REQUEST_CUTOFF_MS;
  return (request.status === 'lapsed' ||
    (request.status === 'pending' && closed < now.getTime())) &&
    event.status === 'ACTIVE' &&
    closed >= startedAt.getTime() &&
    // Already a host on Meetup: they need no answer.
    !event.hostIds.includes(request.meetupMemberId)
    ? 'lapsed'
    : undefined;
}

/** One tick; resolves to the messages it sent or tried to. */
export async function runOutcomeTick(deps: OutcomeTickDeps): Promise<number> {
  // Before the hours and the flag: the first call notes when this began, and
  // nothing that ended earlier is ever told.
  const outcomes = await deps.outcomes();
  const inTime = <T>(read: () => Promise<T>) =>
    withDeadline(deps.readMs ?? READ_MS, read);

  const sent = await runPathTick(deps, OUTCOME_LEASE, async (now) => {
    let messages = 0;
    let stopped = false;
    /**
     * One message: taken, then sent. `prepare` resolves to how, or undefined
     * for nothing to tell. One that fails holds back no other.
     */
    const tellOne = async (
      prepare: () => Promise<
        { to: string; text: string; claim: () => Promise<boolean> } | undefined
      >,
    ) => {
      try {
        const news = await prepare();
        if (news === undefined) {
          return;
        }
        // Asked again before each one: switched Off, a run stops here.
        if (!(await deps.active())) {
          stopped = true;
          return;
        }
        if (await news.claim()) {
          messages += 1;
          await deps.send(news.to, news.text);
        }
      } catch (error: unknown) {
        // Only the name: a message may carry an id.
        logger.warn(
          `Host outcome not sent: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    };
    const full = () => stopped || messages >= MAX_OUTCOMES_PER_TICK;

    const tellEvents = async (requests: DecidedEvent[]) => {
      for (const request of requests) {
        if (full()) {
          return;
        }
        // eslint-disable-next-line no-await-in-loop -- one by one
        await tellOne(async () => {
          const { id, outcome, discordUserId, decidedBy } = request;
          const to = await readerOf(
            deps,
            request.meetupMemberId,
            discordUserId,
          );
          // A leader who decided their own request knows already.
          if (
            to === undefined ||
            [to.discordId, discordUserId].includes(decidedBy)
          ) {
            return undefined;
          }
          return {
            to: to.discordId,
            text: eventOutcomeText(outcome, request, to.mayInvite, deps.links),
            claim: () => outcomes.claimEvent(id, outcome, now),
          };
        });
      }
    };

    const since = new Date(now.getTime() - OUTCOME_NEWS_MS);
    const decided = await outcomes.decided(since);
    // A "no" needs nothing from Meetup, so it goes out even while that is down.
    await tellEvents(decided.filter((r) => r.outcome === 'denied'));
    const published = decided.filter((r) => r.outcome === 'published');
    const open = await outcomes.open(since);
    if (full() || published.length + open.length === 0) {
      return messages;
    }

    const upcoming = new Map(
      (await inTime(deps.upcoming)).map((event) => [event.id, event]),
    );
    await outcomes.markSeen(
      open.flatMap(({ id, eventId }) => {
        const event = upcoming.get(eventId);
        const startsAt = new Date(event?.dateTime ?? NaN);
        return event === undefined || Number.isNaN(startsAt.getTime())
          ? []
          : [{ requestId: id, title: event.title, startsAt }];
      }),
      now,
    );
    // Only while Meetup lists it: one cancelled overnight is not good news.
    await tellEvents(
      published.filter((r) => upcoming.has(r.meetupEventId ?? '')),
    );

    const startedAt = await outcomes.startedAt();
    const cohosts = await deps.cohosts();
    // One read of an event is for all its requests.
    const reads = new Map<string, Promise<LiveEvent | undefined>>();
    const readOnce = (request: OpenCohostRequest) => {
      const { id, eventId } = request;
      const read = reads.get(eventId) ?? inTime(() => deps.read(eventId));
      if (!reads.has(eventId)) {
        reads.set(eventId, read);
        deps.lastRead.requestId = id;
      }
      return read;
    };
    const last = BigInt(deps.lastRead.requestId);
    const isNext = (request: OpenCohostRequest) => BigInt(request.id) > last;
    for (const request of [
      ...open.filter(isNext),
      ...open.filter((r) => !isNext(r)),
    ]) {
      if (full()) {
        break;
      }
      const { id, eventId, version, status } = request;
      const listed = upcoming.get(eventId);
      if (
        (reads.has(eventId) || reads.size < MAX_READS_PER_TICK) &&
        mayHaveNews(request, listed, startedAt, now)
      ) {
        // eslint-disable-next-line no-await-in-loop -- one by one
        await tellOne(async () => {
          const to = await readerOf(deps, request.meetupMemberId);
          if (to === undefined) {
            return undefined;
          }
          const event = await readOnce(request);
          const outcome = outcomeOf(
            request,
            event,
            listed !== undefined,
            startedAt,
            now,
          );
          if (outcome === undefined) {
            return undefined;
          }
          const title = event?.title || listed?.title || request.seen?.title;
          return {
            to: to.discordId,
            text: cohostOutcomeText(
              outcome,
              id,
              title,
              to.mayInvite,
              deps.links,
            ),
            // One that waits is closed for good first, so it cannot open
            // again after they read that it closed. If this process stops in
            // between, a later check finds it closed and tells them.
            claim: async () => {
              const closed =
                status === 'pending'
                  ? await cohosts.closeUnanswered(id, version)
                  : request;
              return (
                closed !== undefined &&
                outcomes.claimCohost(id, closed.version, outcome, now)
              );
            },
          };
        });
      }
    }
    return messages;
  });
  return sent ?? 0;
}
