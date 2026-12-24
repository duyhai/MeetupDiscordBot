import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { GqlMeetupClient } from '../../client/meetup/gqlClient.js';
import { getPaginatedData } from '../../client/meetup/paginationHelper.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { getOrganizerAccessToken } from '../../helpers/organizerMeetupClient.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { ApplicationMemberRepository } from '../../../util/memberRepository.js';
import { isServerMember } from '../../../web/host/serverJoin.js';
import { BanWatchEntry } from '../types.js';
import {
  BanHit,
  banHitFromClaim,
  banWatchEnabled,
  productionBanAlertDeps,
  reportBanHits,
} from './alert.js';
import {
  banDiscordIds,
  banMeetupIds,
  buildBanIndex,
  matchSubject,
} from './match.js';

const logger = new Logger({ name: 'banWatchDaily' });

/** The whole daily check gives up after this long; the digest goes on. */
export const BAN_WATCH_DEADLINE_MS = 60_000;
/** Members whose upcoming RSVPs one run asks Meetup about (one walk each). */
export const BAN_WATCH_RSVP_LOOKUP_MAX = 25;
/** Pages one member's RSVP walk may take: far more than anyone has upcoming. */
export const BAN_WATCH_RSVP_PAGE_MAX = 5;
/** Alerts that never landed which one run picks up again. */
export const BAN_WATCH_RETRY_MAX = 50;
/** Banned Discord ids one run asks Discord about (one read each). */
export const BAN_WATCH_SERVER_LOOKUP_MAX = 25;

/** How the read of upcoming RSVPs went. `partial`: it failed part way. */
export type RsvpRead = 'ok' | 'partial' | 'failed' | 'skipped';

/** How the read of pending join requests went. `skipped`: it was not tried. */
export type PendingRead = 'ok' | 'empty' | 'unavailable' | 'skipped';

export interface BanWatchDailyDeps {
  enabled: () => Promise<boolean>;
  watchList: () => Promise<BanWatchEntry[]>;
  /**
   * Upcoming events these members are going to (YES or waitlist), asked one
   * member at a time in the order given. `read` is the members it got an
   * answer for; `failed` when it stopped early on an error, keeping what it
   * had. Stops asking once `signal` is aborted.
   */
  upcomingRsvpsOf: (
    memberIds: readonly string[],
    now: Date,
    signal?: AbortSignal,
  ) => Promise<{
    rsvps: { eventId: string; memberId: string }[];
    read: readonly string[];
    failed: boolean;
  }>;
  /** The Meetup id the RSVP lookups last got through; undefined at the start. */
  rsvpCursor: () => Promise<string | undefined>;
  saveRsvpCursor: (memberId: string) => Promise<void>;
  /** Every stored Discord to Meetup account link. */
  linkedAccounts: () => Promise<
    { discordId: string; meetupId: string | null }[]
  >;
  /** Which of these Discord ids are in the server now. */
  inServer: (
    discordIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<string[]>;
  /** Undefined when Meetup would not say (null group, an error, no token). */
  fetchPending: (
    signal?: AbortSignal,
  ) => Promise<readonly MeetupGroupMember[] | undefined>;
  /** Stored hits of active bans whose alert never landed. */
  unposted: () => Promise<BanHit[]>;
  /** Posts nothing more once `signal` is aborted. */
  report: (hits: readonly BanHit[], signal?: AbortSignal) => Promise<unknown>;
  now: () => Date;
}

export interface BanWatchDailyResult {
  /** Active bans compared against. */
  bans: number;
  roster: number;
  rsvp: number;
  pending: number;
  pendingRead: PendingRead;
  rsvpRead: RsvpRead;
  /** Stored account links that match a ban by id. */
  links: number;
  /** Banned Discord ids found in the server (and not already a link hit). */
  server: number;
  /** Alerts from before that never landed, offered again this run. */
  retried: number;
}

const NOTHING: BanWatchDailyResult = {
  bans: 0,
  roster: 0,
  rsvp: 0,
  pending: 0,
  pendingRead: 'skipped',
  rsvpRead: 'skipped',
  links: 0,
  server: 0,
  retried: 0,
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Which ids' RSVPs this run reads: all of them when they fit, else the
 * BAN_WATCH_RSVP_LOOKUP_MAX that come after `cursor` (the id the last run
 * got through), going round to the start. The cursor only moves past ids
 * that were read, so a run that failed is asked again before moving on.
 */
export function rsvpLookupWindow(
  ids: readonly string[],
  cursor: string | undefined,
): string[] {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length <= BAN_WATCH_RSVP_LOOKUP_MAX) {
    return sorted;
  }
  const after =
    cursor === undefined ? 0 : sorted.findIndex((id) => id > cursor);
  const start = after === -1 ? 0 : after;
  return Array.from(
    { length: BAN_WATCH_RSVP_LOOKUP_MAX },
    (_, i) => sorted[(start + i) % sorted.length],
  );
}

/**
 * The daily ban watch: the roster the sweep just fetched, the upcoming RSVPs
 * of banned ids, and pending join requests, against every active ban. It
 * only reports. Off, or with no bans, it reads nothing from Meetup.
 *
 * Every member's id and name are compared on every run. What stops a
 * second alert is the stored hit, not a memory of who was checked: so a
 * member already in the group when the flag goes On is checked, a ban or
 * name added later is compared with everyone, and hits the alert cap left
 * over come back the next day. A hit carries ids, never the name.
 *
 * Once `signal` is aborted it reads no more and posts nothing.
 */
export async function runBanWatchDaily(
  deps: BanWatchDailyDeps,
  roster: readonly MeetupGroupMember[] | undefined,
  signal?: AbortSignal,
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

  const rosterIds = new Set<string>();
  const bannedOnRoster = new Set<string>();
  for (const member of roster ?? []) {
    rosterIds.add(String(member.id).trim());
    const matches = matchSubject(index, {
      meetupId: member.id,
      name: member.name,
    });
    for (const match of matches) {
      if (match.reason === 'meetup-id') {
        bannedOnRoster.add(member.id);
      }
      hits.push({ source: 'roster', match, subject: { meetupId: member.id } });
      result.roster += 1;
    }
  }

  // A member's RSVPs are read through their membership, so only a banned id
  // that is in the group can have any. With no roster, ask about them all.
  const candidates = [
    ...new Set(roster === undefined ? banMeetupIds(list) : bannedOnRoster),
  ];
  const rotating = candidates.length > BAN_WATCH_RSVP_LOOKUP_MAX;
  let cursor: string | undefined;
  if (rotating) {
    try {
      cursor = await deps.rsvpCursor();
    } catch (error: unknown) {
      logger.warn(`Ban watch: RSVP cursor read failed: ${errorName(error)}`);
    }
  }
  const asked = rsvpLookupWindow(candidates, cursor);
  if (rotating) {
    logger.info(
      `Ban watch: RSVPs read for ${asked.length} of ${candidates.length} ids this run`,
    );
  }
  if (asked.length > 0 && !signal?.aborted) {
    let read: readonly string[] = [];
    try {
      const answer = await deps.upcomingRsvpsOf(asked, deps.now(), signal);
      read = answer.read;
      result.rsvpRead = answer.failed ? 'partial' : 'ok';
      for (const rsvp of answer.rsvps) {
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
      result.rsvpRead = 'failed';
      logger.warn(`Ban watch: RSVP read failed: ${errorName(error)}`);
    }
    // Move on only past what was read: a failed run's ids come first next
    // time. Not on a cancelled run, which may have been cut short.
    const last = read.at(-1);
    if (rotating && last !== undefined && !signal?.aborted) {
      try {
        await deps.saveRsvpCursor(last);
      } catch (error: unknown) {
        logger.warn(`Ban watch: RSVP cursor save failed: ${errorName(error)}`);
      }
    }
  }
  if (signal?.aborted) {
    return result;
  }

  // Whether Meetup shows pending requests to the bot is not known. A refused
  // or empty read is expected and stays quiet: one info line, never an alert.
  let pending: readonly MeetupGroupMember[] | undefined;
  try {
    pending = await deps.fetchPending(signal);
  } catch {
    pending = undefined;
  }
  if (signal?.aborted) {
    return result;
  }
  // Someone on the roster is not waiting to join: should Meetup ignore the
  // status filter and answer with the whole group, nobody is reported twice.
  const waiting = pending?.filter(
    (member) => !rosterIds.has(String(member.id).trim()),
  );
  if (waiting === undefined) {
    result.pendingRead = 'unavailable';
  } else if (waiting.length === 0) {
    result.pendingRead = 'empty';
  } else {
    result.pendingRead = 'ok';
    for (const member of waiting) {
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

  // What a verify or join check may have missed (it was skipped, timed out
  // or failed): the stored account links and the server's members, by id.
  // A link is reported as the verify that made it, under the same key, so
  // one that was alerted at the time is not alerted again. Names are left
  // to the roster pass above.
  const linked = new Set<string>();
  try {
    for (const link of await deps.linkedAccounts()) {
      const subject = {
        discordId: link.discordId,
        ...(link.meetupId === null ? {} : { meetupId: link.meetupId }),
      };
      for (const match of matchSubject(index, subject)) {
        linked.add(`${match.banId}|${String(link.discordId).trim()}`);
        hits.push({ source: 'verify', match, subject });
        result.links += 1;
      }
    }
  } catch (error: unknown) {
    logger.warn(`Ban watch: account link read failed: ${errorName(error)}`);
  }
  if (signal?.aborted) {
    return result;
  }
  const bannedDiscord = banDiscordIds(list).sort();
  if (bannedDiscord.length > BAN_WATCH_SERVER_LOOKUP_MAX) {
    logger.info(
      `Ban watch: server checked for ${BAN_WATCH_SERVER_LOOKUP_MAX} of ${bannedDiscord.length} Discord ids`,
    );
  }
  const lookedUp = bannedDiscord.slice(0, BAN_WATCH_SERVER_LOOKUP_MAX);
  if (lookedUp.length > 0) {
    try {
      for (const discordId of await deps.inServer(lookedUp, signal)) {
        for (const match of matchSubject(index, { discordId })) {
          // Someone linked and in the server is one person: one alert.
          if (!linked.has(`${match.banId}|${String(discordId).trim()}`)) {
            hits.push({ source: 'server-join', match, subject: { discordId } });
            result.server += 1;
          }
        }
      }
    } catch (error: unknown) {
      logger.warn(`Ban watch: server member read failed: ${errorName(error)}`);
    }
  }
  if (signal?.aborted) {
    return result;
  }

  // Alerts that never landed: an earlier run's, or a verify, link or join
  // check's, which nothing would see again.
  let retries: BanHit[] = [];
  try {
    retries = await deps.unposted();
  } catch (error: unknown) {
    logger.warn(`Ban watch: unposted read failed: ${errorName(error)}`);
  }
  result.retried = retries.length;

  const all = [...retries, ...hits];
  if (all.length > 0 && !signal?.aborted) {
    // Id matches first: past the alert cap, the name matches are the ones
    // that wait for a later run.
    const urgent = all.filter((hit) => hit.match.reason !== 'name');
    const names = all.filter((hit) => hit.match.reason === 'name');
    await deps.report([...urgent, ...names], signal);
  }
  return result;
}

/**
 * runBanWatchDaily under BAN_WATCH_DEADLINE_MS; never rejects; logs counts
 * only. At the deadline the run is cancelled, not just left behind.
 */
export async function runBanWatchDailySafely(
  deps: BanWatchDailyDeps,
  roster: readonly MeetupGroupMember[] | undefined,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const cancel = new AbortController();
  try {
    // Subscribed by the race, so a run that fails after the deadline is
    // still handled (never an unhandled rejection).
    const run = runBanWatchDaily(deps, roster, cancel.signal);
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), BAN_WATCH_DEADLINE_MS);
      timer.unref();
    });
    const outcome = await Promise.race([run, deadline]);
    if (outcome === 'deadline') {
      cancel.abort();
      run.catch(() => undefined);
      logger.warn('Ban watch stopped at its deadline');
      return;
    }
    if (outcome.bans > 0) {
      logger.info(
        `Ban watch: ${outcome.bans} bans, ${outcome.roster} roster, ` +
          `${outcome.rsvp} rsvp, ${outcome.pending} pending, ` +
          `${outcome.links} link, ${outcome.server} server hits, ` +
          `${outcome.retried} retried, rsvpRead=${outcome.rsvpRead}, ` +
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
    upcomingRsvpsOf: async (memberIds, now, signal) => {
      const rsvps: { eventId: string; memberId: string }[] = [];
      const read: string[] = [];
      const token = await getOrganizerAccessToken({ client });
      if (!token) {
        return { rsvps, read, failed: true };
      }
      const meetup = new GqlMeetupClient(token);
      for (const memberId of memberIds) {
        if (signal?.aborted) {
          break;
        }
        try {
          // One member at a time: a handful of ids, and never a burst.
          // Quiet: these are banned members' ids, which stay out of the logs.
          // eslint-disable-next-line no-await-in-loop
          const events = await meetup.getMemberRsvpEvents(
            memberId,
            Configuration.meetup.groupId,
            { rsvpStatus: ['YES', 'WAITLIST'], eventStatus: ['UPCOMING'] },
            { quiet: true, maxPages: BAN_WATCH_RSVP_PAGE_MAX, signal },
          );
          for (const event of events ?? []) {
            // Meetup does not reliably honour the date side of the filter.
            if (new Date(event.dateTime).getTime() > now.getTime()) {
              rsvps.push({ eventId: event.id, memberId });
            }
          }
          read.push(memberId);
        } catch (error: unknown) {
          // The members before this one keep their hits; this one and the
          // rest are asked again next run.
          logger.warn(`Ban watch: an RSVP read failed: ${errorName(error)}`);
          return { rsvps, read, failed: true };
        }
      }
      return { rsvps, read, failed: false };
    },
    rsvpCursor: async () =>
      (await PostgresBanRepository.instance()).rsvpCursor(),
    saveRsvpCursor: async (memberId) =>
      (await PostgresBanRepository.instance()).setRsvpCursor(memberId),
    linkedAccounts: async () =>
      (await (await ApplicationMemberRepository()).listAll()).map((row) => ({
        discordId: row.discordUserId,
        meetupId: row.meetupId,
      })),
    inServer: async (discordIds, signal) => {
      const found: string[] = [];
      for (const discordId of discordIds) {
        if (signal?.aborted) {
          break;
        }
        // One read each, of a handful of ids: the same read the site uses.
        // eslint-disable-next-line no-await-in-loop
        if (await isServerMember(() => client, discordId)) {
          found.push(discordId);
        }
      }
      return found;
    },
    fetchPending: async (signal) => {
      try {
        const token = await getOrganizerAccessToken({ client });
        if (!token) {
          return undefined;
        }
        const meetup = new GqlMeetupClient(token);
        return await getPaginatedData<MeetupGroupMember>(async (input) => {
          if (signal?.aborted) {
            throw new PendingUnreadable();
          }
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
    unposted: async () =>
      (
        await (
          await PostgresBanRepository.instance()
        ).unpostedHits(BAN_WATCH_RETRY_MAX)
      ).map(banHitFromClaim),
    report: (hits, signal) =>
      reportBanHits(productionBanAlertDeps(client), hits, undefined, signal),
    now: () => new Date(),
  };
}
