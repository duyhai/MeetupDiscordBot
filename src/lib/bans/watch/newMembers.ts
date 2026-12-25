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
 * A day with no roster records no run, and the page says so. A day whose
 * people could not be kept records none either, and the sweep then stores no
 * baseline for a first sighting: the next run still sees them as new.
 */
import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { PUBLIC_APP_ORIGIN } from '../../../constants.js';
import { withDeadline } from '../../../util/deadline.js';
import { ApplicationIdentityRepository } from '../../../util/identityRepository.js';
import { readRoster } from '../../client/meetup/groupRoster.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { LogEntry, logAlert } from '../../helpers/discordLogger.js';
import type { BaselineAdvice } from '../../helpers/identity/meetupSweep.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../reports/dashboardPaths.js';
import {
  NewMember,
  PostgresNewMemberRepository,
  purgeLeftoverNewMembers,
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
  /** With the flag Off: deletes what is from before `day`, if there is a list at all. */
  purgeLeftover: (day: string) => Promise<void>;
  /** Whether the post landed. */
  post: (entry: LogEntry) => Promise<boolean>;
  now: () => Date;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/** `step` under NEW_MEMBER_STEP_MS, told to stop when that is up. Never rejects: whether it finished. */
async function safely(
  what: string,
  step: (signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const cancel = new AbortController();
  try {
    await withDeadline(NEW_MEMBER_STEP_MS, () => step(cancel.signal));
    return true;
  } catch (error: unknown) {
    logger.warn(`New members: ${what} failed: ${errorName(error)}`);
    return false;
  } finally {
    cancel.abort();
  }
}

/**
 * Keeps who on this roster is in the group and was never seen by the bot
 * before. A roster with nobody in the group is a read that went wrong, not an
 * empty group: no run is recorded.
 *
 * The roster also holds people who are not in the group, or whose status
 * Meetup did not say. They are not listed, and the sweep is told to store no
 * first sighting of them: they are new on the day they are in the group.
 *
 * When they could not be kept, or not in time, the sweep is told to hold
 * first sightings back. So it is when the flag itself could not be read: a
 * baseline that is a day late costs nothing, a missed person stays missed.
 */
export async function recordNewMembersSafely(
  deps: NewMembersDeps,
  roster: readonly MeetupGroupMember[],
): Promise<BaselineAdvice> {
  let notInGroup: ReadonlySet<string> = new Set();
  const kept = await safely('keeping the list', async (signal) => {
    if (!(await deps.enabled())) {
      return;
    }
    if (roster.length === 0) {
      logger.warn('New members: the roster was empty; nothing recorded');
      return;
    }
    const everyone = readRoster(roster);
    const people = new Map<string, NewMember>();
    const others = new Set<string>();
    let unknown = 0;
    for (const [memberId, { member, standing }] of everyone) {
      if (standing === 'in') {
        people.set(memberId, { memberId, name: member.name ?? '' });
      } else {
        others.add(memberId);
        unknown += standing === 'unknown' ? 1 : 0;
      }
    }
    notInGroup = others;
    if (unknown > 0) {
      logger.warn(
        `New members: ${unknown} on the roster have no known status; left for a later run`,
      );
    }
    if (people.size === 0) {
      logger.warn('New members: nobody on the roster is in the group');
      return;
    }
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
  return {
    holdFirstSightings: !kept,
    ...(notInGroup.size === 0 ? {} : { holdFirstSightingsOf: notInGroup }),
  };
}

/** The day's one channel post: how many, and where to look. Nobody's name or id. */
export function newMembersEntry(count: number): LogEntry {
  return {
    title: 'New Meetup members today',
    description:
      `${count} new ${count === 1 ? 'member' : 'members'}. ` +
      `Compare with the ban list: ${NEW_MEMBERS_URL}\n` +
      'That page is for the 1.5 Leadership Team only.',
  };
}

/**
 * Deletes rows older than NEW_MEMBER_DAYS, then posts today's count, once.
 * With the flag Off only the deleting is left, for a list made before.
 */
export async function finishNewMembersSafely(
  deps: NewMembersDeps,
): Promise<void> {
  await safely('the clean-up and post', async (signal) => {
    const now = deps.now();
    const oldest = utcDay(now, NEW_MEMBER_DAYS);
    if (!(await deps.enabled())) {
      await deps.purgeLeftover(oldest);
      return;
    }
    const store = await deps.store();
    try {
      await store.purgeBefore(oldest);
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
    purgeLeftover: async (day) => {
      if (process.env.DATABASE_URL) {
        await purgeLeftoverNewMembers(day);
      }
    },
    // logAlert parses no mentions and sends no content: nobody is pinged.
    post: (entry) => logAlert(client, entry),
    now: () => new Date(),
  };
}
