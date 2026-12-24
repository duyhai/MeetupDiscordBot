/**
 * The new members list: who the daily check saw in the Meetup group for the
 * first time, kept 30 days for the Leadership Team's New members page. It
 * only remembers and counts. Nothing here acts on anyone.
 *
 * Two steps of the daily run, each with its own deadline and catch:
 * - recordNewMembersSafely, inside the Meetup sweep, once it has the whole
 *   roster and before it stores any baseline. A baseline is what makes
 *   someone "seen", so a run that dies later has already kept them.
 * - finishNewMembersSafely, after the sweep: deletes old rows and posts the
 *   day's one line.
 * A day with no roster records no run, and the page says so.
 */
import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { PUBLIC_APP_ORIGIN } from '../../../constants.js';
import { withDeadline } from '../../../util/deadline.js';
import { ApplicationIdentityRepository } from '../../../util/identityRepository.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { LogEntry, logAlert } from '../../helpers/discordLogger.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../reports/dashboardPaths.js';
import {
  NewMember,
  PostgresNewMemberRepository,
} from '../../repositories/postgresNewMemberRepository.js';
import { banWatchEnabled } from './alert.js';

const logger = new Logger({ name: 'newMembers' });

/** How long someone stays on the list, in days. */
export const NEW_MEMBER_DAYS = 30;
/** More first sightings than this in one run is a backfill: none are kept. */
export const NEW_MEMBER_RUN_MAX = 200;
/** The longest each step may hold up the daily run. */
export const NEW_MEMBER_STEP_MS = 10_000;

export const NEW_MEMBERS_URL = `${PUBLIC_APP_ORIGIN}${dashboardPath(DASHBOARD_PATHS.newMembers)}`;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 'YYYY-MM-DD' in UTC, `back` days before `at`. The daily run is at 18:00 UTC: the same day in California. */
export function utcDay(at: Date, back = 0): string {
  return new Date(at.getTime() - back * DAY_MS).toISOString().slice(0, 10);
}

export interface NewMembersDeps {
  /** Whether the stored ban-watch stage is anything but Off. */
  enabled: () => Promise<boolean>;
  /** Which of these Meetup ids the bot had seen before today's run. */
  seenBefore: (memberIds: readonly string[]) => Promise<ReadonlySet<string>>;
  store: () => Promise<
    Pick<
      PostgresNewMemberRepository,
      'recordRun' | 'purgeBefore' | 'claimPost' | 'releasePost'
    >
  >;
  /** Whether the post landed. */
  post: (entry: LogEntry) => Promise<boolean>;
  now: () => Date;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/** `step` under NEW_MEMBER_STEP_MS, told to stop when that is up; never rejects. */
async function safely(
  what: string,
  step: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const cancel = new AbortController();
  try {
    await withDeadline(NEW_MEMBER_STEP_MS, () => step(cancel.signal));
  } catch (error: unknown) {
    logger.warn(`New members: ${what} failed: ${errorName(error)}`);
  } finally {
    cancel.abort();
  }
}

/**
 * Keeps who on this roster the bot never saw before. An empty roster is a
 * read that went wrong, not a group with nobody in it: no run is recorded.
 */
export function recordNewMembersSafely(
  deps: NewMembersDeps,
  roster: readonly MeetupGroupMember[],
): Promise<void> {
  return safely('keeping the list', async (signal) => {
    if (!(await deps.enabled())) {
      return;
    }
    if (roster.length === 0) {
      logger.warn('New members: the roster was empty; nothing recorded');
      return;
    }
    const people = new Map<string, NewMember>(
      roster.map((member) => {
        const memberId = String(member.id).trim();
        return [memberId, { memberId, name: member.name ?? '' }];
      }),
    );
    const seen = await deps.seenBefore([...people.keys()]);
    const fresh = [...people.values()].filter((p) => !seen.has(p.memberId));
    const store = await deps.store();
    // Past the deadline the sweep has moved on: leave the day unrecorded.
    if (signal.aborted) {
      return;
    }
    const { stored, skipped } = await store.recordRun(
      utcDay(deps.now()),
      fresh,
      NEW_MEMBER_RUN_MAX,
    );
    logger.info(
      skipped > 0
        ? `New members: ${skipped} at once is over ${NEW_MEMBER_RUN_MAX}; none kept`
        : `New members: ${stored} kept`,
    );
  });
}

/** The day's one channel post: how many, and where to look. Nobody's name or id. */
export function newMembersEntry(count: number): LogEntry {
  return {
    title: 'New Meetup members today',
    description:
      `${count} new ${count === 1 ? 'member' : 'members'}. ` +
      `Compare with the ban list: ${NEW_MEMBERS_URL}`,
  };
}

/** Deletes rows older than NEW_MEMBER_DAYS, then posts today's count, once. */
export function finishNewMembersSafely(deps: NewMembersDeps): Promise<void> {
  return safely('the clean-up and post', async (signal) => {
    if (!(await deps.enabled())) {
      return;
    }
    const store = await deps.store();
    const now = deps.now();
    try {
      await store.purgeBefore(utcDay(now, NEW_MEMBER_DAYS));
    } catch (error: unknown) {
      // Tomorrow's run deletes them; the page never shows them.
      logger.warn(`New members: the clean-up failed: ${errorName(error)}`);
    }
    if (signal.aborted) {
      return;
    }
    const today = utcDay(now);
    // Taken before it is sent, so two runs can never both post.
    const count = await store.claimPost(today);
    if (count === undefined) {
      return;
    }
    if (signal.aborted || !(await deps.post(newMembersEntry(count)))) {
      await store.releasePost(today);
      logger.warn('New members: the post did not land');
    }
  });
}

/** Production wiring: the stored flag, the identity baselines, the bot alerts channel. */
export function defaultNewMembersDeps(client: Client): NewMembersDeps {
  return {
    enabled: banWatchEnabled,
    seenBefore: async (memberIds) => {
      const repo = await ApplicationIdentityRepository();
      if (!repo) {
        throw new Error('identity repository unavailable');
      }
      return repo.knownMeetupIds(Configuration.meetup.groupId, memberIds);
    },
    store: () => PostgresNewMemberRepository.instance(),
    // logAlert parses no mentions and sends no content: nobody is pinged.
    post: (entry) => logAlert(client, entry),
    now: () => new Date(),
  };
}
