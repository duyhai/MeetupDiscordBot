import { Client } from 'discord.js';
import { Logger } from 'tslog';

import Configuration from '../../../configuration.js';
import { PUBLIC_APP_ORIGIN } from '../../../constants.js';
import {
  banAlertPicture,
  defaultBanPhotoDeps,
} from '../../alertPhotos/banPhotos.js';
import { PictureTime, withinPictureTime } from '../../alertPhotos/time.js';
import { LogEntry, LogPicture, logAlert } from '../../helpers/discordLogger.js';
import {
  discordProfileUrl,
  meetupProfileUrl,
} from '../../helpers/identity/names.js';
import { banRecordPath } from '../../reports/dashboardPaths.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { PostgresFeatureFlagRepository } from '../../repositories/postgresFeatureFlagRepository.js';
import { BANNED_TAB_URL } from '../service.js';
import {
  BanHitClaim,
  banHitId,
  BanHitKey,
  banHitPersonId,
  BanHitReason,
  BanHitSource,
  isCertainReason,
  isDiscordSource,
} from '../types.js';
import { BanMatch, BanMatchReason, BanSubject } from './match.js';

const logger = new Logger({ name: 'banWatch' });

/** One sighting of someone who matches a ban record. */
export interface BanHit {
  match: BanMatch;
  source: BanHitSource;
  subject: BanSubject;
  /** The Meetup event, for an RSVP. */
  eventId?: string;
  /**
   * Set on a hit held from an earlier run that this run could not check
   * again: when it was last seen. The alert then says so.
   */
  seenAt?: Date;
}

/** What an alert may be about: never a name alone, since many share one. */
export type BanAlertReason = Exclude<BanMatchReason, 'name'>;

/** A hit an alert can be written for. */
export type BanAlertHit = BanHit & { match: { reason: BanAlertReason } };

/** Not one that an earlier version stored for a name. */
const isAlertHit = (hit: BanHit): hit is BanAlertHit =>
  hit.match.reason !== 'name';

export interface BanAlertDeps {
  /** Whether the stored ban-watch stage is anything but Off. */
  enabled: () => Promise<boolean>;
  /**
   * Which of these were already alerted, as banHitId: the same sighting, or
   * the same Discord account by another check (see banHitPersonId). An alert
   * for a name does not count for an id match, nor does one from before the
   * person left.
   */
  posted: (
    keys: readonly (BanHitKey & { reason?: BanHitReason; seenAt?: Date })[],
  ) => Promise<readonly string[]>;
  /**
   * A token when this caller should post now, undefined otherwise (see the
   * repository's claimHit). The token goes back with markPosted or release.
   */
  claimHit: (hit: BanHitClaim) => Promise<string | undefined>;
  /** The alert landed. */
  markPosted: (key: BanHitKey, token: string) => Promise<void>;
  /** The alert did not land: the next run may take it. */
  release: (key: BanHitKey, token: string) => Promise<void>;
  /** Whether the post landed. The picture, if any, goes under the text. */
  post: (entry: LogEntry, picture?: LogPicture) => Promise<boolean>;
  /**
   * The picture for one alert, when given; undefined when there is none.
   * `photoUrls` are the person's Meetup photo addresses this run knows. It is
   * given up on once its time is over, and the text is posted without it.
   */
  picture?: (
    hit: BanHit,
    photoUrls: readonly string[],
    time: PictureTime,
  ) => Promise<LogPicture | undefined>;
  /**
   * Asked right before each post, when given: whether what the hit was found
   * on is still so. No: it is not posted, and may be claimed again.
   */
  stands?: (hit: BanHit) => Promise<boolean>;
}

/** New alerts one call posts; the rest wait for the next run. */
export const BAN_ALERT_CAP = 10;
/** Of those, the most that may be for one person's RSVPs to one ban. */
export const BAN_RSVP_ALERTS_PER_PERSON = 3;
/** How long an alert's text waits for its picture. */
export const BAN_PICTURE_MS = 3000;
/** The same for all alerts of one run together. */
export const BAN_PICTURES_RUN_MS = 10_000;

/**
 * What several calls of one run share, so that they are held to one cap
 * and post one summary between them.
 */
export interface BanReportRun {
  readonly cap: number;
  /** Alerts tried so far, landed or not. */
  tried: number;
  /** Hits left for a later run so far. */
  overCap: number;
  /** Whether each person offered so far (banHitPersonId) was an id match. */
  readonly seen: Map<string, boolean>;
  /** RSVP alerts tried so far, per ban and person. */
  readonly rsvps: Map<string, number>;
  /** Set before the last call: that one posts the summary. */
  last: boolean;
  /** When what the run reports was seen, but for hits with their own time. */
  readonly seenAt?: Date;
  /** Time its alerts have waited for pictures so far. */
  pictureMs: number;
  /** No picture is made after this (epoch ms). */
  picturesUntil?: number;
  /**
   * Where Meetup says a member's current photo is, best first. Kept here, in
   * memory, and never on a hit: hits are stored.
   */
  photoUrls?: (meetupId: string) => readonly string[];
}

export function banReportRun(
  cap = BAN_ALERT_CAP,
  last = true,
  seenAt?: Date,
): BanReportRun {
  return {
    seenAt,
    cap,
    tried: 0,
    overCap: 0,
    seen: new Map(),
    rsvps: new Map(),
    last,
    pictureMs: 0,
  };
}
/** Waits between the tries at marking a hit posted once its alert landed. */
const MARK_WAITS_MS = [250, 1000, 3000] as const;
export const BAN_MARK_TRIES = MARK_WAITS_MS.length + 1;

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const DISCORD_ID = /^[0-9]{17,20}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const TITLES: Record<BanAlertReason, string> = {
  'meetup-id': 'URGENT: possible banned member',
  'discord-id': 'URGENT: possible banned member',
  // banHitEntry adds the ban record's number.
  picture: 'Check: looks like the picture on ban record',
};

const MATCHED_ON: Record<BanAlertReason, string> = {
  'meetup-id': 'Meetup id',
  'discord-id': 'Discord id',
  picture: 'Profile picture',
};

const SEEN: Record<BanHitSource, string> = {
  roster: 'is in the Meetup group.',
  rsvp: 'has an RSVP for an upcoming event.',
  pending: 'has asked to join the Meetup group.',
  verify: 'tried to verify with a Meetup account.',
  link: 'linked a Meetup account.',
  'server-join': 'is in the Discord server.',
  picture: 'is in the Meetup group.',
};

/** The same for a hit that is only known from before (BanHit.seenAt). */
const WAS_SEEN: Record<BanHitSource, string> = {
  roster: 'was in the Meetup group',
  rsvp: 'had an RSVP for an upcoming event',
  pending: 'had asked to join the Meetup group',
  verify: 'tried to verify with a Meetup account',
  link: 'linked a Meetup account',
  'server-join': 'was in the Discord server',
  picture: 'was in the Meetup group',
};
const HELD_BACK = 'This alert was held back until now.';
const NOT_CHECKED = `${HELD_BACK} The bot could not check whether it is still so.`;
/** Something that happened, where the others may have ended since. */
const EVENTS: ReadonlySet<BanHitSource> = new Set(['verify', 'link']);

/** `23 December 2026 (UTC)`. */
function utcDay(at: Date): string {
  const day = at.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `${day} (UTC)`;
}

const NO_ACTION = 'The bot has taken no action. A person decides.';
const MAY_BE_COMMON =
  'may just be a common one that many people use, and it does not say who ' +
  'they are.';
const looksTheSame = (banId: number): string =>
  'Their Meetup profile picture looks like the same picture as the photo on ' +
  `ban record ${banId}. Please compare them yourself. It ${MAY_BE_COMMON}`;

/** The one message for the hits a run left over. */
function overCapEntry(count: number, pictures: boolean): LogEntry {
  const end = `${BANNED_TAB_URL}\n${NO_ACTION}`;
  return pictures
    ? {
        title: 'Picture check: more look-alikes than usual',
        description:
          `${count} more profile pictures that look like the photo on a ban ` +
          'record were not posted this time. They are posted on the next ' +
          `runs. Each ${MAY_BE_COMMON}\n${end}`,
      }
    : {
        title: 'Ban watch: more hits than usual',
        description:
          `${count} more possible matches were not posted this time. ` +
          `They are posted on the next runs.\n${end}`,
      };
}

/** The subject's ids, only when they are plain digits (never free text). */
function idsOf(subject: BanSubject): { meetup?: string; discord?: string } {
  return {
    meetup:
      subject.meetupId !== undefined && MEETUP_ID.test(subject.meetupId)
        ? subject.meetupId
        : undefined,
    discord:
      subject.discordId !== undefined && DISCORD_ID.test(subject.discordId)
        ? subject.discordId
        : undefined,
  };
}

/** Which id names the subject in the alert and in its dedupe key. */
function namedBy(hit: BanHit): { kind: 'm' | 'd'; id: string } | undefined {
  const { meetup, discord } = idsOf(hit.subject);
  // Sightings on Discord or the site name the Discord account first.
  if (isDiscordSource(hit.source) && discord !== undefined) {
    return { kind: 'd', id: discord };
  }
  if (meetup !== undefined) {
    return { kind: 'm', id: meetup };
  }
  return discord === undefined ? undefined : { kind: 'd', id: discord };
}

/**
 * The same ban, source and subject (and event, for an RSVP) are one hit.
 * Undefined when the subject has no usable id: nothing to key it on.
 */
export function banHitKey(hit: BanHit): BanHitKey | undefined {
  const named = namedBy(hit);
  if (named === undefined) {
    return undefined;
  }
  const event =
    hit.source === 'rsvp' &&
    hit.eventId !== undefined &&
    EVENT_ID.test(hit.eventId)
      ? `:e:${hit.eventId}`
      : '';
  return {
    banId: hit.match.banId,
    source: hit.source,
    subjectKey: `${named.kind}:${named.id}${event}`,
  };
}

/**
 * The hit as it is stored: its key, what it matched on and the subject's
 * other id, so the same alert can be written again after a failed post.
 * `seenAt` is when it was seen, for a hit that does not carry that itself.
 */
export function banHitClaim(
  hit: BanHit,
  seenAt = hit.seenAt,
): BanHitClaim | undefined {
  const key = banHitKey(hit);
  const named = namedBy(hit);
  if (key === undefined || named === undefined) {
    return undefined;
  }
  const { meetup, discord } = idsOf(hit.subject);
  const otherId = named.kind === 'm' ? discord : meetup;
  return {
    ...key,
    reason: hit.match.reason,
    ...(otherId === undefined ? {} : { otherId }),
    ...(seenAt === undefined ? {} : { seenAt }),
  };
}

const STORED_SUBJECT = /^([md]):([0-9]+)(?::e:(.+))?$/;

/**
 * A stored hit back as a hit: banHitEntry of it is the alert first written,
 * told as past when the claim carries when it was seen.
 */
export function banHitFromClaim(claim: BanHitClaim): BanHit {
  const [, kind, id, eventId] = STORED_SUBJECT.exec(claim.subjectKey) ?? [];
  const subject: BanSubject =
    kind === 'm'
      ? { meetupId: id, discordId: claim.otherId }
      : { discordId: id, meetupId: claim.otherId };
  return {
    match: { banId: claim.banId, reason: claim.reason },
    source: claim.source,
    subject,
    ...(eventId === undefined ? {} : { eventId }),
    ...(claim.seenAt === undefined ? {} : { seenAt: claim.seenAt }),
  };
}

const DIGITS = /^[0-9]{1,20}$/;

/** `[label](url)`; the label is always our own words, never typed text. */
const link = (label: string, url: string): string => `[${label}](${url})`;

/**
 * What to open to compare the person with the ban, one per line: the ban
 * itself, their profiles, the event. Every address is made from a number that
 * was checked to be one. An id that is not known gives no line.
 */
function linksOf(hit: BanHit): string {
  const { meetup, discord } = idsOf(hit.subject);
  const record = banRecordPath(hit.match.banId);
  const meetupUrl = meetup && meetupProfileUrl(meetup);
  const discordUrl = discord && discordProfileUrl(discord);
  const { eventId } = hit;
  return [
    record === undefined
      ? link('Ban list', BANNED_TAB_URL)
      : link(`Ban record #${hit.match.banId}`, `${PUBLIC_APP_ORIGIN}${record}`),
    ...(meetupUrl ? [link('Meetup profile', meetupUrl)] : []),
    ...(discordUrl ? [link('Discord profile', discordUrl)] : []),
    ...(hit.source === 'rsvp' && eventId !== undefined && DIGITS.test(eventId)
      ? [
          link(
            'Meetup event',
            `https://www.meetup.com/${Configuration.meetup.groupUrlName}/events/${eventId}/`,
          ),
        ]
      : []),
  ].join('\n');
}

/**
 * The text of the alert for one hit. Ids, the ban record number and links
 * only: never a name, a reason or notes, and never a mention (ids are plain
 * text). The two photos may go under it (flag `alert-photos`, see
 * alertPhotos/banPhotos.ts), and the same goes for that picture.
 */
export function banHitEntry(hit: BanAlertHit): LogEntry {
  const { meetup, discord } = idsOf(hit.subject);
  const named = namedBy(hit);
  let who = 'Someone';
  if (named?.kind === 'm') {
    who = `Meetup member ${named.id}`;
  } else if (named?.kind === 'd') {
    who = `Discord user ${named.id}`;
  }
  const fields: NonNullable<LogEntry['fields']> = [
    { name: 'Ban record', value: `#${hit.match.banId}`, inline: true },
    { name: 'Matched on', value: MATCHED_ON[hit.match.reason], inline: true },
  ];
  if (named?.kind === 'd' && meetup !== undefined) {
    fields.push({ name: 'Meetup id', value: meetup, inline: true });
  }
  if (named?.kind === 'm' && discord !== undefined) {
    fields.push({ name: 'Discord id', value: discord, inline: true });
  }
  if (
    hit.source === 'rsvp' &&
    hit.eventId !== undefined &&
    EVENT_ID.test(hit.eventId)
  ) {
    fields.push({ name: 'Event', value: hit.eventId, inline: true });
  }
  fields.push({ name: 'Open', value: linksOf(hit) });
  return {
    title:
      hit.match.reason === 'picture'
        ? `${TITLES.picture} ${hit.match.banId}`
        : TITLES[hit.match.reason],
    description: [
      hit.seenAt === undefined
        ? `${who} ${SEEN[hit.source]}`
        : `${who} ${WAS_SEEN[hit.source]} on ${utcDay(hit.seenAt)}.`,
      ...(hit.seenAt === undefined
        ? []
        : [EVENTS.has(hit.source) ? HELD_BACK : NOT_CHECKED]),
      ...(hit.match.reason === 'picture'
        ? [looksTheSame(hit.match.banId)]
        : []),
      NO_ACTION,
    ].join('\n'),
    fields,
  };
}

export interface BanReportCounts {
  posted: number;
  /**
   * Already alerted, held by another run that is posting it, or no longer
   * true when its turn came (see `stands`).
   */
  suppressed: number;
  /** New, and left for a later run by the cap or the per-person limit. */
  overCap: number;
  /** Tried and not landed: a later run posts them. */
  failed: number;
  /** Not tried because the run was cancelled: a later run posts them. */
  stopped: number;
}

async function quietly(
  step: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    logger.warn(
      `Ban watch: ${step} failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
}

/**
 * Marks a landed alert posted, trying again a few times: a hit left unmarked
 * would be posted a second time by a later run.
 */
async function markLanded(
  deps: BanAlertDeps,
  claim: BanHitClaim,
  token: string,
): Promise<void> {
  for (let tried = 0; tried < BAN_MARK_TRIES; tried += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await deps.markPosted(claim, token);
      return;
    } catch (error: unknown) {
      logger.warn(
        `Ban watch: marking a hit posted failed for ban ${claim.banId} ` +
          `(${claim.source}), try ${tried + 1} of ${BAN_MARK_TRIES}: ` +
          `${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    if (tried < MARK_WAITS_MS.length) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, MARK_WAITS_MS[tried]);
      });
    }
  }
}

/** Whose RSVP this is, for the ban it matched. */
const rsvpPerson = (claim: BanHitClaim): string =>
  `${claim.banId}|${claim.subjectKey.split(':e:')[0]}`;

/**
 * The order hits are tried in: id matches, then the rest. Among the id
 * matches, everything but RSVPs and everyone's first RSVP come before
 * anyone's second, and so on.
 */
function inTurn<T extends { claim: BanHitClaim }>(todo: readonly T[]): T[] {
  const rsvps = new Map<string, number>();
  return todo
    .map((item) => {
      let turn = 0;
      if (item.claim.source === 'rsvp') {
        const person = rsvpPerson(item.claim);
        turn = (rsvps.get(person) ?? 0) + 1;
        rsvps.set(person, turn);
      }
      return { item, turn, likeness: !isCertainReason(item.claim.reason) };
    })
    .sort((a, b) => Number(a.likeness) - Number(b.likeness) || a.turn - b.turn)
    .map(({ item }) => item);
}

/**
 * Stores hits as still to be posted, before anything is posted: one the cap
 * leaves over, or a run that stops, is then picked up by the next run.
 * `seenAt`: when they were seen, now without it. Off: nothing is stored.
 */
export async function storeBanHits(
  deps: Pick<BanAlertDeps, 'enabled'> & {
    storeHits: (hits: readonly BanHitClaim[]) => Promise<void>;
  },
  hits: readonly BanHit[],
  seenAt?: Date,
): Promise<void> {
  const claims = hits
    .map((hit) => banHitClaim(hit, seenAt))
    .filter((claim): claim is BanHitClaim => claim !== undefined);
  if (claims.length > 0 && (await deps.enabled())) {
    await deps.storeHits(claims);
  }
}

/**
 * Posts each hit once. Off: nothing is read, claimed or posted. A hit on a
 * name alone (a row of an earlier version) is never posted. A hit is
 * claimed, posted, then marked posted. When the post does not land the claim
 * is released, and a claim whose run died expires, so either way a later run
 * posts it. Only the run holding the claim posts, so two runs at once do not
 * both post. A second alert for one sighting is possible only when a post
 * outlasts its claim's lease; when it lands and every try at marking it
 * fails; or when Discord accepts the post but its reply is lost, so the post
 * counts as failed and a later run sends it again.
 *
 * A Discord account seen by more than one of the verify, link and server
 * checks is one alert per ban (banHitPersonId). An id match is still posted
 * after an alert that an earlier version sent for a name, and someone who left
 * and came back is alerted again. One hit that cannot be claimed (an error)
 * is counted failed and the rest go on.
 *
 * Id matches go first (inTurn). Past `cap` tries, or
 * BAN_RSVP_ALERTS_PER_PERSON for one person's RSVPs, the rest are left
 * unclaimed for the next run and one summary is posted; it counts only hits
 * that were never alerted. `run` lets several calls share the cap and the
 * summary; it replaces `cap`.
 *
 * An alert waits for its picture for BAN_PICTURE_MS at most, and goes out
 * without it when there is none: no claim, mark or release depends on it.
 *
 * `signal` is checked before each claim and again before each post. Once it
 * is aborted nothing more is posted, the summary included, and a claim just
 * taken is released for the next run. A post already under way is finished
 * and marked.
 */
export async function reportBanHits(
  deps: BanAlertDeps,
  offered: readonly BanHit[],
  cap = BAN_ALERT_CAP,
  signal?: AbortSignal,
  run: BanReportRun = banReportRun(cap),
): Promise<BanReportCounts> {
  const counts: BanReportCounts = {
    posted: 0,
    suppressed: 0,
    overCap: 0,
    failed: 0,
    stopped: 0,
  };
  const hits = offered.filter(isAlertHit);
  const summaryDue = (): boolean => run.last && run.overCap > 0;
  if ((hits.length === 0 && !summaryDue()) || !(await deps.enabled())) {
    return counts;
  }
  const todo: { hit: BanAlertHit; claim: BanHitClaim }[] = [];
  // Id matches first: of two for one person, the surer is the one kept.
  const surestFirst = [
    ...hits.filter((hit) => isCertainReason(hit.match.reason)),
    ...hits.filter((hit) => !isCertainReason(hit.match.reason)),
  ];
  for (const hit of surestFirst) {
    const claim = banHitClaim(hit, hit.seenAt ?? run.seenAt);
    const certain = isCertainReason(hit.match.reason);
    if (claim === undefined) {
      logger.warn(
        `Ban watch: a ${hit.source} hit on ban ${hit.match.banId} had no usable id`,
      );
    } else if (
      run.seen.has(banHitPersonId(claim)) &&
      (run.seen.get(banHitPersonId(claim)) || !certain)
    ) {
      counts.suppressed += 1;
    } else {
      run.seen.set(banHitPersonId(claim), certain);
      todo.push({ hit, claim });
    }
  }
  if (signal?.aborted) {
    counts.stopped = todo.length;
    return counts;
  }
  // One read, so a standing hit costs no write and never counts as new.
  // Should it fail, the claim below still stops a second alert.
  let alerted = new Set<string>();
  if (todo.length > 0) {
    await quietly('the read of posted hits', async () => {
      alerted = new Set(await deps.posted(todo.map(({ claim }) => claim)));
    });
  }
  const fresh = todo.filter(({ claim }) => !alerted.has(banHitId(claim)));
  counts.suppressed += todo.length - fresh.length;

  /** The alert's picture, within what the run has left for pictures. */
  const pictureOf = async (hit: BanHit): Promise<LogPicture | undefined> => {
    const { picture } = deps;
    if (picture === undefined) {
      return undefined;
    }
    const startedAt = Date.now();
    const urls = run.photoUrls?.(hit.subject.meetupId ?? '') ?? [];
    const made = await withinPictureTime(
      Math.min(
        BAN_PICTURE_MS,
        BAN_PICTURES_RUN_MS - run.pictureMs,
        (run.picturesUntil ?? Infinity) - startedAt,
      ),
      (time) => picture(hit, urls, time),
    );
    run.pictureMs += Date.now() - startedAt;
    return made;
  };

  /** One hit: claim, post unless cancelled, then mark or release. */
  const attempt = async (
    hit: BanAlertHit,
    claim: BanHitClaim,
  ): Promise<void> => {
    let token: string | undefined;
    try {
      token = await deps.claimHit(claim);
    } catch (error: unknown) {
      run.tried += 1;
      counts.failed += 1;
      logger.warn(
        `Ban watch: claim failed for ban ${claim.banId} (${claim.source}): ` +
          `${error instanceof Error ? error.name : 'Error'}`,
      );
      return;
    }
    if (token === undefined) {
      counts.suppressed += 1;
      return;
    }
    const held = token;
    run.tried += 1;
    if (claim.source === 'rsvp') {
      const person = rsvpPerson(claim);
      run.rsvps.set(person, (run.rsvps.get(person) ?? 0) + 1);
    }
    // Before `stands`, which stays the last thing asked before the post.
    const picture = signal?.aborted ? undefined : await pictureOf(hit);
    if (signal?.aborted) {
      counts.stopped += 1;
      await quietly('releasing a hit', () => deps.release(claim, held));
      return;
    }
    let landed = false;
    let stands = true;
    await quietly('an alert post', async () => {
      stands = (await deps.stands?.(hit)) ?? true;
      landed =
        stands &&
        (await (picture === undefined
          ? deps.post(banHitEntry(hit))
          : deps.post(banHitEntry(hit), picture)));
    });
    if (!stands) {
      counts.suppressed += 1;
      await quietly('releasing a hit', () => deps.release(claim, held));
    } else if (landed) {
      counts.posted += 1;
      await markLanded(deps, claim, held);
    } else {
      counts.failed += 1;
      logger.warn(
        `Ban watch: alert not posted for ban ${claim.banId} (${claim.source}); a later run posts it`,
      );
      await quietly('releasing a hit', () => deps.release(claim, held));
    }
  };

  for (const { hit, claim } of inTurn(fresh)) {
    if (signal?.aborted) {
      counts.stopped += 1;
    } else if (
      run.tried >= run.cap ||
      (claim.source === 'rsvp' &&
        (run.rsvps.get(rsvpPerson(claim)) ?? 0) >= BAN_RSVP_ALERTS_PER_PERSON)
    ) {
      counts.overCap += 1;
      run.overCap += 1;
    } else {
      // One at a time, in order: the cap counts what was tried before.
      // eslint-disable-next-line no-await-in-loop
      await attempt(hit, claim);
    }
  }
  if (summaryDue() && !signal?.aborted) {
    await quietly('the summary post', () =>
      // The picture check's hits are never in one run with the ban watch's.
      deps.post(
        overCapEntry(
          run.overCap,
          hits.length > 0 && hits.every((hit) => hit.source === 'picture'),
        ),
      ),
    );
  }
  return counts;
}

/**
 * Whether the ban watch runs at all: the stored stage of the `ban-watch`
 * flag is anything but Off. No database configured means Off.
 */
export async function banWatchEnabled(): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    return false;
  }
  const flags = await PostgresFeatureFlagRepository.instance();
  return (await flags.get('ban-watch')).stage !== 'off';
}

/** Production wiring: the stored flag, the hit table, the bot alerts channel. */
export function productionBanAlertDeps(client: Client): BanAlertDeps {
  const repo = () => PostgresBanRepository.instance();
  const photos = defaultBanPhotoDeps(client);
  return {
    enabled: banWatchEnabled,
    posted: async (keys) => (await repo()).postedHits(keys),
    claimHit: async (hit) => (await repo()).claimHit(hit),
    markPosted: async (key, token) => (await repo()).markHitPosted(key, token),
    release: async (key, token) => (await repo()).releaseHit(key, token),
    // logAlert parses no mentions and sends no content: nobody is pinged.
    post: (entry, picture) => {
      return picture === undefined
        ? logAlert(client, entry)
        : logAlert(client, entry, { pictures: [picture] });
    },
    picture: ({ match, subject }, photoUrls, time) => {
      const { meetup, discord } = idsOf(subject);
      const ids = { meetupId: meetup, discordId: discord };
      return banAlertPicture(photos, match.banId, ids, photoUrls, time);
    },
  };
}
