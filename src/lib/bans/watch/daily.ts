import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { GqlMeetupClient } from '../../client/meetup/gqlClient.js';
import { getPaginatedData } from '../../client/meetup/paginationHelper.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { getOrganizerAccessToken } from '../../helpers/organizerMeetupClient.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { BanWatchEntry } from '../types.js';
import {
  BanHit,
  banWatchEnabled,
  productionBanAlertDeps,
  reportBanHits,
} from './alert.js';
import { banMeetupIds, buildBanIndex, matchSubject } from './match.js';

const logger = new Logger({ name: 'banWatchDaily' });

/** The whole daily check gives up after this long; the digest goes on. */
export const BAN_WATCH_DEADLINE_MS = 60_000;
/**
 * More first sightings than this in one run is a backfill (first run after
 * deploy, or a wiped baseline), not a day's new members: the name pass is
 * skipped, or every member would be compared and near names would flood.
 */
export const BAN_WATCH_FIRST_SEEN_MAX = 200;
/** Members whose upcoming RSVPs one run asks Meetup about (one read each). */
export const BAN_WATCH_RSVP_LOOKUP_MAX = 25;

/** How the read of pending join requests went. `skipped`: it was not tried. */
export type PendingRead = 'ok' | 'empty' | 'unavailable' | 'skipped';

export interface BanWatchDailyDeps {
  enabled: () => Promise<boolean>;
  watchList: () => Promise<BanWatchEntry[]>;
  /** Upcoming events these members are going to (YES or waitlist). */
  upcomingRsvpsOf: (
    memberIds: readonly string[],
    now: Date,
  ) => Promise<{ eventId: string; memberId: string }[]>;
  /** Undefined when Meetup would not say (null group, an error, no token). */
  fetchPending: () => Promise<readonly MeetupGroupMember[] | undefined>;
  report: (hits: readonly BanHit[]) => Promise<unknown>;
  now: () => Date;
}

export interface BanWatchDailyResult {
  /** Active bans compared against. */
  bans: number;
  roster: number;
  rsvp: number;
  pending: number;
  pendingRead: PendingRead;
  /** Whether new members' names were compared this run. */
  namePass: boolean;
}

const NOTHING: BanWatchDailyResult = {
  bans: 0,
  roster: 0,
  rsvp: 0,
  pending: 0,
  pendingRead: 'skipped',
  namePass: false,
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * The daily ban watch: the roster the sweep just fetched, the upcoming RSVPs
 * of banned ids, and pending join requests, against every active ban. It
 * only reports. Off, or with no bans, it reads nothing from Meetup.
 *
 * Roster: a banned id always counts; a near name counts only for a member
 * first seen this run. A hit carries ids, never the name.
 */
export async function runBanWatchDaily(
  deps: BanWatchDailyDeps,
  roster: readonly MeetupGroupMember[] | undefined,
  firstSeenIds: ReadonlySet<string> | undefined,
): Promise<BanWatchDailyResult> {
  if (!(await deps.enabled())) {
    return NOTHING;
  }
  const list = await deps.watchList();
  if (list.length === 0) {
    return NOTHING;
  }
  const index = buildBanIndex(list);
  const hits: BanHit[] = [];
  const result: BanWatchDailyResult = { ...NOTHING, bans: list.length };

  const namePass =
    firstSeenIds !== undefined && firstSeenIds.size <= BAN_WATCH_FIRST_SEEN_MAX;
  result.namePass = roster !== undefined && namePass;
  if (roster !== undefined && !namePass) {
    logger.info(
      `Ban watch: name pass skipped (${firstSeenIds?.size ?? 'unknown'} first sightings)`,
    );
  }

  const onRoster = new Set<string>();
  for (const member of roster ?? []) {
    const compareName = namePass && firstSeenIds.has(member.id);
    const matches = matchSubject(index, {
      meetupId: member.id,
      name: compareName ? member.name : undefined,
    });
    for (const match of matches) {
      if (match.reason === 'meetup-id') {
        onRoster.add(member.id);
      }
      hits.push({ source: 'roster', match, subject: { meetupId: member.id } });
      result.roster += 1;
    }
  }

  // A member's RSVPs are read through their membership, so only a banned id
  // that is in the group can have any. With no roster, ask about them all.
  const banned = banMeetupIds(list);
  const candidates = roster === undefined ? banned : [...onRoster];
  if (candidates.length > BAN_WATCH_RSVP_LOOKUP_MAX) {
    logger.info(
      `Ban watch: RSVPs read for ${BAN_WATCH_RSVP_LOOKUP_MAX} of ${candidates.length} ids`,
    );
  }
  const asked = candidates.slice(0, BAN_WATCH_RSVP_LOOKUP_MAX);
  if (asked.length > 0) {
    try {
      const rsvps = await deps.upcomingRsvpsOf(asked, deps.now());
      for (const rsvp of rsvps) {
        for (const match of matchSubject(index, { meetupId: rsvp.memberId })) {
          hits.push({
            source: 'rsvp',
            match,
            subject: { meetupId: rsvp.memberId },
            eventId: rsvp.eventId,
          });
          result.rsvp += 1;
        }
      }
    } catch (error: unknown) {
      logger.warn(`Ban watch: RSVP read failed: ${errorName(error)}`);
    }
  }

  // Whether Meetup shows pending requests to the bot is not known. A refused
  // or empty read is expected and stays quiet: one info line, never an alert.
  let pending: readonly MeetupGroupMember[] | undefined;
  try {
    pending = await deps.fetchPending();
  } catch {
    pending = undefined;
  }
  if (pending === undefined) {
    result.pendingRead = 'unavailable';
  } else if (pending.length === 0) {
    result.pendingRead = 'empty';
  } else {
    result.pendingRead = 'ok';
    for (const member of pending) {
      const matches = matchSubject(index, {
        meetupId: member.id,
        name: member.name,
      });
      for (const match of matches) {
        hits.push({
          source: 'pending',
          match,
          subject: { meetupId: member.id },
        });
        result.pending += 1;
      }
    }
  }

  if (hits.length > 0) {
    // Id matches first: past the alert cap, the name matches are the ones
    // that wait for the next run.
    const urgent = hits.filter((hit) => hit.match.reason !== 'name');
    const names = hits.filter((hit) => hit.match.reason === 'name');
    await deps.report([...urgent, ...names]);
  }
  return result;
}

/** runBanWatchDaily under BAN_WATCH_DEADLINE_MS; never rejects; logs counts only. */
export async function runBanWatchDailySafely(
  deps: BanWatchDailyDeps,
  roster: readonly MeetupGroupMember[] | undefined,
  firstSeenIds: ReadonlySet<string> | undefined,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    // Subscribed by the race, so a run that fails after the deadline is
    // still handled (never an unhandled rejection).
    const run = runBanWatchDaily(deps, roster, firstSeenIds);
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), BAN_WATCH_DEADLINE_MS);
      timer.unref();
    });
    const outcome = await Promise.race([run, deadline]);
    if (outcome === 'deadline') {
      run.catch(() => undefined);
      logger.warn('Ban watch stopped at its deadline');
      return;
    }
    if (outcome.bans > 0) {
      logger.info(
        `Ban watch: ${outcome.bans} bans, ${outcome.roster} roster, ` +
          `${outcome.rsvp} rsvp, ${outcome.pending} pending hits, ` +
          `pendingRead=${outcome.pendingRead}`,
      );
    }
  } catch (error: unknown) {
    logger.warn(`Ban watch failed: ${errorName(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Thrown inside the pending walk when Meetup answers a null group. */
class PendingUnreadable extends Error {}

/**
 * Production wiring. Both Meetup reads are read-only and use the bot's
 * stored organizer credential, as the sweep before them did: no forced
 * refresh and no retry, so a refused read simply reports nothing.
 */
export function defaultBanWatchDailyDeps(client: Client): BanWatchDailyDeps {
  return {
    enabled: banWatchEnabled,
    watchList: async () => (await PostgresBanRepository.instance()).watchList(),
    upcomingRsvpsOf: async (memberIds, now) => {
      const token = await getOrganizerAccessToken({ client });
      if (!token) {
        return [];
      }
      const meetup = new GqlMeetupClient(token);
      const found: { eventId: string; memberId: string }[] = [];
      for (const memberId of memberIds) {
        // One member at a time: a handful of ids, and never a burst.
        // eslint-disable-next-line no-await-in-loop
        const events = await meetup.getMemberRsvpEvents(
          memberId,
          Configuration.meetup.groupId,
          { rsvpStatus: ['YES', 'WAITLIST'], eventStatus: ['UPCOMING'] },
        );
        for (const event of events ?? []) {
          // Meetup does not reliably honour the date side of the filter.
          if (new Date(event.dateTime).getTime() > now.getTime()) {
            found.push({ eventId: event.id, memberId });
          }
        }
      }
      return found;
    },
    fetchPending: async () => {
      try {
        const token = await getOrganizerAccessToken({ client });
        if (!token) {
          return undefined;
        }
        const meetup = new GqlMeetupClient(token);
        return await getPaginatedData<MeetupGroupMember>(async (input) => {
          const page = await meetup.getGroupMembershipsByStatus(
            ['PENDING', 'UNAPPROVED'],
            input,
          );
          if (page === null) {
            throw new PendingUnreadable();
          }
          return page;
        });
      } catch (error: unknown) {
        logger.info(`Ban watch: pending read unavailable: ${errorName(error)}`);
        return undefined;
      }
    },
    report: (hits) => reportBanHits(productionBanAlertDeps(client), hits),
    now: () => new Date(),
  };
}
