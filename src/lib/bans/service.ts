import { Logger } from 'tslog';

import { PUBLIC_APP_ORIGIN } from '../../constants.js';
import { looksLikeDiscordId } from '../helpers/discordIdShape.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import { readImageSize, stripImageMetadata } from '../helpers/imageBytes.js';
import { parseUtcDateStrict } from '../helpers/suspensionCsv.js';
import { pacificToday } from '../helpers/suspensionList.js';
import { DASHBOARD_PATHS, dashboardPath } from '../reports/dashboardPaths.js';
import type { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { postWithoutWaiting } from '../workspace/service.js';
import { BanCsvError, parseBanCsv } from './banCsv.js';
import { type BanAccounts, type BanEvents, worthAsking } from './events.js';
import {
  BAN_LIFT_REASON_MAX,
  BAN_NAME_MAX,
  BAN_NOTES_MAX,
  BAN_PHOTO_MAX_BYTES,
  BAN_PHOTO_MAX_SIDE,
  BanInsert,
  BanRow,
} from './types.js';

const logger = new Logger({ name: 'banService' });

export interface BanServiceDeps {
  now(): Date;
  repository(): Promise<
    Pick<
      PostgresBanRepository,
      'record' | 'bansHolding' | 'importMany' | 'lift' | 'setUploadedPhoto'
    >
  >;
  /** Posts to the moderation log (logModeration: embed only, no pings). */
  moderationLog(entry: LogEntry): Promise<unknown>;
  /** Live Discord check for the 1.5 Leadership Team role. Rejects when Discord cannot answer. */
  isLeadership(discordUserId: string): Promise<boolean>;
  /**
   * The member's name on Meetup, for an Add ban whose Name was left blank:
   * undefined when Meetup does not know them (not in the group any more).
   * May reject; bounded by BAN_NAME_LOOKUP_MS. Left out, the name stays blank.
   */
  meetupMemberName?: (memberId: string) => Promise<string | undefined>;
  /**
   * The events they host that are still to come (readBanEvents: never
   * rejects, bounded). Left out, nothing is asked before a ban is saved.
   */
  eventsOf?: (accounts: BanAccounts) => Promise<BanEvents>;
}

/** Nothing is saved yet: their events, or that they could not be checked. */
export interface BanEventsCheck {
  code: 'check-events';
  events: BanEvents;
  /** Sent back as `confirm`, it records the ban of this person at once. */
  confirm: string;
}

/** How long Add ban waits for the Meetup name before recording without it. */
export const BAN_NAME_LOOKUP_MS = 5_000;

/** How long Add ban then looks for the account on other bans. */
export const BAN_OTHERS_LOOKUP_MS = 3_000;

/** The look at whether they are banned already, before their events are read. */
export const BAN_ALREADY_LOOKUP_MS = 1_500;

export type BanResultCode =
  | 'recorded'
  /** Recorded, and the account is also on another ban as an added one. */
  | 'recorded-also-elsewhere'
  /** Recorded, but the look for the account on other bans failed or was too slow. */
  | 'recorded-others-unknown'
  | 'imported'
  | 'lifted'
  | 'photo-saved'
  | 'invalid'
  | 'bad-member-id'
  /** Digits, but as long as a Discord id. */
  | 'member-id-looks-like-discord'
  | 'bad-date'
  | 'name-too-long'
  | 'notes-too-long'
  | 'already-banned'
  /** "Don't ban yet", after a look at their events. */
  | 'not-banned'
  | 'not-active'
  | 'reason-required'
  | 'reason-too-long'
  | 'photo-not-accepted'
  /** Bytes: over BAN_PHOTO_MAX_BYTES (150 KB) after the metadata strip. */
  | 'photo-too-large'
  /** Pixels: wider or taller than BAN_PHOTO_MAX_SIDE (512 px). */
  | 'photo-too-big'
  | 'identity-added'
  | 'identity-removed'
  | 'identity-bad-meetup-id'
  /** A Meetup id was asked for and the number is as long as a Discord id. */
  | 'identity-looks-like-discord'
  | 'identity-bad-discord-id'
  | 'identity-bad-name'
  /** Another name was asked for and this is an id or a profile link. */
  | 'identity-name-is-account'
  | 'identity-name-too-long'
  | 'identity-duplicate'
  | 'identity-too-many'
  /** Already removed (or never this ban's). */
  | 'identity-gone'
  | 'not-leadership'
  | 'leadership-unavailable'
  | 'error';

export interface Gate {
  /** The signed-in Discord user id. */
  actor: string;
  /**
   * True only when the caller asked Discord live, for this request, that
   * `actor` holds the 1.5 Leadership Team role. Otherwise the service asks
   * deps.isLeadership.
   */
  leadershipConfirmed?: boolean;
}

/** `${PUBLIC_APP_ORIGIN}/dashboard/bans`: the Banned page. */
export const BANNED_TAB_URL = `${PUBLIC_APP_ORIGIN}${dashboardPath(DASHBOARD_PATHS.bans)}`;

const DISCORD_ID = /^[0-9]{17,20}$/;
/** 1-20 ASCII digits, no leading zero (PR review M4): `0123` is not member 123. */
const MEMBER_ID = /^[1-9][0-9]{0,19}$/;
const FIRST_BAN_DAY = '2013-03-01';
const MAX_SERIAL = 2 ** 31 - 1;
/** Base64url, no padding: 153600 bytes are at most 204800 characters (D3). */
const PHOTO_FIELD = /^[A-Za-z0-9_-]{1,204800}$/;

const codePoints = (text: string): number => [...text].length;

export const isBanId = (id: unknown): id is number =>
  typeof id === 'number' &&
  Number.isSafeInteger(id) &&
  id >= 1 &&
  id <= MAX_SERIAL;

export function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * A form text field: absent is '', a string is trimmed with CRLF as LF,
 * anything else undefined. So is a string with a NUL, which Postgres text
 * cannot hold (the caller answers 'invalid').
 */
function formText(value: unknown): string | undefined {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.includes('\u0000')) return undefined;
  return value.replace(/\r\n/g, '\n').trim();
}

/**
 * The live Leadership check, as performWorkspaceAction: skipped when the
 * caller already asked Discord. A refusal posts nothing (D13).
 */
export async function gate(
  deps: Pick<BanServiceDeps, 'isLeadership'>,
  input: Gate,
): Promise<'not-leadership' | 'leadership-unavailable' | undefined> {
  if (input.leadershipConfirmed === true) {
    return undefined;
  }
  try {
    return (await deps.isLeadership(input.actor)) === true
      ? undefined
      : 'not-leadership';
  } catch (error: unknown) {
    logger.warn(`Ban Leadership check failed: ${errorClass(error)}`);
    return 'leadership-unavailable';
  }
}

export const validActor = (input: Gate): boolean =>
  typeof input.actor === 'string' && DISCORD_ID.test(input.actor);

/** Validates an Add-ban form: the insert, or the code to answer. */
function banInsertOf(
  input: Gate & {
    memberId: unknown;
    memberName: unknown;
    bannedOn: unknown;
    notes: unknown;
  },
  today: string,
): { ok: true; insert: BanInsert } | { ok: false; code: BanResultCode } {
  const memberId =
    typeof input.memberId === 'string' ? input.memberId.trim() : '';
  if (!MEMBER_ID.test(memberId)) {
    return { ok: false, code: 'bad-member-id' };
  }
  if (looksLikeDiscordId(memberId)) {
    return { ok: false, code: 'member-id-looks-like-discord' };
  }
  const memberName = formText(input.memberName);
  const day = formText(input.bannedOn);
  const notes = formText(input.notes);
  if (memberName === undefined || day === undefined || notes === undefined) {
    return { ok: false, code: 'invalid' };
  }
  if (
    day !== '' &&
    (parseUtcDateStrict(day) === undefined ||
      day < FIRST_BAN_DAY ||
      day > today)
  ) {
    return { ok: false, code: 'bad-date' };
  }
  if (codePoints(memberName) > BAN_NAME_MAX) {
    return { ok: false, code: 'name-too-long' };
  }
  if (codePoints(notes) > BAN_NOTES_MAX) {
    return { ok: false, code: 'notes-too-long' };
  }
  return {
    ok: true,
    insert: {
      memberId,
      memberName,
      bannedOn: day === '' ? null : day,
      notes,
      recordedBy: input.actor,
    },
  };
}

/**
 * The member's Meetup name for a blank Name, trimmed and cut to
 * BAN_NAME_MAX code points; '' when Meetup does not know them, fails or is
 * slower than BAN_NAME_LOOKUP_MS (the ban is recorded either way).
 */
async function meetupName(
  deps: BanServiceDeps,
  memberId: string,
): Promise<string> {
  const lookup = deps.meetupMemberName;
  if (!lookup) {
    return '';
  }
  try {
    const name = await withDeadline(BAN_NAME_LOOKUP_MS, () => lookup(memberId));
    const clean = formText(name);
    return clean ? [...clean].slice(0, BAN_NAME_MAX).join('') : '';
  } catch (error: unknown) {
    logger.warn(`Ban name lookup failed: ${errorClass(error)}`);
    return '';
  }
}

/** A failed or slow look says no: `record` refuses a second ban anyway. */
async function alreadyBanned(
  deps: BanServiceDeps,
  memberId: string,
): Promise<boolean> {
  try {
    const holders = await withDeadline(BAN_ALREADY_LOOKUP_MS, async () =>
      (await deps.repository()).bansHolding('meetup', memberId, 0, {
        timeoutMs: BAN_ALREADY_LOOKUP_MS,
      }),
    );
    return holders.some((ban) => ban.active && ban.memberId === memberId);
  } catch (error: unknown) {
    logger.warn(`Ban look-up failed: ${errorClass(error)}`);
    return false;
  }
}

/**
 * One staff Add ban. Someone with an event to come (or whose events could
 * not be checked) comes back as 'check-events' with nothing stored; sending
 * its `confirm` records the ban without looking again. A repository error
 * propagates; the route answers it.
 */
export async function recordBan(
  deps: BanServiceDeps,
  input: Gate & {
    memberId: unknown;
    memberName: unknown;
    bannedOn: unknown;
    notes: unknown;
    confirm?: unknown;
  },
): Promise<{ code: BanResultCode; stepsFor?: number } | BanEventsCheck> {
  if (!validActor(input)) {
    return { code: 'invalid' };
  }
  const checked = banInsertOf(input, pacificToday(deps.now()));
  if (checked.ok === false) {
    return { code: checked.code };
  }
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  // After the gate, so only Leadership spends a Meetup read.
  const { memberId } = checked.insert;
  const confirm = `events:${memberId}`;
  const confirmed = input.confirm === confirm;
  if (deps.eventsOf && !confirmed) {
    // Side by side: neither needs the other, and eventsOf never rejects.
    const looking = deps.eventsOf({ meetupIds: [memberId], discordIds: [] });
    if (await alreadyBanned(deps, memberId)) {
      return { code: 'already-banned' };
    }
    const events = await looking;
    if (worthAsking(events)) {
      return { code: 'check-events', events, confirm };
    }
  }
  const insert =
    checked.insert.memberName === ''
      ? {
          ...checked.insert,
          memberName: await meetupName(deps, checked.insert.memberId),
        }
      : checked.insert;
  const repo = await deps.repository();
  const outcome = await repo.record(insert);
  if (outcome.ok === false) {
    return { code: 'already-banned' };
  }
  postWithoutWaiting(deps, banEntry('recorded', outcome.ban, input.actor));
  return {
    code: await recordedCode(repo, outcome.ban),
    ...(confirmed && { stepsFor: outcome.ban.id }),
  };
}

/**
 * The answer for a recorded ban: whether another ban lists its account too.
 * A failed or slow look says so; the ban is recorded either way.
 */
async function recordedCode(
  repo: Pick<PostgresBanRepository, 'bansHolding'>,
  ban: BanRow,
): Promise<'recorded' | 'recorded-also-elsewhere' | 'recorded-others-unknown'> {
  try {
    const holders = await withDeadline(BAN_OTHERS_LOOKUP_MS, () =>
      repo.bansHolding('meetup', ban.memberId, ban.id),
    );
    return holders.length > 0 ? 'recorded-also-elsewhere' : 'recorded';
  } catch (error: unknown) {
    logger.warn(`Ban account look-up failed: ${errorClass(error)}`);
    return 'recorded-others-unknown';
  }
}

/**
 * One CSV import, all rows or none. Parse errors are answered before the
 * gate; a collision with a stored ban is reported on its row.
 */
export async function importBans(
  deps: BanServiceDeps,
  input: Gate & { csv: unknown },
): Promise<
  | { code: 'imported'; count: number }
  | { code: 'import-refused'; errors: BanCsvError[] }
  | { code: BanResultCode }
> {
  if (!validActor(input) || typeof input.csv !== 'string') {
    return { code: 'invalid' };
  }
  const parsed = parseBanCsv(input.csv, pacificToday(deps.now()));
  if (parsed.ok === false) {
    return { code: 'import-refused', errors: parsed.errors };
  }
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  const outcome = await (
    await deps.repository()
  ).importMany(
    parsed.rows.map((row) => ({
      memberId: row.memberId,
      memberName: row.memberName,
      bannedOn: row.bannedOn,
      notes: row.notes,
      recordedBy: input.actor,
    })),
  );
  if (outcome.ok === false) {
    return {
      code: 'import-refused',
      errors: [
        {
          row: parsed.rows[outcome.index]?.rowNumber ?? null,
          code: 'already-banned',
        },
      ],
    };
  }
  postWithoutWaiting(deps, banImportEntry(outcome.count, input.actor));
  return { code: 'imported', count: outcome.count };
}

/** Lifts one active ban; the row and its photo stay. */
export async function liftBan(
  deps: BanServiceDeps,
  input: Gate & { banId: number; reason: unknown },
): Promise<{ code: BanResultCode }> {
  if (!validActor(input) || !isBanId(input.banId)) {
    return { code: 'invalid' };
  }
  const reason = formText(input.reason);
  if (reason === undefined) {
    return { code: 'invalid' };
  }
  if (reason === '') {
    return { code: 'reason-required' };
  }
  if (codePoints(reason) > BAN_LIFT_REASON_MAX) {
    return { code: 'reason-too-long' };
  }
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  const lifted = await (
    await deps.repository()
  ).lift(input.banId, input.actor, reason);
  if (lifted === undefined) {
    return { code: 'not-active' };
  }
  postWithoutWaiting(deps, banEntry('lifted', lifted, input.actor));
  return { code: 'lifted' };
}

/** A staff photo for one active ban: decoded, checked and stripped before the gate. */
export async function uploadBanPhoto(
  deps: BanServiceDeps,
  input: Gate & { banId: number; photo: unknown },
): Promise<{ code: BanResultCode }> {
  if (!validActor(input) || !isBanId(input.banId)) {
    return { code: 'invalid' };
  }
  const bytes = decodePhotoField(input.photo);
  if (bytes === undefined) {
    return { code: 'photo-not-accepted' };
  }
  const checked = checkBanPhoto(bytes);
  if (checked.ok === false) {
    return { code: checked.code };
  }
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  const saved = await (
    await deps.repository()
  ).setUploadedPhoto(input.banId, checked.bytes, input.actor);
  if (saved === undefined) {
    return { code: 'not-active' };
  }
  postWithoutWaiting(
    deps,
    banEntry(
      saved.replaced ? 'photo-replaced' : 'photo-uploaded',
      saved.ban,
      input.actor,
    ),
  );
  return { code: 'photo-saved' };
}

/**
 * The photo form field (D3): base64url with no padding, at most 204800
 * characters, and canonical (re-encoding gives the same text), else
 * undefined.
 */
export function decodePhotoField(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || !PHOTO_FIELD.test(value)) {
    return undefined;
  }
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length > 0 && bytes.toString('base64url') === value
    ? bytes
    : undefined;
}

/**
 * The server's photo check: only a WebP or JPEG whose header size can be
 * read, with its metadata stripped (D14); the caps apply to the stripped
 * bytes, which are what gets stored.
 */
export function checkBanPhoto(bytes: Buffer):
  | { ok: true; type: 'image/webp' | 'image/jpeg'; bytes: Buffer }
  | {
      ok: false;
      code: 'photo-not-accepted' | 'photo-too-large' | 'photo-too-big';
    } {
  // Uploads are WebP or JPEG only (D2); PNG is for sweep sources.
  const declared = readImageSize(bytes)?.type;
  if (declared !== 'image/webp' && declared !== 'image/jpeg') {
    return { ok: false, code: 'photo-not-accepted' };
  }
  const stripped = stripImageMetadata(bytes);
  const size = stripped === undefined ? undefined : readImageSize(stripped);
  if (stripped === undefined || size?.type !== declared) {
    return { ok: false, code: 'photo-not-accepted' };
  }
  if (stripped.length > BAN_PHOTO_MAX_BYTES) {
    return { ok: false, code: 'photo-too-large' };
  }
  if (size.width > BAN_PHOTO_MAX_SIDE || size.height > BAN_PHOTO_MAX_SIDE) {
    return { ok: false, code: 'photo-too-big' };
  }
  return { ok: true, type: declared, bytes: stripped };
}

const ENTRY_TITLES = {
  recorded: 'Ban recorded',
  lifted: 'Ban lifted',
  'photo-uploaded': 'Ban photo uploaded',
  'photo-replaced': 'Ban photo replaced',
} as const;

const ENTRY_VERBS = {
  recorded: 'recorded a ban.',
  lifted: 'lifted a ban.',
  'photo-uploaded': 'uploaded a ban photo.',
  'photo-replaced': 'replaced a ban photo.',
} as const;

export function actorMention(actor: string): string {
  return DISCORD_ID.test(actor) ? `<@${actor}>` : 'A staff member';
}

/**
 * The moderation-log embed for one ban change: the member id, never the
 * name. No content (`<@id>` in an embed never pings) and never the photo.
 */
export function banEntry(
  kind: 'recorded' | 'lifted' | 'photo-uploaded' | 'photo-replaced',
  ban: BanRow,
  actor: string,
): LogEntry {
  const memberId = MEMBER_ID.test(ban.memberId) ? ban.memberId : 'unknown id';
  const fields: NonNullable<LogEntry['fields']> = [
    // The id only, never the name: nothing from the tracker goes to Discord
    // (controller ruling 2026-10-22). Notes and lift reasons stay off too:
    // staff-typed text often names the member (final review). Staff follow
    // the link for the rest.
    { name: 'Member', value: memberId },
    { name: 'Banned', value: ban.bannedOn ?? 'Date unknown' },
  ];
  return {
    title: ENTRY_TITLES[kind],
    description: `${actorMention(actor)} ${ENTRY_VERBS[kind]}\n${BANNED_TAB_URL}`,
    fields,
  };
}

/** The import embed: the count, the actor and the link; no names or ids (D10). */
export function banImportEntry(count: number, actor: string): LogEntry {
  return {
    title: 'Bans imported',
    description: `${actorMention(actor)} imported bans.\n${BANNED_TAB_URL}`,
    fields: [{ name: 'Count', value: String(count) }],
  };
}
