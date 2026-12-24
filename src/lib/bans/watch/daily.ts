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
  BanIndex,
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
/** Runs in a row a member's RSVP read may fail before the lookups move past. */
export const BAN_WATCH_RSVP_FAILURES_MAX = 3;
/**
 * No further member is asked about once a walk has taken this long, so slow
 * reads cannot use up the run's deadline and lose the hits already found.
 */
export const BAN_WATCH_RSVP_WALK_MS = 20_000;
export const BAN_WATCH_SERVER_WALK_MS = 10_000;
/** The longest one Meetup request, and one Discord read, is waited for. */
const MEETUP_REQUEST_MS = 8000;
const DISCORD_READ_MS = 5000;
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
   * answer for and `failed` those whose read failed; one failing does not
   * stop the rest. Members in neither were not reached: it stops asking once
   * `signal` is aborted or its time is up. Throws when nobody can be asked.
   */
  upcomingRsvpsOf: (
    memberIds: readonly string[],
    now: Date,
    signal?: AbortSignal,
  ) => Promise<{
    rsvps: { eventId: string; memberId: string }[];
    read: readonly string[];
    failed: readonly string[];
  }>;
  /** The Meetup id the RSVP lookups last got through; undefined at the start. */
  rsvpCursor: () => Promise<string | undefined>;
  saveRsvpCursor: (memberId: string) => Promise<void>;
  /** Counts failed reads in a row; the counts of `failed`, this one included. */
  noteRsvpReads: (run: {
    candidates: readonly string[];
    read: readonly string[];
    failed: readonly string[];
  }) => Promise<ReadonlyMap<string, number>>;
  /** Every stored Discord to Meetup account link. */
  linkedAccounts: () => Promise<
    { discordId: string; meetupId: string | null }[]
  >;
  /**
   * Which of these Discord ids are in the server now, asked one at a time in
   * the order given. `asked` is the ids it got to and `failed` how many of
   * those Discord would not answer for; one failing does not stop the rest.
   */
  inServer: (
    discordIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{
    found: readonly string[];
    asked: readonly string[];
    failed: number;
  }>;
  /** The Discord id the server lookups last got through. */
  serverCursor: () => Promise<string | undefined>;
  saveServerCursor: (discordId: string) => Promise<void>;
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
 * The ids one run looks up: at most `max`, starting after `cursor` (the id
 * the last run got through) and going round to the start. Text order.
 */
export function lookupWindow(
  ids: readonly string[],
  cursor: string | undefined,
  max: number,
): string[] {
  const sorted = [...new Set(ids)].sort();
  const after =
    cursor === undefined ? 0 : sorted.findIndex((id) => id > cursor);
  const start = Math.max(0, after);
  return [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, max);
}

const SNOWFLAKE = /^[0-9]{17,20}$/;
const SNOWFLAKE_MAX = 2n ** 64n - 1n;

/** Whether Discord could have given out this id (an unsigned 64-bit number). */
function isSnowflake(id: string): boolean {
  return SNOWFLAKE.test(id) && BigInt(id) <= SNOWFLAKE_MAX;
}

/** A stored cursor; undefined (start over) when it cannot be read. */
async function readCursor(
  what: string,
  read: () => Promise<string | undefined>,
): Promise<string | undefined> {
  try {
    return await read();
  } catch (error: unknown) {
    logger.warn(`Ban watch: ${what} cursor read failed: ${errorName(error)}`);
    return undefined;
  }
}

/** Stores `next` when it moved. A failed save only repeats some lookups. */
async function moveCursor(
  what: string,
  from: string | undefined,
  next: string | undefined,
  save: (id: string) => Promise<void>,
): Promise<void> {
  if (next === undefined || next === from) {
    return;
  }
  try {
    await save(next);
  } catch (error: unknown) {
    logger.warn(`Ban watch: ${what} cursor save failed: ${errorName(error)}`);
  }
}

/**
 * Which of the members whose read failed are asked again first next run:
 * those with fewer than BAN_WATCH_RSVP_FAILURES_MAX failures in a row. None
 * when the counts cannot be kept, so nobody after them is held up.
 */
async function askAgain(
  deps: BanWatchDailyDeps,
  index: BanIndex,
  run: {
    candidates: readonly string[];
    read: readonly string[];
    failed: readonly string[];
  },
): Promise<Set<string>> {
  let counts: ReadonlyMap<string, number>;
  try {
    counts = await deps.noteRsvpReads(run);
  } catch (error: unknown) {
    logger.warn(`Ban watch: RSVP failure counts not kept: ${errorName(error)}`);
    return new Set();
  }
  const again = new Set<string>();
  for (const id of run.failed) {
    const count = counts.get(id) ?? BAN_WATCH_RSVP_FAILURES_MAX;
    if (count < BAN_WATCH_RSVP_FAILURES_MAX) {
      again.add(id);
    } else {
      // The ban record, never the member id.
      const bans = matchSubject(index, { meetupId: id }).map((m) => m.banId);
      logger.warn(
        `Ban watch: the RSVPs of a member on ban ${bans.join(', ')} could ` +
          `not be read ${count} runs in a row; moving past them`,
      );
    }
  }
  return again;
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
  if (candidates.length > 0 && !signal?.aborted) {
    const cursor = await readCursor('RSVP', deps.rsvpCursor);
    const asked = lookupWindow(candidates, cursor, BAN_WATCH_RSVP_LOOKUP_MAX);
    if (asked.length < candidates.length) {
      logger.info(
        `Ban watch: RSVPs read for ${asked.length} of ${candidates.length} ids this run`,
      );
    }
    try {
      const { rsvps, read, failed } = await deps.upcomingRsvpsOf(
        asked,
        deps.now(),
        signal,
      );
      if (read.length === asked.length) {
        result.rsvpRead = 'ok';
      } else {
        result.rsvpRead = read.length === 0 ? 'failed' : 'partial';
      }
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
      // Move on past everyone reached, but stop before the first one to ask
      // again. Not on a cancelled run, which may have been cut short.
      if (!signal?.aborted && read.length + failed.length > 0) {
        const again = await askAgain(deps, index, { candidates, read, failed });
        const reached = new Set([...read, ...failed]);
        let next = cursor;
        for (const id of asked) {
          if (!reached.has(id) || again.has(id)) {
            break;
          }
          next = id;
        }
        await moveCursor('RSVP', cursor, next, deps.saveRsvpCursor);
      }
    } catch (error: unknown) {
      result.rsvpRead = 'failed';
      logger.warn(`Ban watch: RSVP read failed: ${errorName(error)}`);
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
  const bannedDiscord = banDiscordIds(list).filter(isSnowflake);
  if (bannedDiscord.length > 0) {
    const cursor = await readCursor('server', deps.serverCursor);
    const window = lookupWindow(
      bannedDiscord,
      cursor,
      BAN_WATCH_SERVER_LOOKUP_MAX,
    );
    if (window.length < bannedDiscord.length) {
      logger.info(
        `Ban watch: server checked for ${window.length} of ${bannedDiscord.length} Discord ids this run`,
      );
    }
    try {
      const { found, asked, failed } = await deps.inServer(window, signal);
      for (const discordId of found) {
        for (const match of matchSubject(index, { discordId })) {
          // Someone linked and in the server is one person: one alert.
          if (!linked.has(`${match.banId}|${String(discordId).trim()}`)) {
            hits.push({ source: 'server-join', match, subject: { discordId } });
            result.server += 1;
          }
        }
      }
      if (failed > 0) {
        logger.warn(
          `Ban watch: ${failed} of ${asked.length} server lookups failed; those ids are asked again on their next turn`,
        );
      }
      if (!signal?.aborted) {
        await moveCursor('server', cursor, asked.at(-1), deps.saveServerCursor);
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

/** Nobody's RSVPs can be asked for: the read failed, not any one member's. */
class NoOrganizerToken extends Error {
  override name = 'NoOrganizerToken';
}

/** `answer`, or a rejection once `ms` have passed. */
async function within<T>(ms: number, answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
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
      const failed: string[] = [];
      const token = await getOrganizerAccessToken({ client });
      if (!token) {
        throw new NoOrganizerToken();
      }
      const meetup = new GqlMeetupClient(token, {
        timeoutMs: MEETUP_REQUEST_MS,
      });
      const until = Date.now() + BAN_WATCH_RSVP_WALK_MS;
      for (const memberId of memberIds) {
        if (signal?.aborted || Date.now() >= until) {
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
          // This member only: the ones before keep their hits, the ones
          // after are still asked.
          failed.push(memberId);
          logger.warn(`Ban watch: an RSVP read failed: ${errorName(error)}`);
        }
      }
      return { rsvps, read, failed };
    },
    rsvpCursor: async () =>
      (await PostgresBanRepository.instance()).rsvpCursor(),
    saveRsvpCursor: async (memberId) =>
      (await PostgresBanRepository.instance()).setRsvpCursor(memberId),
    noteRsvpReads: async (run) =>
      (await PostgresBanRepository.instance()).noteRsvpReads(run),
    linkedAccounts: async () =>
      (await (await ApplicationMemberRepository()).listAll()).map((row) => ({
        discordId: row.discordUserId,
        meetupId: row.meetupId,
      })),
    inServer: async (discordIds, signal) => {
      const found: string[] = [];
      const asked: string[] = [];
      let failed = 0;
      const until = Date.now() + BAN_WATCH_SERVER_WALK_MS;
      for (const discordId of discordIds) {
        if (signal?.aborted || Date.now() >= until) {
          break;
        }
        asked.push(discordId);
        try {
          // One read each, of a handful of ids: the same read the site uses.
          // eslint-disable-next-line no-await-in-loop
          const present = await within(
            DISCORD_READ_MS,
            isServerMember(() => client, discordId),
          );
          if (present) {
            found.push(discordId);
          }
        } catch {
          // This id only. The caller logs how many.
          failed += 1;
        }
      }
      return { found, asked, failed };
    },
    serverCursor: async () =>
      (await PostgresBanRepository.instance()).serverCursor(),
    saveServerCursor: async (discordId) =>
      (await PostgresBanRepository.instance()).setServerCursor(discordId),
    fetchPending: async (signal) => {
      try {
        const token = await getOrganizerAccessToken({ client });
        if (!token) {
          return undefined;
        }
        const meetup = new GqlMeetupClient(token, {
          timeoutMs: MEETUP_REQUEST_MS,
        });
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
