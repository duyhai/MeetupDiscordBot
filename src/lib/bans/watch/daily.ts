import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { GqlMeetupClient } from '../../client/meetup/gqlClient.js';
import {
  countByStatus,
  readRoster,
  RosterPerson,
  standingOf,
} from '../../client/meetup/groupRoster.js';
import { getPaginatedData } from '../../client/meetup/paginationHelper.js';
import { PENDING_MEMBERSHIP_STATUSES } from '../../client/meetup/queries.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { getOrganizerAccessToken } from '../../helpers/organizerMeetupClient.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { ApplicationMemberRepository } from '../../../util/memberRepository.js';
import { isServerMember } from '../../../web/host/serverJoin.js';
import {
  BanHitKey,
  BanHitReason,
  banHitPersonId,
  BanPlace,
  BanSighting,
  BanWatchEntry,
  isCertainReason,
  isDiscordSource,
} from '../types.js';
import {
  BanHit,
  banHitClaim,
  banHitFromClaim,
  BanReportRun,
  banReportRun,
  banWatchEnabled,
  productionBanAlertDeps,
  reportBanHits,
  storeBanHits,
} from './alert.js';
import {
  BanIndex,
  banMeetupIds,
  BanMatch,
  BanSubject,
  buildBanAlertIndex,
  matchSubject,
} from './match.js';

const logger = new Logger({ name: 'banWatchDaily' });

/** The whole daily check gives up after this long; the digest goes on. */
export const BAN_WATCH_DEADLINE_MS = 60_000;
/**
 * Once a run has taken this long its alerts go out without pictures: matches
 * on a name are posted last, and slow pictures would push them to tomorrow.
 * That leaves the posts themselves half of BAN_WATCH_DEADLINE_MS.
 */
export const BAN_WATCH_PICTURES_MS = 30_000;
/** Members whose upcoming RSVPs one run asks Meetup about (one walk each). */
export const BAN_WATCH_RSVP_LOOKUP_MAX = 25;
/** Pages one member's RSVP walk may take: far more than anyone has upcoming. */
export const BAN_WATCH_RSVP_PAGE_MAX = 5;
/** Failed RSVP reads in a row for one member before the log says so. */
export const BAN_WATCH_RSVP_FAILURES_MAX = 3;
/** Of the members one run asks about, places kept for those who failed last. */
export const BAN_WATCH_RSVP_RETRY_SLOTS = 5;
/**
 * No further member is asked about once a walk has taken this long. With
 * the limits on one read below, every read of a run together stays under
 * the run's deadline: RSVPs 30 s, server 15 s, pending requests 10 s.
 */
export const BAN_WATCH_RSVP_WALK_MS = 20_000;
export const BAN_WATCH_SERVER_WALK_MS = 10_000;
/** The whole read of pending join requests, every page of it. */
export const BAN_WATCH_PENDING_MS = 10_000;
/** One member's RSVPs, every page of them; and the organizer token. */
const MEMBER_READ_MS = 10_000;
/** The longest one Meetup request, and one Discord read, is waited for. */
const MEETUP_REQUEST_MS = 8000;
const DISCORD_READ_MS = 5000;
/**
 * Alerts that never landed which one run picks up again. Far more than it can
 * post, so that all that is no longer so is dropped at once.
 */
export const BAN_WATCH_RETRY_MAX = 500;
/** Banned Discord ids one run asks Discord about (one read each). */
export const BAN_WATCH_SERVER_LOOKUP_MAX = 25;
/** Of those, places kept for people whose alert was held back. */
export const BAN_WATCH_SERVER_HELD_SLOTS = 10;

/** How the read of upcoming RSVPs went. `partial`: it failed part way. */
export type RsvpRead = 'ok' | 'partial' | 'failed' | 'skipped';

/** How the read of pending join requests went. `skipped`: it was not tried. */
export type PendingRead = 'ok' | 'empty' | 'unavailable' | 'skipped';

export interface BanWatchDailyDeps {
  enabled: () => Promise<boolean>;
  watchList: () => Promise<BanWatchEntry[]>;
  /** The time by the clock the stored hits are dated with. */
  clock: () => Promise<Date>;
  /**
   * Upcoming events these members are going to (YES or waitlist), asked one
   * member at a time in the order given. `read` is the members it got an
   * answer for and `failed` those whose read failed or whose answer left
   * them out; one failing does not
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
  linkedAccounts: () => Promise<StoredLink[]>;
  /** Members whose last RSVP read failed, the longest since asked first. */
  rsvpFailures: () => Promise<readonly string[]>;
  /** Everyone alerted for an active ban, RSVP alerts left out. */
  sightings: () => Promise<readonly BanSighting[]>;
  /**
   * These people left the place: their return there alerts again. Not for an
   * alert from `before` on, which this run's reads are too old to judge.
   */
  markLeft: (
    place: BanPlace,
    ids: readonly string[],
    before: Date,
  ) => Promise<void>;
  /**
   * Which of these Meetup ids Meetup, asked by id, clearly says are not in
   * the group. Someone its answer does not cover is not among them. Throws
   * when there is no answer.
   */
  goneFromGroup: (memberIds: readonly string[]) => Promise<readonly string[]>;
  /**
   * Which of these Discord ids are in the server now, asked one at a time in
   * the order given. `absent` is only those Discord clearly said are not in
   * it, `asked` the ids it got to and `failed` how many of those Discord
   * would not answer for; one failing does not stop the rest.
   */
  inServer: (
    discordIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{
    found: readonly string[];
    absent: readonly string[];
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
  /** Stored hits of active bans whose alert never landed, with seenAt. */
  unposted: () => Promise<BanHit[]>;
  /** Drops stored hits that are no longer so (see settleHits). */
  settle: (hits: readonly (BanHitKey & { seenAt: Date })[]) => Promise<void>;
  /** Stores hits as still to be posted (see storeBanHits). */
  store: (hits: readonly BanHit[], seenAt: Date) => Promise<void>;
  /**
   * Posts nothing more once `signal` is aborted. `run` is shared by the
   * calls of one daily run: one cap and one summary for all of them.
   */
  report: (
    hits: readonly BanHit[],
    signal?: AbortSignal,
    run?: BanReportRun,
  ) => Promise<unknown>;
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
  /** Stored account links that match a ban by id: whom to look up. */
  links: number;
  /** Matches found in the Discord server. */
  server: number;
  /** Alerts held from before and not found again today, offered this run. */
  retried: number;
  /** Alerts held from before and dropped: no longer so. */
  dropped: number;
  /** Alerts held from before that could not be checked: kept as they are. */
  kept: number;
  /** Who was on the roster; undefined when it could not be used. */
  people?: RosterCounts;
}

/** Counts only: never a name or an id. */
export interface RosterCounts {
  total: number;
  /** By Meetup's status; UNKNOWN is a missing one or one we do not know. */
  byStatus: Record<string, number>;
  /** Clearly not in the group, so not compared as members. */
  leftOut: number;
  /** Status not known: alerted for an id, not for a name. */
  unknown: number;
  /** Name matches of those: compared again on the next run. */
  unknownNames: number;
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
  dropped: 0,
  kept: 0,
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

/** The statuses of someone who asked to join. */
const ASKING: ReadonlySet<string> = new Set(PENDING_MEMBERSHIP_STATUSES);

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

/** The same for a walk of several requests, told to stop when time is up. */
async function walkWithin<T>(
  ms: number,
  signal: AbortSignal | undefined,
  walk: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  try {
    return await within(
      ms,
      walk(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal),
    );
  } finally {
    stop.abort();
  }
}

/** `step`, or `otherwise` (and a log line) when it fails. */
async function attempt<T>(
  what: string,
  step: () => Promise<T>,
  otherwise: T,
): Promise<T> {
  try {
    return await step();
  } catch (error: unknown) {
    logger.warn(`Ban watch: ${what} failed: ${errorName(error)}`);
    return otherwise;
  }
}

/** Counts the failed reads, and says which bans have failed for days. */
async function noteFailures(
  deps: BanWatchDailyDeps,
  index: BanIndex,
  run: {
    candidates: readonly string[];
    read: readonly string[];
    failed: readonly string[];
  },
): Promise<void> {
  const counts = await attempt(
    'keeping the RSVP failure counts',
    () => deps.noteRsvpReads(run),
    new Map<string, number>(),
  );
  for (const id of run.failed) {
    const count = counts.get(id) ?? 0;
    if (count >= BAN_WATCH_RSVP_FAILURES_MAX) {
      // The ban record, never the member id.
      const bans = matchSubject(index, { meetupId: id }).map((m) => m.banId);
      logger.warn(
        `Ban watch: the RSVPs of a member on ban ${bans.join(', ')} could ` +
          `not be read ${count} runs in a row; moving past them`,
      );
    }
  }
}

/** A stored account link; the name is the one Meetup gave when it was made. */
export interface StoredLink {
  discordId: string;
  meetupId: string | null;
  meetupName?: string | null;
}

/**
 * What a person is called now, going by today's reads and the stored link of
 * that Discord account; undefined when nothing says so.
 */
type NameOf = (
  discordId: string | undefined,
  meetupId: string,
) => string | null | undefined;

/** A Discord account to look up in the server, and what is known about it. */
interface ServerPerson {
  discordId: string;
  /** Meetup accounts it is linked to, or was seen with. */
  meetupIds: Set<string>;
  /** Bans it, or the Meetup account linked to it, was alerted for on a name. */
  nameBans: Set<number>;
  /** It has an alert from its present stay in the server. */
  alerted: boolean;
}

/**
 * Everyone a run may have to look up: the Discord ids on a ban, whoever was
 * alerted or is held on Discord, the accounts whose stored link matches a
 * ban, and those linked to a Meetup account that was matched on a name in the
 * group or on a join request and is not there any more (`goneOnName`: the
 * bans, by Meetup id). A link says who somebody is, not that they are there.
 */
function serverPeople(
  index: BanIndex,
  sightings: readonly BanSighting[],
  held: readonly BanHit[],
  links: readonly StoredLink[],
  goneOnName: ReadonlyMap<string, ReadonlySet<number>>,
): { people: Map<string, ServerPerson>; linked: number } {
  const people = new Map<string, ServerPerson>();
  const personOf = (id: string): ServerPerson => {
    const discordId = id.trim();
    const known = people.get(discordId);
    if (known !== undefined) {
      return known;
    }
    const person: ServerPerson = {
      discordId,
      meetupIds: new Set(),
      nameBans: new Set(),
      alerted: false,
    };
    people.set(discordId, person);
    return person;
  };
  [...index.byDiscordId.keys()].forEach(personOf);

  const seen = [
    ...sightings.map((sighting) => ({
      hit: banHitFromClaim(sighting),
      alerted: !sighting.left,
    })),
    ...held.map((hit) => ({ hit, alerted: false })),
  ].filter(({ hit }) => isDiscordSource(hit.source));
  const known = new Set(seen.map(({ hit }) => hit.subject.discordId?.trim()));
  // The links first: the account linked now is the one an alert should name.
  let linked = 0;
  for (const link of links) {
    const discordId = String(link.discordId).trim();
    const meetupId = link.meetupId ?? undefined;
    const matches = matchSubject(index, { discordId, meetupId }).length > 0;
    const gone = goneOnName.get(String(meetupId ?? '').trim());
    linked += matches ? 1 : 0;
    if (matches || known.has(discordId) || gone !== undefined) {
      const person = personOf(discordId);
      if (meetupId !== undefined) {
        person.meetupIds.add(String(meetupId).trim());
      }
      gone?.forEach((banId) => person.nameBans.add(banId));
    }
  }
  for (const { hit, alerted } of seen) {
    const { discordId, meetupId } = hit.subject;
    if (discordId !== undefined) {
      const person = personOf(discordId);
      person.alerted ||= alerted;
      if (meetupId !== undefined) {
        person.meetupIds.add(meetupId);
      }
      if (hit.match.reason === 'name') {
        person.nameBans.add(hit.match.banId);
      }
    }
  }
  return { people, linked };
}

/**
 * The Meetup accounts matched on a name in the group or on a join request
 * that have left since and are not in the group today, with their bans.
 * Nobody when the group was not read: they may all be in it.
 */
function goneOnNames(
  sightings: readonly BanSighting[],
  rosterIds: ReadonlySet<string>,
): Map<string, Set<number>> {
  const gone = new Map<string, Set<number>>();
  for (const sighting of rosterIds.size === 0 ? [] : sightings) {
    const { source, match, subject } = banHitFromClaim(sighting);
    const { meetupId } = subject;
    if (
      sighting.left &&
      (source === 'roster' || source === 'pending') &&
      match.reason === 'name' &&
      meetupId !== undefined &&
      !rosterIds.has(meetupId)
    ) {
      gone.set(meetupId, (gone.get(meetupId) ?? new Set()).add(match.banId));
    }
  }
  return gone;
}

const serverHit = (
  { discordId }: ServerPerson,
  match: BanMatch,
  meetupId: string | undefined,
): BanHit => ({
  source: 'server-join',
  match,
  subject: { discordId, ...(meetupId === undefined ? {} : { meetupId }) },
});

/** One hit per ban, the first. */
const onePerBan = (hits: readonly BanHit[]): BanHit[] => {
  const byBan = new Map<number, BanHit>();
  hits.forEach((hit) => {
    if (!byBan.has(hit.match.banId)) {
      byBan.set(hit.match.banId, hit);
    }
  });
  return [...byBan.values()];
};

/** What someone found in the server matches now by every id known of them. */
function serverIdMatches(index: BanIndex, person: ServerPerson): BanHit[] {
  const { discordId, meetupIds } = person;
  const ids = meetupIds.size === 0 ? [undefined] : [...meetupIds];
  return onePerBan(
    ids.flatMap((meetupId) =>
      matchSubject(index, { discordId, meetupId }).map((match) =>
        serverHit(person, match, meetupId),
      ),
    ),
  );
}

/**
 * And, for the bans that list none of those ids, on a name: the bans they
 * were matched with that way before, if what they are called now is still
 * close to one of the ban's names.
 */
function serverNameMatches(
  index: BanIndex,
  person: ServerPerson,
  nameOf: NameOf,
): BanHit[] {
  const byId = new Set(
    serverIdMatches(index, person).map(({ match }) => match.banId),
  );
  return onePerBan(
    [...person.meetupIds].flatMap((meetupId) =>
      matchSubject(index, { name: nameOf(person.discordId, meetupId) })
        .filter(({ banId }) => person.nameBans.has(banId) && !byId.has(banId))
        .map((match) => serverHit(person, match, meetupId)),
    ),
  );
}

/** What this run learned, to check the hits held from earlier runs with. */
interface RunKnowledge {
  index: BanIndex;
  /** The bans of this run's list. */
  bans: ReadonlySet<number>;
  /** banHitPersonId of all found today: reported as today's, not as held. */
  today: ReadonlySet<string>;
  nameOf: NameOf;
  /**
   * Everyone in the group, or on its roster with a status that is not known;
   * empty when the roster was not read.
   */
  rosterIds: ReadonlySet<string>;
  /** Of those, the ones whose status is not known. */
  unknownIds: ReadonlySet<string>;
  /** Members whose upcoming RSVPs were all read. */
  rsvpsRead: ReadonlySet<string>;
  /** Whether a join request that matched on this is not waiting any more. */
  answered: (meetupId: string, reason: BanHitReason) => boolean;
  /** Who Discord says is not in the server. */
  absent: ReadonlySet<string>;
}

/** Whether what a held hit saw, and nothing found today does, has ended. */
function hasEnded(hit: BanHit, known: RunKnowledge): boolean {
  const { meetupId, discordId } = hit.subject;
  if (isDiscordSource(hit.source)) {
    return discordId !== undefined && known.absent.has(discordId);
  }
  if (meetupId === undefined) {
    return false;
  }
  const { rosterIds, rsvpsRead } = known;
  const roster = rosterIds.size > 0;
  switch (hit.source) {
    case 'roster':
      return roster;
    case 'rsvp':
      return rsvpsRead.has(meetupId) || (roster && !rosterIds.has(meetupId));
    default:
      return known.answered(meetupId, hit.match.reason);
  }
}

/**
 * Whether a held match on a name is about someone who is on the roster with
 * a status that is not known: it waits for a day on which it is.
 */
function standingUnknown(
  { source, subject }: BanHit,
  match: BanMatch,
  { unknownIds }: RunKnowledge,
): boolean {
  return (
    !isDiscordSource(source) &&
    !isCertainReason(match.reason) &&
    unknownIds.has(subject.meetupId ?? '')
  );
}

/**
 * What a held hit matches its ban on now; `none` when nothing any more, and
 * `unknown` for a name match while neither today's reads nor an account link
 * say what the person is called.
 */
function matchNow(
  { match, subject }: BanHit,
  { index, nameOf }: RunKnowledge,
): BanMatch | 'none' | 'unknown' {
  const ofBan = (who: BanSubject): BanMatch | undefined =>
    matchSubject(index, who).find(({ banId }) => banId === match.banId);
  const byId = ofBan({
    meetupId: subject.meetupId,
    discordId: subject.discordId,
  });
  if (byId !== undefined) {
    return byId;
  }
  if (
    isCertainReason(match.reason) ||
    !index.names.some(({ banId }) => banId === match.banId)
  ) {
    return 'none';
  }
  const { discordId, meetupId } = subject;
  const name = meetupId === undefined ? undefined : nameOf(discordId, meetupId);
  return name === undefined ? 'unknown' : (ofBan({ name }) ?? 'none');
}

/**
 * Checks the hits held from earlier runs against today: which to post, with
 * the day they were seen because today's reads do not have them, and which
 * to drop because the ban no longer lists what they matched on or because
 * the person is no longer there. A name match that cannot be compared again
 * is neither, nor is one about the group on a day Meetup did not say who is
 * in it: those are `kept`, and wait. A hit on Discord is checked there.
 */
function recheck(
  held: readonly BanHit[],
  known: RunKnowledge,
): { offer: BanHit[]; drop: (BanHitKey & { seenAt: Date })[]; kept: number } {
  const offer: BanHit[] = [];
  let kept = 0;
  const drop: (BanHitKey & { seenAt: Date })[] = [];
  for (const hit of held) {
    const claim = banHitClaim(hit);
    // A ban recorded after this run read the list waits for the next run.
    if (
      claim !== undefined &&
      known.bans.has(claim.banId) &&
      !known.today.has(banHitPersonId(claim))
    ) {
      const match = matchNow(hit, known);
      // A join request matched on an id does not wait for the group: someone
      // whose status is missing gets no other alert (see `asked` in the run).
      const groupUnread =
        known.rosterIds.size === 0 &&
        !isDiscordSource(hit.source) &&
        !(
          hit.source === 'pending' &&
          isCertainReason(hit.match.reason) &&
          known.unknownIds.has(hit.subject.meetupId ?? '')
        );
      const waits =
        typeof match === 'object' && standingUnknown(hit, match, known);
      if (match === 'none' || (!waits && hasEnded(hit, known))) {
        drop.push({ ...claim, seenAt: hit.seenAt ?? new Date() });
      } else if (match === 'unknown' || waits || groupUnread) {
        kept += 1;
      } else {
        offer.push({ ...hit, match });
      }
    }
  }
  return { offer, drop, kept };
}

/**
 * The daily ban watch: the roster the sweep just fetched, the upcoming RSVPs
 * of banned ids, the server's members and pending join requests, against
 * every active ban. A stored account link only says whom to look up in the
 * server: it is never a sighting. It only reports. Off, or with no bans,
 * it reads nothing from Meetup.
 *
 * Meetup's roster also holds people who are not in the group: only those who
 * are count as members. Someone whose status is not known is alerted for an
 * id, since that must never go unseen, and for a name only once it is known.
 * Whoever the roster has as asking to join is compared as a join request. For
 * an id the read of join requests is believed as well, whatever the roster
 * says. A roster on which nobody is known to be in the group counts as not
 * read. Names are compared by buildBanAlertIndex.
 *
 * Every member's id and name are compared on every run. What stops a
 * second alert is the stored hit, not a memory of who was checked: so a
 * member already in the group when the flag goes On is checked, and a ban or
 * name added later is compared with everyone. A hit carries ids, never the
 * name. Someone seen to have left since their alert is alerted again when
 * they are back; a read that failed or is empty never counts as having left.
 *
 * Everything a run finds counts as seen when the run began. So whoever is
 * kicked, or joins, while it works is not taken for somebody who came back,
 * or left, by an answer that is older than that.
 *
 * Hits are stored as soon as they are found and before a cursor moves past
 * them, so what the alert cap or the deadline cuts off is posted by the next
 * run. Id matches are posted as soon as each part is read. Matches on a name
 * wait for the last read, so they never use up the cap before an id match;
 * every read before them has a time limit.
 *
 * What an earlier run left over is checked against today's reads (recheck)
 * and comes after today's id matches: it is dropped when it is no longer so,
 * and says when it was seen when that cannot be told. While Meetup does not
 * say who is in the group it waits, unless it is about Discord. A match on a
 * name is only posted once the name can be compared again, with today's or
 * else with the one stored with the account link.
 *
 * Once `signal` is aborted it reads no more and posts nothing.
 */
export async function runBanWatchDaily(
  deps: BanWatchDailyDeps,
  wholeRoster: readonly MeetupGroupMember[] | undefined,
  signal?: AbortSignal,
): Promise<BanWatchDailyResult> {
  const picturesUntil = Date.now() + BAN_WATCH_PICTURES_MS;
  if (!(await deps.enabled())) {
    return NOTHING;
  }
  const list = await deps.watchList();
  if (list.length === 0) {
    return NOTHING;
  }
  const index = buildBanAlertIndex(list);
  const result: BanWatchDailyResult = { ...NOTHING, bans: list.length };

  // Without the time nothing can be dated, and the database is down anyway.
  const began = await deps.clock();
  const run = banReportRun(undefined, false, began);
  const photosToday = new Map<string, MeetupGroupMember['memberPhoto']>();
  run.picturesUntil = picturesUntil;
  run.photoUrls = (meetupId) => {
    const photo = photosToday.get(meetupId.trim());
    return [photo?.standardUrl, photo?.thumbUrl].filter(
      (url): url is string => typeof url === 'string',
    );
  };
  const names: BanHit[] = [];
  /** Stores what one part found. False when that failed. */
  const store = async (hits: readonly BanHit[]): Promise<boolean> => {
    if (hits.length === 0) {
      return true;
    }
    return attempt(
      'storing hits',
      async () => {
        await deps.store(hits, began);
        return true;
      },
      false,
    );
  };
  /** One failed call to the reporter does not stop the reads after it. */
  const report = (hits: readonly BanHit[]): Promise<unknown> =>
    attempt('a report', () => deps.report(hits, signal, run), undefined);
  /** Posts the id matches now and keeps the rest for the end. */
  const post = async (hits: readonly BanHit[]): Promise<void> => {
    names.push(...hits.filter((hit) => !isCertainReason(hit.match.reason)));
    const certain = hits.filter((hit) => isCertainReason(hit.match.reason));
    if (certain.length > 0 && !signal?.aborted) {
      await report(certain);
    }
  };

  // Alerts that never landed: an earlier run's, or a verify, link or join
  // check's, which nothing would see again.
  const held = await attempt('unposted read', deps.unposted, []);
  // Undefined when it cannot be read: then nobody is taken to have left.
  const sightings = await attempt<readonly BanSighting[] | undefined>(
    'read of past alerts',
    deps.sightings,
    undefined,
  );

  // A roster on which nobody is known to be in the group says nothing about
  // who is. Only the ids of those without a status are still compared.
  const everyone = readRoster(wholeRoster ?? []);
  const usable =
    everyone.size === 0 ||
    [...everyone.values()].some(({ standing }) => standing === 'in');
  const roster = usable ? wholeRoster : undefined;
  const people: ReadonlyMap<string, RosterPerson> = usable
    ? everyone
    : new Map(
        [...everyone].filter(([, { standing }]) => standing === 'unknown'),
      );
  if (!usable) {
    logger.warn(
      `Ban watch: nobody on the roster of ${everyone.size} is known to be in ` +
        `the group (${people.size} of unknown status); it counts as not read`,
    );
  }

  const rosterIds = new Set<string>();
  const unknownIds = new Set<string>();
  const outIds = new Set<string>();
  /** On the roster as asking to join. */
  const askingOnRoster = new Map<string, MeetupGroupMember>();
  let unknownNames = 0;
  /** What Meetup calls people today, by Meetup id. */
  const namesToday = new Map<string, string | null>();
  const bannedOnRoster = new Set<string>();
  const rosterHits: BanHit[] = [];
  /** Matches on the id of someone whose status is not known. */
  const unsureHits: BanHit[] = [];
  for (const [id, { member, standing }] of people) {
    namesToday.set(id, member.name);
    photosToday.set(id, member.memberPhoto);
    if (standing !== 'out') {
      // On a roster that is not used, nobody is taken to be in the group.
      if (usable) {
        rosterIds.add(id);
      }
    } else if (ASKING.has(member.status ?? '')) {
      askingOnRoster.set(id, member);
    } else {
      outIds.add(id);
    }
    if (standing === 'unknown') {
      unknownIds.add(id);
    }
    const matches =
      standing === 'out'
        ? []
        : matchSubject(index, { meetupId: member.id, name: member.name });
    const sure = matches.filter(
      ({ reason }) => standing === 'in' || isCertainReason(reason),
    );
    unknownNames += matches.length - sure.length;
    for (const match of sure) {
      if (match.reason === 'meetup-id') {
        bannedOnRoster.add(member.id);
      }
      (standing === 'in' ? rosterHits : unsureHits).push({
        source: 'roster',
        match,
        subject: { meetupId: member.id },
      });
    }
  }
  if (roster !== undefined) {
    result.people = {
      total: people.size,
      byStatus: countByStatus(people),
      leftOut: outIds.size + askingOnRoster.size,
      unknown: unknownIds.size,
      unknownNames,
    };
  }
  result.roster = rosterHits.length;
  await store([...rosterHits, ...unsureHits]);

  // A member's RSVPs are read through their membership, so only a banned id
  // that is in the group can have any. With no roster, ask about them all.
  const candidates = [
    ...new Set(roster === undefined ? banMeetupIds(list) : bannedOnRoster),
  ];
  const rsvpHits: BanHit[] = [];
  const rsvpsRead = new Set<string>();
  if (candidates.length > 0 && !signal?.aborted) {
    const cursor = await readCursor('RSVP', deps.rsvpCursor);
    const known = new Set(candidates);
    const failing = (
      await attempt('read of RSVP failures', deps.rsvpFailures, [])
    ).filter((id) => known.has(id));
    // Whoever failed last time is asked after everyone else, on places of
    // their own, and has no say in how far the cursor moves.
    const slots = Math.min(failing.length, BAN_WATCH_RSVP_RETRY_SLOTS);
    const turn = lookupWindow(
      candidates.filter((id) => !failing.includes(id)),
      cursor,
      BAN_WATCH_RSVP_LOOKUP_MAX - slots,
    );
    const asked = [
      ...turn,
      ...failing.slice(0, BAN_WATCH_RSVP_LOOKUP_MAX - turn.length),
    ];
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
      read.forEach((id) => rsvpsRead.add(String(id).trim()));
      if (read.length === asked.length) {
        result.rsvpRead = 'ok';
      } else {
        result.rsvpRead = read.length === 0 ? 'failed' : 'partial';
      }
      for (const rsvp of rsvps) {
        for (const match of matchSubject(index, { meetupId: rsvp.memberId })) {
          rsvpHits.push({
            source: 'rsvp',
            match,
            subject: { meetupId: rsvp.memberId },
            eventId: rsvp.eventId,
          });
          result.rsvp += 1;
        }
      }
      // Move on past everyone reached, once their hits are stored. Not on a
      // cancelled run, which may have been cut short.
      if (!signal?.aborted && (await store(rsvpHits))) {
        if (read.length + failed.length > 0) {
          await noteFailures(deps, index, { candidates, read, failed });
        }
        const reached = new Set([...read, ...failed]);
        const stop = turn.findIndex((id) => !reached.has(id));
        const done = stop === -1 ? turn : turn.slice(0, stop);
        await moveCursor(
          'RSVP',
          cursor,
          done.at(-1) ?? cursor,
          deps.saveRsvpCursor,
        );
      }
    } catch (error: unknown) {
      result.rsvpRead = 'failed';
      logger.warn(`Ban watch: RSVP read failed: ${errorName(error)}`);
    }
  }
  if (signal?.aborted) {
    return result;
  }
  // Only everyone's first RSVP now. The others wait for the last report, so
  // they take no place from someone the reads below find.
  const laterRsvps = rsvpHits.filter(
    ({ match, subject }, i) =>
      rsvpHits.findIndex(
        (hit) =>
          hit.match.banId === match.banId &&
          hit.subject.meetupId === subject.meetupId,
      ) !== i,
  );
  await post([
    ...rosterHits,
    ...rsvpHits.filter((hit) => !laterRsvps.includes(hit)),
  ]);
  if (signal?.aborted) {
    return result;
  }

  // What a verify or join check may have missed (it was skipped, timed out
  // or failed): whoever is in the server now and is known by an id. Everyone
  // alerted there is asked about too, whatever they matched on, to see who
  // left and who is back, and whoever left the group after an alert on a
  // name. Those whose alert was held back come first, on
  // places of their own: the answer decides whether it still goes out.
  const links = await attempt('account link read', deps.linkedAccounts, []);
  const linkOf = new Map(
    links.map((link) => [String(link.discordId).trim(), link]),
  );
  // Without the group's names a stored one may be out of date and nothing
  // would show it, so it waits for a day on which the group was read.
  const nameOf: NameOf = (discordId, meetupId) => {
    const link =
      rosterIds.size === 0 || discordId === undefined
        ? undefined
        : linkOf.get(discordId.trim());
    const stored =
      String(link?.meetupId ?? '').trim() === meetupId
        ? link?.meetupName
        : undefined;
    return namesToday.get(meetupId) || stored || namesToday.get(meetupId);
  };
  const { people: accounts, linked } = serverPeople(
    index,
    sightings ?? [],
    held,
    links,
    goneOnNames(sightings ?? [], rosterIds),
  );
  result.links = linked;
  if (signal?.aborted) {
    return result;
  }
  const first = [
    ...new Set(
      held
        .filter((hit) => isDiscordSource(hit.source))
        .map((hit) => hit.subject.discordId ?? ''),
    ),
  ]
    .filter(isSnowflake)
    .slice(0, BAN_WATCH_SERVER_HELD_SLOTS);
  const found = new Set<string>();
  const absent = new Set<string>();
  const lookups = [...accounts.keys()].filter(
    (id) => isSnowflake(id) && !first.includes(id),
  );
  /** The cursor may move to here once all server hits are stored. */
  let serverTurn: { from: string | undefined; to: string | undefined } = {
    from: undefined,
    to: undefined,
  };
  if (lookups.length + first.length > 0) {
    const cursor = await readCursor('server', deps.serverCursor);
    const window = lookupWindow(
      lookups,
      cursor,
      BAN_WATCH_SERVER_LOOKUP_MAX - first.length,
    );
    if (window.length < lookups.length) {
      logger.info(
        `Ban watch: server checked for ${window.length} of ${lookups.length} Discord ids this run`,
      );
    }
    try {
      const answer = await deps.inServer([...first, ...window], signal);
      answer.found.forEach((id) => found.add(String(id).trim()));
      answer.absent.forEach((id) => absent.add(String(id).trim()));
      if (answer.failed > 0) {
        logger.warn(
          `Ban watch: ${answer.failed} of ${answer.asked.length} server lookups failed; those ids are asked again on their next turn`,
        );
      }
      serverTurn = {
        from: cursor,
        to: answer.asked.filter((id) => !first.includes(id)).at(-1),
      };
    } catch (error: unknown) {
      logger.warn(`Ban watch: server member read failed: ${errorName(error)}`);
    }
  }
  if (signal?.aborted) {
    return result;
  }
  const leftServer = [...accounts.values()]
    .filter((person) => person.alerted && absent.has(person.discordId))
    .map((person) => person.discordId);
  if (leftServer.length > 0) {
    await attempt(
      'marking who left the server',
      () => deps.markLeft('server', leftServer, began),
      undefined,
    );
  }
  const here = [...accounts.values()].filter(({ discordId }) =>
    found.has(discordId),
  );
  const serverIds = here.flatMap((person) => serverIdMatches(index, person));
  const serverIdsStored = await store(serverIds);
  await post(serverIds);
  if (signal?.aborted) {
    return result;
  }

  // Alerted as in the group and not in it today. The roster may say so. When
  // they are not on it at all that is not proof (the walk ends in an error
  // when it is cut short), so Meetup is asked about them by id as well.
  const notInGroup = [
    ...new Set(
      (rosterIds.size === 0 ? [] : (sightings ?? []))
        .filter((s) => s.source === 'roster' && !s.left)
        .map((s) => banHitFromClaim(s).subject.meetupId)
        .filter((id): id is string => id !== undefined && !rosterIds.has(id)),
    ),
  ];
  const missing = notInGroup.filter((id) => !people.has(id));
  const seenOut = notInGroup.filter((id) => people.has(id));
  const leftGroup = async (): Promise<void> => {
    if (seenOut.length > 0) {
      await deps.markLeft('group', seenOut, began);
    }
    if (missing.length > 0) {
      const gone = new Set(
        await within(BAN_WATCH_PENDING_MS, deps.goneFromGroup(missing)),
      );
      const left = missing.filter((id) => gone.has(id));
      if (left.length > 0) {
        await deps.markLeft('group', left, began);
      }
    }
  };
  // Whether Meetup shows pending requests to the bot is not known. A refused
  // or empty read is expected and stays quiet: one info line, never an alert.
  const readPending = async (): Promise<
    readonly MeetupGroupMember[] | undefined
  > => {
    try {
      return await walkWithin(BAN_WATCH_PENDING_MS, signal, deps.fetchPending);
    } catch (error: unknown) {
      logger.info(`Ban watch: pending read gave up: ${errorName(error)}`);
      return undefined;
    }
  };
  // Together, so the two share one time limit.
  const [pending] = await Promise.all([
    readPending(),
    attempt('checking who left the group', leftGroup, undefined),
  ]);
  if (signal?.aborted) {
    return result;
  }
  // Should Meetup ignore the status filter and answer with the whole roster,
  // that says nothing about who asks to join: then only people who are not on
  // it, or are on it as asking, count as waiting. Otherwise everyone does who
  // is not in the group, so nobody is reported twice.
  const pendingIds = new Set(
    (pending ?? []).map((member) => String(member.id).trim()),
  );
  const inGroup = [...people].filter(([, { standing }]) => standing === 'in');
  const expected = (inGroup.length > 0 ? inGroup : [...people]).map(
    ([id]) => id,
  );
  const wholeGroup =
    expected.length > 0 &&
    expected.filter((id) => pendingIds.has(id)).length * 2 >= expected.length;
  const waiting = pending?.filter((member) => {
    const id = String(member.id).trim();
    return (
      !people.has(id) ||
      askingOnRoster.has(id) ||
      (!wholeGroup && people.get(id)?.standing !== 'in')
    );
  });
  // Everyone waiting, when that is known. An empty answer is not: Meetup may
  // answer it to someone who may not see the requests.
  const waitingIds =
    waiting === undefined || waiting.length === 0
      ? undefined
      : new Set([
          ...waiting.map((member) => String(member.id).trim()),
          ...askingOnRoster.keys(),
        ]);
  waiting?.forEach((member) => {
    photosToday.set(String(member.id).trim(), member.memberPhoto);
    if (member.name) {
      namesToday.set(String(member.id).trim(), member.name);
    }
  });
  // Now that every name is read. Only then does the cursor move on: a run that
  // ends before, or cannot store these, asks about the same people again.
  const serverNames = here.flatMap((person) =>
    serverNameMatches(index, person, nameOf),
  );
  result.server = serverIds.length + serverNames.length;
  if ((await store(serverNames)) && serverIdsStored && !signal?.aborted) {
    await moveCursor(
      'server',
      serverTurn.from,
      serverTurn.to,
      deps.saveServerCursor,
    );
  }
  await post(serverNames);
  // Whether a request is gone: accepted, or declined or withdrawn. A missing
  // status says neither. Out of the group on the roster is enough, unless the
  // read of join requests has them. So a day without that read can bring one
  // alert again; were it left open, a later request could go unseen for good.
  const isAnswered: RunKnowledge['answered'] = (id, reason) => {
    if (unknownIds.has(id)) {
      return false;
    }
    if (outIds.has(id)) {
      return !isCertainReason(reason) || waitingIds?.has(id) !== true;
    }
    return (
      rosterIds.has(id) || (waitingIds !== undefined && !waitingIds.has(id))
    );
  };
  /** Whether the read of join requests can speak for people on the roster. */
  const pendingUsable = pending !== undefined && !wholeGroup;
  // A new one alerts again. That is by person, not by alert: nobody is marked
  // while any of their open alerts still stands.
  const openRequests = (sightings ?? [])
    .filter((s) => s.source === 'pending' && !s.left)
    .map((s) => ({ id: banHitFromClaim(s).subject.meetupId, of: s.reason }));
  const stillOpen = new Set(
    openRequests
      .filter(({ id, of }) => id === undefined || !isAnswered(id, of))
      .map(({ id }) => id),
  );
  const answered = openRequests
    .map(({ id }) => id)
    .filter((id) => !stillOpen.has(id));
  if (answered.length > 0) {
    await attempt(
      'marking join requests that are gone',
      () => deps.markLeft('pending', [...new Set(answered)], began),
      undefined,
    );
  }
  const pendingHits: BanHit[] = [];
  if (waiting === undefined) {
    result.pendingRead = 'unavailable';
  } else if (waiting.length === 0) {
    result.pendingRead = 'empty';
  } else {
    result.pendingRead = 'ok';
  }
  const asking = new Map([
    ...askingOnRoster,
    ...(waiting ?? []).map(
      (member) => [String(member.id).trim(), member] as const,
    ),
  ]);
  for (const member of asking.values()) {
    // For a name the roster is believed about someone who is on it.
    const id = String(member.id).trim();
    const byIdOnly = people.has(id) && !askingOnRoster.has(id);
    const matches = matchSubject(index, {
      meetupId: member.id,
      name: member.name,
    }).filter(({ reason }) => !byIdOnly || isCertainReason(reason));
    for (const match of matches) {
      pendingHits.push({
        source: 'pending',
        match,
        subject: { meetupId: member.id },
      });
      result.pending += 1;
    }
  }
  await store(pendingHits);
  await post(pendingHits);

  // Someone without a status may be in the group or still be asking to join.
  // When they ask, or that was alerted or waits to be, that is the one alert.
  const personOf = ({ match, subject }: BanHit): string =>
    `${match.banId}|${String(subject.meetupId).trim()}`;
  const asked = new Set(
    [
      ...pendingHits,
      ...(sightings ?? []).filter(({ left }) => !left).map(banHitFromClaim),
      ...held,
    ]
      .filter(
        ({ source, match }) =>
          source === 'pending' && isCertainReason(match.reason),
      )
      .map(personOf),
  );
  const asMembers = unsureHits.filter((hit) => !asked.has(personOf(hit)));
  const notNeeded = unsureHits
    .filter((hit) => asked.has(personOf(hit)))
    .map((hit) => banHitClaim(hit))
    .filter((claim) => claim !== undefined)
    .map((claim) => ({ ...claim, seenAt: began }));
  result.roster += asMembers.length;
  if (notNeeded.length > 0) {
    await attempt(
      'dropping hits of join requests',
      () => deps.settle(notNeeded),
      undefined,
    );
  }
  await post(asMembers);

  if (signal?.aborted) {
    return result;
  }

  // Everything is read: what earlier runs left over can be checked now.
  const today = new Set<string>();
  for (const hit of [
    ...rosterHits,
    ...unsureHits,
    ...rsvpHits,
    ...serverIds,
    ...serverNames,
    ...pendingHits,
  ]) {
    const claim = banHitClaim(hit);
    if (claim !== undefined) {
      today.add(banHitPersonId(claim));
    }
  }
  const { offer, drop, kept } = recheck(held, {
    index,
    bans: new Set(list.map((ban) => ban.banId)),
    today,
    nameOf,
    rosterIds,
    unknownIds,
    rsvpsRead,
    // One that was never posted is not dropped on the roster's word alone.
    answered: (id, reason) =>
      isAnswered(id, reason) &&
      (pendingUsable || !outIds.has(id) || !isCertainReason(reason)),
    absent,
  });
  result.retried = offer.length;
  result.dropped = drop.length;
  result.kept = kept;
  if (drop.length > 0) {
    await attempt('dropping old hits', () => deps.settle(drop), undefined);
  }

  // Last those, the matches on a name and everyone's other RSVPs, with what
  // is left of the cap, and the one summary of what did not fit. The reporter
  // puts ids first.
  run.last = true;
  const rest = [...names, ...offer, ...laterRsvps];
  if (rest.length + run.overCap > 0 && !signal?.aborted) {
    await report(rest);
  }
  return result;
}

/** The roster in counts, for the log. */
function rosterLine(people: RosterCounts | undefined): string {
  if (people === undefined) {
    return 'roster not read';
  }
  const byStatus = Object.entries(people.byStatus)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${status} ${count}`)
    .join(', ');
  return (
    `roster of ${people.total}${byStatus === '' ? '' : ` (${byStatus})`}, ` +
    `${people.leftOut} not members left out, ` +
    `${people.unknown} of unknown status ` +
    `with ${people.unknownNames} name matches not alerted`
  );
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
          `${outcome.retried} retried, ${outcome.dropped} dropped, ` +
          `rsvpRead=${outcome.rsvpRead}, pendingRead=${outcome.pendingRead}, ` +
          `${outcome.kept} kept waiting; ${rosterLine(outcome.people)}`,
      );
    }
  } catch (error: unknown) {
    logger.warn(`Ban watch failed: ${errorName(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Meetup answered, and left the member it was asked about out. */
class NotInAnswer extends Error {
  override name = 'NotInAnswer';
}

/** Nobody's RSVPs can be asked for: the read failed, not any one member's. */
class NoOrganizerToken extends Error {
  override name = 'NoOrganizerToken';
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
    clock: async () => (await PostgresBanRepository.instance()).clock(),
    upcomingRsvpsOf: async (memberIds, now, signal) => {
      const rsvps: { eventId: string; memberId: string }[] = [];
      const read: string[] = [];
      const failed: string[] = [];
      const until = Date.now() + BAN_WATCH_RSVP_WALK_MS;
      const token = await within(
        MEMBER_READ_MS,
        getOrganizerAccessToken({ client }),
      );
      if (!token) {
        throw new NoOrganizerToken();
      }
      const meetup = new GqlMeetupClient(token, {
        timeoutMs: MEETUP_REQUEST_MS,
      });
      for (const memberId of memberIds) {
        if (signal?.aborted || Date.now() >= until) {
          break;
        }
        try {
          // One member at a time: a handful of ids, and never a burst.
          // Quiet: these are banned members' ids, which stay out of the logs.
          // eslint-disable-next-line no-await-in-loop
          const events = await walkWithin(MEMBER_READ_MS, signal, (stop) =>
            meetup.getMemberRsvpEvents(
              memberId,
              Configuration.meetup.groupId,
              { rsvpStatus: ['YES', 'WAITLIST'], eventStatus: ['UPCOMING'] },
              { quiet: true, maxPages: BAN_WATCH_RSVP_PAGE_MAX, signal: stop },
            ),
          );
          if (events === undefined) {
            // An answer without the member is not "no RSVPs".
            throw new NotInAnswer();
          }
          for (const event of events) {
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
    rsvpFailures: async () =>
      (await PostgresBanRepository.instance()).rsvpFailures(),
    sightings: async () => (await PostgresBanRepository.instance()).sightings(),
    markLeft: async (place, ids, before) =>
      (await PostgresBanRepository.instance()).markLeft(place, ids, before),
    goneFromGroup: async (memberIds) => {
      const token = await getOrganizerAccessToken({ client });
      if (!token) {
        throw new NoOrganizerToken();
      }
      const standing = await new GqlMeetupClient(token, {
        timeoutMs: MEETUP_REQUEST_MS,
      }).getGroupMembershipsByIds([...memberIds]);
      return [...standing]
        .filter(([, { status }]) => standingOf(status) === 'out')
        .map(([id]) => id);
    },
    linkedAccounts: async () =>
      (await (await ApplicationMemberRepository()).listAll()).map((row) => ({
        discordId: row.discordUserId,
        meetupId: row.meetupId,
        meetupName: row.meetupName,
      })),
    inServer: async (discordIds, signal) => {
      const found: string[] = [];
      const absent: string[] = [];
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
          (present ? found : absent).push(discordId);
        } catch {
          // This id only. The caller logs how many.
          failed += 1;
        }
      }
      return { found, absent, asked, failed };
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
            PENDING_MEMBERSHIP_STATUSES,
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
    settle: async (hits) =>
      (await PostgresBanRepository.instance()).settleHits(hits),
    unposted: async () =>
      (
        await (
          await PostgresBanRepository.instance()
        ).unpostedHits(BAN_WATCH_RETRY_MAX)
      ).map(banHitFromClaim),
    store: (hits, seenAt) =>
      storeBanHits(
        {
          enabled: banWatchEnabled,
          storeHits: async (claims) =>
            (await PostgresBanRepository.instance()).storeHits(claims),
        },
        hits,
        seenAt,
      ),
    report: (hits, signal, run) =>
      reportBanHits(
        productionBanAlertDeps(client),
        hits,
        undefined,
        signal,
        run,
      ),
    now: () => new Date(),
  };
}
