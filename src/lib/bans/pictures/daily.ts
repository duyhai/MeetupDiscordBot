import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { fetchBytesCappedOutcome } from '../../../util/boundedFetch.js';
import { readRoster } from '../../client/meetup/groupRoster.js';
import { MeetupGroupMember } from '../../client/meetup/types.js';
import { PostgresFeatureFlagRepository } from '../../repositories/postgresFeatureFlagRepository.js';
import { PostgresPictureHashRepository } from '../../repositories/postgresPictureHashRepository.js';
import { isBanPhotoSourceUrl } from '../photoFill.js';
import {
  BanHit,
  BanReportCounts,
  banReportRun,
  productionBanAlertDeps,
  reportBanHits,
} from '../watch/alert.js';
import {
  hashPicture,
  isSamePicture,
  PICTURE_MAX_BYTES,
  PictureHashResult,
} from './pictureHash.js';
import { BanPhotoVersion } from './types.js';

const logger = new Logger({ name: 'reusedPicture' });

/** Members whose picture one run downloads; the rest wait for the next days. */
export const PICTURE_RUN_MAX = 500;
/** No new download is started after this long; the comparison still runs. */
export const PICTURE_BUDGET_MS = 4 * 60_000;
/** The whole check gives up after this long. */
export const PICTURE_DEADLINE_MS = 5 * 60_000;
/** One download. */
export const PICTURE_FETCH_TIMEOUT_MS = 5_000;
/** The flag is read again after this many pictures. */
export const PICTURE_FLAG_EVERY = 25;
/** Ban photos one run hashes. */
export const PICTURE_BAN_MAX = 200;
/**
 * One ban photo that matches more members than this is a picture many people
 * have (a logo, a stock picture, a default one), and says nothing about any
 * of them: counted, not alerted.
 */
export const PICTURE_SHARED_MAX = 5;

const MEMBER_ID = /^[1-9][0-9]{0,19}$/;
const PHOTO_ID_MAX = 100;

/** 'off': it was set before, so there may be hashes left to empty. */
export type ReusedPictureStage = 'on' | 'off' | 'never';

export interface ReusedPictureDeps {
  /** The stored reused-picture flag: any stage but Off is 'on'. */
  stage: () => Promise<ReusedPictureStage>;
  hashes: () => Promise<
    Pick<
      PostgresPictureHashRepository,
      | 'purgeBanHashes'
      | 'bansToHash'
      | 'banPhoto'
      | 'putBanHash'
      | 'banHashes'
      | 'photoStands'
      | 'memberHashes'
      | 'putMemberHash'
      | 'deleteMemberHashes'
      | 'clearMemberHashes'
      | 'clearHashes'
      | 'cursor'
      | 'setCursor'
    >
  >;
  /** The body, 'too-large' over PICTURE_MAX_BYTES, null when it failed. */
  fetchBytes: (url: string) => Promise<Buffer | 'too-large' | null>;
  hash: (bytes: Buffer) => Promise<PictureHashResult>;
  /**
   * `stands` is asked right before each alert is sent. `photoUrls` is where a
   * member's current photo is, for the alert's own picture.
   */
  report: (
    hits: readonly BanHit[],
    stands: (hit: BanHit) => Promise<boolean>,
    signal?: AbortSignal,
    photoUrls?: (meetupId: string) => readonly string[],
  ) => Promise<Pick<BanReportCounts, 'posted'>>;
  now: () => number;
}

export interface ReusedPictureResult {
  /** Active bans with a photo that can be compared. */
  bans: number;
  /** Members' pictures looked at this run. */
  checked: number;
  /** Members whose current picture is still waiting for a later run. */
  waiting: number;
  /** Downloads that failed, or decodes that hit the time limit: tried again. */
  failed: number;
  /** Broken or oversized pictures: skipped until the picture changes. */
  unreadable: number;
  /** Too little in the picture to compare. */
  plain: number;
  /** Not a profile photo on Meetup's photo host: never downloaded. */
  notAllowed: number;
  /** People on the roster whose status is not known: left for a later day. */
  unknown: number;
  matches: number;
  /** Ban photos that matched too many members to mean anything. */
  shared: number;
  posted: number;
}

const nothing = (): ReusedPictureResult => ({
  bans: 0,
  checked: 0,
  waiting: 0,
  failed: 0,
  unreadable: 0,
  plain: 0,
  notAllowed: 0,
  unknown: 0,
  matches: 0,
  shared: 0,
  posted: 0,
});

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * A member's own photo on Meetup's photo host: the ban photo fill's address
 * check, less Discord's host, and only under /photos/. Meetup's own artwork
 * (its default pictures) is served from other paths.
 */
export function isMemberPhotoUrl(url: unknown): url is string {
  if (!isBanPhotoSourceUrl(url)) {
    return false;
  }
  const { hostname, pathname } = new URL(url);
  return hostname !== 'cdn.discordapp.com' && pathname.startsWith('/photos/');
}

/** Up to `max` of the ids, going on after `cursor` and round to the start. */
export function pictureWindow(
  ids: readonly string[],
  cursor: string | undefined,
  max: number = PICTURE_RUN_MAX,
): string[] {
  const sorted = [...ids].sort();
  const after =
    cursor === undefined ? 0 : sorted.findIndex((id) => id > cursor);
  const start = after === -1 ? 0 : after;
  return [...sorted.slice(start), ...sorted.slice(0, start)].slice(0, max);
}

interface MemberPicture {
  photoId: string;
  /** Best first: the size the ban photo fill takes, then the thumbnail. */
  urls: string[];
}

/**
 * Every member's current picture that may be downloaded. Only of people who
 * are in the group: the alert says that they are. `unknown` are those whose
 * status Meetup did not say, `members` how many are in the group.
 */
function picturesOf(roster: readonly MeetupGroupMember[]): {
  pictures: Map<string, MemberPicture>;
  notAllowed: number;
  unknown: Set<string>;
  members: number;
} {
  const pictures = new Map<string, MemberPicture>();
  const unknown = new Set<string>();
  let members = 0;
  let notAllowed = 0;
  for (const [memberId, { member, standing }] of readRoster(roster)) {
    if (standing === 'unknown') {
      unknown.add(memberId);
    }
    members += standing === 'in' ? 1 : 0;
    const photo = standing === 'in' ? member.memberPhoto : null;
    if (photo && MEMBER_ID.test(memberId)) {
      const photoId = String(photo.id ?? '');
      const urls = [photo.standardUrl, photo.thumbUrl].filter(isMemberPhotoUrl);
      if (
        urls.length === 0 ||
        photoId === '' ||
        photoId.length > PHOTO_ID_MAX
      ) {
        notAllowed += 1;
      } else {
        pictures.set(memberId, { photoId, urls });
      }
    }
  }
  return { pictures, notAllowed, unknown, members };
}

/** The first size within the byte cap, 'too-large' when none is, null on a failure. */
async function download(
  deps: ReusedPictureDeps,
  urls: readonly string[],
): Promise<Buffer | 'too-large' | null> {
  for (const url of urls) {
    // One download at a time; only an oversized file moves on to the next.
    // eslint-disable-next-line no-await-in-loop
    const body = await deps.fetchBytes(url);
    if (body !== 'too-large') {
      return body;
    }
  }
  return 'too-large';
}

/**
 * The reused-picture check: does a group member's Meetup profile picture
 * look like an active ban's photo. It compares pictures, not people, and
 * only asks a person to look. While the flag was never set it touches
 * nothing. Switched back to Off, it empties the hash tables, which can be
 * made again, and does nothing else.
 *
 * Only hashes are kept. A hash goes when the ban is lifted or its photo
 * changes, and when the member leaves the group or changes their picture.
 * With no ban photo to compare with, nobody's picture is downloaded and no
 * member's hash is kept.
 *
 * Pictures already hashed are compared with every ban on every run, so a ban
 * recorded later is compared with everyone, and an alert that did not land
 * is found again. The stored hit is what stops a second alert.
 */
export async function runReusedPictureDaily(
  deps: ReusedPictureDeps,
  roster: readonly MeetupGroupMember[] | undefined,
  signal?: AbortSignal,
): Promise<ReusedPictureResult> {
  const result = nothing();
  const stage = await deps.stage();
  if (stage === 'never') {
    return result;
  }
  const repo = await deps.hashes();
  if (stage === 'off') {
    await repo.clearHashes();
    return result;
  }
  const startedAt = deps.now();
  const outOfTime = (): boolean =>
    signal?.aborted === true || deps.now() - startedAt >= PICTURE_BUDGET_MS;

  await repo.purgeBanHashes();
  /* eslint-disable no-await-in-loop -- one picture in memory at a time */
  for (const ban of await repo.bansToHash(PICTURE_BAN_MAX)) {
    if (outOfTime()) {
      break;
    }
    const photo = await repo.banPhoto(ban);
    if (photo !== undefined) {
      const made = await deps.hash(photo);
      if (made.ok === true) {
        await repo.putBanHash(ban, made.hash);
      } else if (made.reason !== 'slow') {
        await repo.putBanHash(ban, null);
      }
    }
  }

  result.bans = (await repo.banHashes()).length;
  if (result.bans === 0) {
    await repo.clearMemberHashes();
    return result;
  }

  // No roster (a failed read) says nothing about who has left.
  if (roster === undefined || roster.length === 0 || signal?.aborted) {
    return result;
  }
  const { pictures, notAllowed, unknown, members } = picturesOf(roster);
  result.unknown = unknown.size;
  // Nor does one on which nobody is known to be in the group.
  if (members === 0) {
    return result;
  }
  result.notAllowed = notAllowed;
  const stored = await repo.memberHashes();
  // Left as they are for a day on which their status is known.
  unknown.forEach((id) => stored.delete(id));
  const outdated = [...stored]
    .filter(([id, { photoId }]) => pictures.get(id)?.photoId !== photoId)
    .map(([id]) => id);
  await repo.deleteMemberHashes(outdated);
  outdated.forEach((id) => stored.delete(id));

  const waiting = [...pictures.keys()].filter((id) => !stored.has(id));
  /**
   * Marked as looked at first, so a picture that takes the whole process down
   * is not tried again until it changes. The mark goes when it was too slow
   * or could not be tried at all.
   */
  const hashOnce = async (
    memberId: string,
    photoId: string,
    body: Buffer,
  ): Promise<PictureHashResult> => {
    await repo.putMemberHash(memberId, photoId, null);
    let made: PictureHashResult | undefined;
    try {
      made = await deps.hash(body);
      return made;
    } finally {
      if (made === undefined || (made.ok === false && made.reason === 'slow')) {
        await repo.deleteMemberHashes([memberId]);
      }
    }
  };
  for (const memberId of pictureWindow(waiting, await repo.cursor())) {
    if (outOfTime()) {
      break;
    }
    if (
      result.checked > 0 &&
      result.checked % PICTURE_FLAG_EVERY === 0 &&
      (await deps.stage()) !== 'on'
    ) {
      await repo.clearHashes();
      return result;
    }
    const picture = pictures.get(memberId);
    result.checked += 1;
    // Before anything is done with it: a run that ends here goes on after it.
    await repo.setCursor(memberId);
    const body = await download(deps, picture.urls);
    const made: PictureHashResult | undefined =
      body === null
        ? undefined
        : body === 'too-large'
          ? { ok: false, reason: 'unreadable' }
          : await hashOnce(memberId, picture.photoId, body);
    if (made === undefined || (made.ok === false && made.reason === 'slow')) {
      // Stored nowhere: it has its turn again.
      result.failed += 1;
    } else {
      const hash = made.ok ? made.hash : null;
      if (made.ok === false) {
        result[made.reason === 'plain' ? 'plain' : 'unreadable'] += 1;
      }
      await repo.putMemberHash(memberId, picture.photoId, hash);
      stored.set(memberId, { photoId: picture.photoId, hash });
    }
  }
  /* eslint-enable no-await-in-loop */
  result.waiting = [...pictures.keys()].filter((id) => !stored.has(id)).length;
  if (signal?.aborted) {
    return result;
  }

  // Read again: a ban may have been lifted, or its photo or its known
  // accounts changed, while the pictures were downloaded.
  const hits: BanHit[] = [];
  const compared = new Map<number, BanPhotoVersion>();
  for (const ban of await repo.banHashes()) {
    compared.set(ban.banId, { banId: ban.banId, version: ban.version });
    // The banned account itself is the ban watch's to report, by id.
    const known = new Set(ban.meetupIds);
    const same = [...stored]
      .filter(
        ([id, { hash }]) =>
          hash !== null && !known.has(id) && isSamePicture(ban.hash, hash),
      )
      .map(([id]) => id);
    if (same.length > PICTURE_SHARED_MAX) {
      result.shared += 1;
    } else {
      result.matches += same.length;
      hits.push(
        ...same.map((meetupId): BanHit => ({
          source: 'picture',
          match: { banId: ban.banId, reason: 'picture' },
          subject: { meetupId },
        })),
      );
    }
  }
  if (hits.length > 0) {
    // And once more before each alert: sending the ones before takes time.
    const stands = (hit: BanHit) =>
      repo.photoStands(compared.get(hit.match.banId), hit.subject.meetupId);
    const photoUrls = (id: string) => pictures.get(id)?.urls ?? [];
    result.posted = (await deps.report(hits, stands, signal, photoUrls)).posted;
  }
  return result;
}

/** runReusedPictureDaily under PICTURE_DEADLINE_MS; never rejects; logs counts only. */
export async function runReusedPictureDailySafely(
  deps: ReusedPictureDeps,
  roster: readonly MeetupGroupMember[] | undefined,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const cancel = new AbortController();
  try {
    const run = runReusedPictureDaily(deps, roster, cancel.signal);
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), PICTURE_DEADLINE_MS);
      timer.unref();
    });
    const outcome = await Promise.race([run, deadline]);
    if (outcome === 'deadline') {
      cancel.abort();
      run.catch(() => undefined);
      logger.warn('Reused picture check stopped at its deadline');
      return;
    }
    if (outcome.bans > 0) {
      const r = outcome;
      logger.info(
        `Reused picture check: ${r.bans} ban photos, ${r.checked} pictures ` +
          `checked, ${r.waiting} waiting, ${r.failed} failed, ` +
          `${r.unreadable} unreadable, ${r.plain} plain, ` +
          `${r.notAllowed} not allowed, ${r.unknown} of unknown status, ` +
          `${r.matches} matches, ` +
          `${r.shared} shared by many, ${r.posted} posted`,
      );
    }
  } catch (error: unknown) {
    logger.warn(`Reused picture check failed: ${errorName(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The stored flag; never set, or no database configured, is 'never'. */
export async function reusedPictureStage(): Promise<ReusedPictureStage> {
  if (!process.env.DATABASE_URL) {
    return 'never';
  }
  const flags = await PostgresFeatureFlagRepository.instance();
  const flag = await flags.get('reused-picture');
  if (flag.stage !== 'off') {
    return 'on';
  }
  return flag.version > 0 ? 'off' : 'never';
}

export async function reusedPictureEnabled(): Promise<boolean> {
  return (await reusedPictureStage()) === 'on';
}

/**
 * Production wiring: the ban watch's alert steps (claim, post, mark) and
 * channel, under this check's own flag.
 */
export function defaultReusedPictureDeps(client: Client): ReusedPictureDeps {
  return {
    stage: reusedPictureStage,
    hashes: () => PostgresPictureHashRepository.instance(),
    fetchBytes: async (url) => {
      if (!isMemberPhotoUrl(url)) {
        return null;
      }
      return fetchBytesCappedOutcome(
        url,
        PICTURE_MAX_BYTES,
        PICTURE_FETCH_TIMEOUT_MS,
      );
    },
    hash: hashPicture,
    report: (hits, stands, signal, photoUrls) =>
      reportBanHits(
        {
          ...productionBanAlertDeps(client),
          enabled: reusedPictureEnabled,
          stands,
        },
        hits,
        undefined,
        signal,
        { ...banReportRun(), photoUrls },
      ),
    now: () => Date.now(),
  };
}
