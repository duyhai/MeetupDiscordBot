import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import { discordIdIn, looksLikeDiscordId } from '../helpers/discordIdShape.js';
import { sanitizeDisplayText } from '../helpers/identity/names.js';
import { memberIdInProfileLink } from '../helpers/meetupProfileLink.js';
import type { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import { postWithoutWaiting } from '../workspace/service.js';
import { type BanEvents, worthAsking } from './events.js';
import {
  BANNED_TAB_URL,
  BanResultCode,
  BanServiceDeps,
  Gate,
  actorMention,
  errorClass,
  gate,
  isBanId,
  validActor,
} from './service.js';
import {
  BAN_NAME_MAX,
  BanHolder,
  BanIdentityKind,
  BanIdentityRefusal,
} from './types.js';

/**
 * A ban's other accounts and names, added and removed by the 1.5 Leadership
 * Team on the Banned page. A Meetup or Discord account counts as banned like
 * the ban's own Meetup id, everywhere that asks (the rule is in
 * repositories/bannedAccounts.ts). A name never does, and never alerts: the
 * Banned page shows it and the New members page compares it.
 */

const logger = new Logger({ name: 'banIdentities' });

export const BAN_IDENTITY_LABELS: Record<BanIdentityKind, string> = {
  meetup: 'Meetup id',
  discord: 'Discord id',
  name: 'Other name',
};

export interface BanIdentityDeps extends Pick<
  BanServiceDeps,
  'now' | 'moderationLog' | 'isLeadership' | 'eventsOf'
> {
  repository(): Promise<
    Pick<
      PostgresBanRepository,
      'addIdentity' | 'removeIdentity' | 'identityRefusal' | 'bansHolding'
    >
  >;
  /**
   * Whether this account is a moderator's, an organizer's or the Leadership
   * Team's. Rejects when it cannot be told; bounded by STAFF_CHECK_MS.
   */
  isStaffAccount(
    kind: Exclude<BanIdentityKind, 'name'>,
    value: string,
  ): Promise<boolean>;
}

/** How long adding an account waits to hear whether it is a staff member's. */
export const STAFF_CHECK_MS = 5_000;

/** Something to look at before the account is added. */
export type BanIdentityWarning =
  | { kind: 'staff' }
  /** The staff check could not answer. */
  | { kind: 'staff-unknown' }
  | { kind: 'other-ban'; ban: BanHolder }
  /** Events of theirs still to come, or that these could not be checked. */
  | { kind: 'events'; events: BanEvents };

export interface BanIdentityCheck {
  code: 'identity-check';
  warnings: BanIdentityWarning[];
  /** Sent back as `confirm`, it adds this value past exactly these warnings. */
  confirm: string;
}

const REFUSAL_CODES = {
  'not-active': 'not-active',
  duplicate: 'identity-duplicate',
  'too-many': 'identity-too-many',
} as const satisfies Record<BanIdentityRefusal, BanResultCode>;

/** 1-20 ASCII digits, no leading zero, as a ban's own member id. */
const DIGITS = /^[1-9][0-9]{0,19}$/;
const MAX_UINT64 = 2n ** 64n - 1n;
/** Characters that draw nothing: the default-ignorable ones and the braille blank. */
const DRAWS_NOTHING = /[\p{Default_Ignorable_Code_Point}\u2800\s]/gu;
const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const DAY_MS = 86_400_000;

/** A real snowflake: 17-20 digits, 64 bits, and not made after today. */
function isSnowflake(text: string, now: Date): boolean {
  if (!looksLikeDiscordId(text)) {
    return false;
  }
  const id = BigInt(text);
  return (
    id <= MAX_UINT64 &&
    // The top 42 bits are its creation time in ms.
    id / 2n ** 22n + DISCORD_EPOCH_MS <= BigInt(now.getTime() + DAY_MS)
  );
}

/** A Discord id, mention or profile link, or a link to a Meetup profile. */
const isAccount = (text: string): boolean =>
  (discordIdIn(text) ?? memberIdInProfileLink(text)) !== undefined;

/**
 * What was typed, as it is stored, or the code to answer. A Meetup id may
 * come as the profile link, a Discord id as a mention or a profile link. A name
 * is composed, put on one line and loses
 * control, bidi and invisible characters; one that draws nothing is refused,
 * and so is an account, or a few of them.
 */
export function parseIdentityValue(
  kind: BanIdentityKind,
  raw: string,
  now: Date,
): { ok: true; value: string } | { ok: false; code: BanResultCode } {
  const text = raw.trim();
  if (kind === 'meetup') {
    const id = memberIdInProfileLink(text) ?? text;
    if (DIGITS.test(id) && !looksLikeDiscordId(id)) {
      return { ok: true, value: id };
    }
    return {
      ok: false,
      code: discordIdIn(text)
        ? 'identity-looks-like-discord'
        : 'identity-bad-meetup-id',
    };
  }
  if (kind === 'discord') {
    const id = discordIdIn(text) ?? text;
    return isSnowflake(id, now)
      ? { ok: true, value: id }
      : { ok: false, code: 'identity-bad-discord-id' };
  }
  const name = sanitizeDisplayText(
    raw.normalize('NFKC').replace(/[\u0080-\u009f]/g, ''),
  );
  if (name.replace(DRAWS_NOTHING, '') === '') {
    return { ok: false, code: 'identity-bad-name' };
  }
  // Stored as a name it would match nobody and skip the account checks.
  if (isAccount(name) || name.split(' ').every(isAccount)) {
    return { ok: false, code: 'identity-name-is-account' };
  }
  return [...name].length > BAN_NAME_MAX
    ? { ok: false, code: 'identity-name-too-long' }
    : { ok: true, value: name };
}

const isKind = (kind: unknown): kind is BanIdentityKind =>
  kind === 'meetup' || kind === 'discord' || kind === 'name';

/** The confirmation for one ban, value and set of warnings; anything else warns again. */
function confirmationOf(
  banId: number,
  kind: BanIdentityKind,
  value: string,
  warnings: BanIdentityWarning[],
): string {
  const seen = warnings.map((w) => {
    return w.kind === 'other-ban' ? `ban-${w.ban.banId}` : w.kind;
  });
  return [banId, kind, value, ...seen].join(':');
}

async function staffWarning(
  deps: BanIdentityDeps,
  kind: Exclude<BanIdentityKind, 'name'>,
  value: string,
): Promise<BanIdentityWarning[]> {
  try {
    const staff = await withDeadline(STAFF_CHECK_MS, () =>
      deps.isStaffAccount(kind, value),
    );
    return staff ? [{ kind: 'staff' }] : [];
  } catch (error: unknown) {
    logger.warn(`Ban account staff check failed: ${errorClass(error)}`);
    return [{ kind: 'staff-unknown' }];
  }
}

/** The moderation-log embed: the ban number and the kind, never the value. */
function identityEntry(
  change: 'added' | 'removed',
  banId: number,
  kind: BanIdentityKind,
  actor: string,
): LogEntry {
  const did =
    change === 'added'
      ? 'added another account or name to a ban.'
      : 'removed an account or name from a ban.';
  return {
    title: `Ban account or name ${change}`,
    description: `${actorMention(actor)} ${did}\n${BANNED_TAB_URL}`,
    fields: [
      { name: 'Ban', value: `#${banId}` },
      { name: 'Kind', value: BAN_IDENTITY_LABELS[kind] },
    ],
  };
}

/**
 * Adds one account or name to an active ban. An account that is a staff
 * member's, already on another ban, or whose person has an event to come,
 * comes back as 'identity-check' with nothing stored; sending its `confirm`
 * adds it to this ban only (the other ban is never touched). Events once seen
 * are not looked up again, so an answer from Meetup that changes in between
 * cannot hold the ban up.
 */
export async function addBanIdentity(
  deps: BanIdentityDeps,
  input: Gate & {
    banId: number;
    kind: unknown;
    value: unknown;
    confirm: unknown;
  },
): Promise<{ code: BanResultCode; stepsFor?: number } | BanIdentityCheck> {
  const { actor, banId, kind } = input;
  const raw = input.value ?? '';
  if (
    !validActor(input) ||
    !isBanId(banId) ||
    !isKind(kind) ||
    typeof raw !== 'string'
  ) {
    return { code: 'invalid' };
  }
  const parsed = parseIdentityValue(kind, raw, deps.now());
  if (parsed.ok === false) {
    return { code: parsed.code };
  }
  const { value } = parsed;
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  const repo = await deps.repository();
  let sawEvents = false;
  if (kind !== 'name') {
    const lookUp = async () =>
      deps.eventsOf?.({
        meetupIds: kind === 'meetup' ? [value] : [],
        discordIds: kind === 'discord' ? [value] : [],
      });
    // Side by side with the other checks (it never rejects), unless this
    // may be the answer to a check that has already shown them.
    const looking = input.confirm ? undefined : lookUp();
    const [staff, holders] = await Promise.all([
      staffWarning(deps, kind, value),
      repo.bansHolding(kind, value, banId),
    ]);
    const warnings: BanIdentityWarning[] = [
      ...staff,
      ...holders.map((ban) => ({ kind: 'other-ban' as const, ban })),
    ];
    const base = confirmationOf(banId, kind, value, warnings);
    const withEvents = `${base}:events`;
    sawEvents = input.confirm === withEvents;
    const settled =
      sawEvents || (warnings.length > 0 && input.confirm === base);
    const events = settled ? undefined : await (looking ?? lookUp());
    const ask = events !== undefined && worthAsking(events);
    if (ask) {
      warnings.push({ kind: 'events', events });
    }
    if (warnings.length > 0 && !settled) {
      const confirm = ask ? withEvents : base;
      // What cannot be added is said now, not after the box is ticked.
      const reason = await repo.identityRefusal(banId, kind, value);
      return reason === undefined
        ? { code: 'identity-check', warnings, confirm }
        : { code: REFUSAL_CODES[reason] };
    }
  }
  const outcome = await repo.addIdentity(banId, kind, value, actor);
  if (outcome.ok === false) {
    return { code: REFUSAL_CODES[outcome.reason] };
  }
  postWithoutWaiting(deps, identityEntry('added', banId, kind, actor));
  return { code: 'identity-added', ...(sawEvents && { stepsFor: banId }) };
}

/** Removes one account or name from its active ban. */
export async function removeBanIdentity(
  deps: BanIdentityDeps,
  input: Gate & { banId: number; identityId: number },
): Promise<{ code: BanResultCode }> {
  const { actor, banId, identityId } = input;
  if (!validActor(input) || !isBanId(banId) || !isBanId(identityId)) {
    return { code: 'invalid' };
  }
  const refused = await gate(deps, input);
  if (refused !== undefined) {
    return { code: refused };
  }
  const removed = await (
    await deps.repository()
  ).removeIdentity(banId, identityId);
  if (removed === undefined) {
    return { code: 'identity-gone' };
  }
  postWithoutWaiting(
    deps,
    identityEntry('removed', banId, removed.kind, actor),
  );
  return { code: 'identity-removed' };
}
