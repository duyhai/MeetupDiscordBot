import type { HostTier, StaffRole } from '../../lib/hosts/eligibility.js';
import { isStaffRoleList } from '../roleBadges.js';
import { DashboardSession, SessionStoreOptions } from '../session.js';
import { isPayPath } from './returnTo.js';

export const HOST_BASE = '/host';
export const HOST_SESSION_COOKIE = 'host_sid';
/** The MAC domains of the host cookies: a staff cookie never verifies here. */
export const HOST_SID_DOMAIN = 'host-sid';
export const HOST_OAUTH_DOMAIN = 'host-oauth';

/**
 * A host dashboard session. `userId` is the Meetup member id (the host
 * dashboard is keyed by it, since a host may have no linked Discord) and
 * `username` the name shown in the header. `roleCheckedAt` is when the tier
 * was last re-checked.
 */
export interface HostSession extends DashboardSession {
  discordUserId: string | null;
  tier: HostTier;
  /**
   * A host has every page; a member (linked, never hosted) has home and
   * Wrapped. Sessions written before roles existed carry none and are read
   * as hosts: only hosts were admitted then. An attendee (a plain Meetup
   * member who signed in from a pay link) has the pay pages, a small
   * landing page and sign-out, and nothing a host or member has. A leader
   * (Leadership Team, never hosted, accounts not linked: leaderSignIn.ts) has
   * the check-in routes and sign-out, and nothing else.
   */
  role: HostRole;
  via: 'discord' | 'meetup';
  /**
   * An attendee's only: the pay address they signed in from, so the
   * re-check can ask admission again for the same link.
   */
  payPath?: string;
  /**
   * Leadership, Moderator and Organizer, from Discord at sign-in and each
   * re-check: the header badges name them, and nothing is decided by them.
   * Empty when none; absent when unknown (the read failed, or an older
   * session).
   */
  staffRoles?: StaffRole[];
}

export type HostRole = 'host' | 'member' | 'attendee' | 'leader';

const DISCORD_ID = /^[0-9]{17,20}$/;

const isStaffRoles = (v: unknown): boolean =>
  v === undefined || isStaffRoleList(v);

export const HOST_SESSION_OPTIONS: SessionStoreOptions<HostSession> =
  Object.freeze({
    keyPrefix: 'host-session-',
    validAfterPrefix: 'host-user-valid-after-',
    userIdPattern: /^[1-9][0-9]{0,19}$/,
    isExtra: (
      v: Record<string, unknown>,
    ): v is Record<string, unknown> &
      Omit<HostSession, keyof DashboardSession> =>
      (v.discordUserId === null ||
        (typeof v.discordUserId === 'string' &&
          DISCORD_ID.test(v.discordUserId))) &&
      (v.tier === 'regular' || v.tier === 'promoted') &&
      (v.role === undefined ||
        v.role === 'host' ||
        v.role === 'member' ||
        v.role === 'attendee' ||
        // Always known by both accounts.
        (v.role === 'leader' && v.discordUserId !== null)) &&
      // An attendee always carries a real pay address; nobody else has one.
      (v.role === 'attendee'
        ? typeof v.payPath === 'string' && isPayPath(v.payPath)
        : v.payPath === undefined) &&
      isStaffRoles(v.staffRoles) &&
      (v.via === 'discord' || v.via === 'meetup'),
  });
