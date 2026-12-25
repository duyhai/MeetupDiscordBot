import {
  GUEST_HOST_BLACKLIST,
  GUEST_HOST_MEETUP_BLACKLIST,
} from '../../constants.js';
import type { AccountIds } from './accountIds.js';

export type HostTier = 'regular' | 'promoted';

/** Staff roles the header badges name (a label, never a gate). */
export type StaffRole = 'leadership' | 'moderator' | 'organizer';

/**
 * Everything resolveHost reads. Each lookup throws when its source cannot be
 * reached; resolveHost lets that propagate, so the caller can answer "try
 * again" instead of guessing someone in or out.
 */
export interface HostResolveDeps {
  /** Whether an active ban records any of these accounts. */
  isBanned: (accounts: AccountIds) => Promise<boolean>;
  discordIdForMeetup: (meetupId: string) => Promise<string | undefined>;
  meetupIdForDiscord: (discordId: string) => Promise<string | undefined>;
  /** Holds the Guest Host role, asked of Discord live. */
  hasGuestHostRole: (discordId: string) => Promise<boolean>;
  /** Counted PAST events hosted by this member (countedEvents.ts; organizer credential). */
  pastHostedCount: (meetupId: string) => Promise<number>;
  isPromoted: (meetupId: string) => Promise<boolean>;
  /**
   * The member's staff roles, asked of Discord live; only for the badge, so
   * a failure here leaves them unknown instead of refusing the sign-in.
   * Left out, unknown.
   */
  staffRoles?: (discordId: string) => Promise<StaffRole[]>;
}

export type HostResolution =
  | {
      kind: 'host';
      meetupMemberId: string;
      discordUserId?: string;
      tier: HostTier;
      /** Undefined when the Guest Host role decided and the count was not read. */
      hostedCount?: number;
      /** Empty when they hold none; left out when that could not be read. */
      staffRoles?: StaffRole[];
    }
  /**
   * Linked (both ids), not banned, on neither blacklist, but not a host:
   * admitted to the member area (home and Wrapped) only.
   */
  | {
      kind: 'member';
      meetupMemberId: string;
      discordUserId: string;
      staffRoles?: StaffRole[];
    }
  | { kind: 'refused'; reason: 'not-linked' | 'banned' | 'not-a-host' }
  /** `linked`: both accounts are known, so linking is not their next step. */
  | { kind: 'refused'; reason: 'blacklisted'; linked: boolean };

/**
 * `alsoDiscordId`: the Discord account a request was sent from. It counts in
 * the ban check beside the one linked now, which may be another by then, and
 * decides nothing else.
 */
export type HostIdentity =
  | { meetupMemberId: string; alsoDiscordId?: string }
  | { discordUserId: string };

const isBlacklisted = (meetupId: string, discordId: string | undefined) =>
  GUEST_HOST_MEETUP_BLACKLIST.includes(meetupId) ||
  (discordId !== undefined && GUEST_HOST_BLACKLIST.includes(discordId));

/**
 * Who may use the host dashboard, and at which tier (spec "Users and
 * tiers"). Both sign-in paths end here with one person and their Meetup
 * member id: a Discord sign-in needs a linked Meetup account (the dashboard
 * is keyed by it); a Meetup sign-in may have no Discord link. A host holds
 * the Guest Host role or has at least one past hosted event, and is on
 * neither blacklist (checked first, before any Meetup read). Before even
 * that, nobody with an active ban on either account gets in, linked or not,
 * so someone banned is never told to link an account. Promoted is a
 * row in promoted_hosts. A linked member who is not a host is a `member`
 * (Wrapped addendum): the member area only.
 */
export async function resolveHost(
  deps: HostResolveDeps,
  who: HostIdentity,
): Promise<HostResolution> {
  let meetupMemberId: string | undefined;
  let discordUserId: string | undefined;
  let alsoDiscordId: string | undefined;
  if ('discordUserId' in who) {
    discordUserId = who.discordUserId;
    meetupMemberId = await deps.meetupIdForDiscord(discordUserId);
  } else {
    ({ meetupMemberId, alsoDiscordId } = who);
    discordUserId = await deps.discordIdForMeetup(meetupMemberId);
  }
  if (
    await deps.isBanned({
      meetupIds: meetupMemberId ? [meetupMemberId] : [],
      discordIds: [...new Set([discordUserId, alsoDiscordId])].filter(
        (id) => id !== undefined,
      ),
    })
  ) {
    return { kind: 'refused', reason: 'banned' };
  }
  if (!meetupMemberId) {
    return { kind: 'refused', reason: 'not-linked' };
  }
  if (isBlacklisted(meetupMemberId, discordUserId)) {
    return {
      kind: 'refused',
      reason: 'blacklisted',
      linked: discordUserId !== undefined,
    };
  }
  let hostedCount: number | undefined;
  const hasRole =
    discordUserId !== undefined && (await deps.hasGuestHostRole(discordUserId));
  if (!hasRole) {
    hostedCount = await deps.pastHostedCount(meetupMemberId);
    if (hostedCount < 1) {
      // Not a host. Linked: a member (Wrapped only). Unlinked: the next
      // step for them is to link, so that is what the refusal says.
      if (discordUserId === undefined) {
        return { kind: 'refused', reason: 'not-linked' };
      }
      return {
        kind: 'member',
        meetupMemberId,
        discordUserId,
        ...(await staffRolesOf(deps, discordUserId)),
      };
    }
  }
  const tier: HostTier = (await deps.isPromoted(meetupMemberId))
    ? 'promoted'
    : 'regular';
  return {
    kind: 'host',
    meetupMemberId,
    ...(discordUserId !== undefined ? { discordUserId } : {}),
    tier,
    ...(hostedCount !== undefined ? { hostedCount } : {}),
    ...(await staffRolesOf(deps, discordUserId)),
  };
}

/**
 * Whether this member is a host to the host site, so its host pages open for
 * them: resolveHost's answer, which is also what puts the role on a session.
 * Whoever sends a host a link asks this first. Rejects when it cannot tell.
 */
export async function isSiteHost(
  deps: Omit<HostResolveDeps, 'staffRoles'>,
  meetupMemberId: string,
): Promise<boolean> {
  const { kind } = await resolveHost(
    { ...deps, staffRoles: undefined },
    { meetupMemberId },
  );
  return kind === 'host';
}

/**
 * The badge's roles: none without a Discord link, and left out (unknown, not
 * none) when the lookup is missing or fails.
 */
async function staffRolesOf(
  deps: HostResolveDeps,
  discordUserId: string | undefined,
): Promise<{ staffRoles?: StaffRole[] }> {
  if (discordUserId === undefined) {
    return { staffRoles: [] };
  }
  if (!deps.staffRoles) {
    return {};
  }
  try {
    return { staffRoles: await deps.staffRoles(discordUserId) };
  } catch {
    return {};
  }
}

/**
 * The tier a request is published at, from the host's resolution now. A
 * member who is not banned, blacklisted or (yet) a host publishes as a
 * regular host: a first-time host's Discord request has no role and no past
 * event, and leadership's approval is the gate. Only a ban or a blacklisting
 * refuses.
 */
export function publishTier(
  resolution: HostResolution,
): HostTier | 'not-a-host' {
  if (resolution.kind === 'host') {
    return resolution.tier;
  }
  if (resolution.kind === 'member') {
    return 'regular';
  }
  return resolution.reason === 'banned' || resolution.reason === 'blacklisted'
    ? 'not-a-host'
    : 'regular';
}
