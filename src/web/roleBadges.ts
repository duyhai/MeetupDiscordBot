import { SERVER_ROLES } from '../constants.js';
import type { HostTier, StaffRole } from '../lib/hosts/eligibility.js';
import { SafeHtml, html } from './html.js';

/**
 * The role badges in both sites' headers. Labels only: no access decision
 * reads them, and Discord roles that could not be read are never guessed.
 */

/** The Discord roles a badge names, in the order the badges read. */
const STAFF_ROLES: readonly { role: StaffRole; id: string; label: string }[] = [
  { role: 'leadership', id: SERVER_ROLES.leadership, label: 'Leadership' },
  { role: 'moderator', id: SERVER_ROLES.moderator, label: 'Moderator' },
  { role: 'organizer', id: SERVER_ROLES.organizer, label: 'Organizer' },
];

/** The staff roles among a member's Discord role ids. */
export const staffRolesIn = (roleIds: readonly string[]): StaffRole[] =>
  STAFF_ROLES.filter(({ id }) => roleIds.includes(id)).map(({ role }) => role);

/** A stored value that is a list of known staff roles, and nothing else. */
export const isStaffRoleList = (value: unknown): value is StaffRole[] =>
  Array.isArray(value) &&
  value.every((item) => STAFF_ROLES.some(({ role }) => role === item));

const okBadge = (label: string) => html`<span class="badge ok">${label}</span>`;
const neutralBadge = (label: string) =>
  html`<span class="badge neutral">${label}</span>`;

const staffLabels = (staffRoles: readonly StaffRole[]) =>
  STAFF_ROLES.filter(({ role }) => staffRoles.includes(role)).map(({ label }) =>
    okBadge(label),
  );

function group(badges: SafeHtml[]): SafeHtml | '' {
  return badges.length > 0 ? html`<span class="roles">${badges}</span>` : '';
}

/** The staff dashboard's: the Discord roles alone. */
export function staffBadges(
  staffRoles: readonly StaffRole[] | undefined,
): SafeHtml | '' {
  return group(staffLabels(staffRoles ?? []));
}

/**
 * The host site's: the Discord roles, then Community Host when promoted;
 * with none of those, Guest Host, or Member for someone who never hosted.
 * Without staffRoles (an older session, or a read that failed) only
 * Community Host can show: it comes from our database, while the Discord
 * roles, and so "none of those", are unknown.
 */
export function hostBadges(user: {
  role?: 'host' | 'member' | 'attendee' | 'leader';
  tier?: HostTier;
  staffRoles?: readonly StaffRole[];
}): SafeHtml | '' {
  const badges = staffLabels(user.staffRoles ?? []);
  if (user.tier === 'promoted') {
    badges.push(okBadge('Community Host'));
  }
  // An attendee is neither: no badge says what they are not.
  if (badges.length === 0 && user.staffRoles && user.role !== 'attendee') {
    badges.push(neutralBadge(user.role === 'member' ? 'Member' : 'Guest Host'));
  }
  return group(badges);
}
