import { SERVER_ROLES } from '../constants.js';
import type { HostTier, StaffRole } from '../lib/hosts/eligibility.js';
import { SafeHtml, html } from './html.js';

/**
 * The role badges in both sites' headers. Labels only: no access decision
 * reads them, and roles that could not be read show no badge at all.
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

export const isStaffRole = (value: unknown): value is StaffRole =>
  STAFF_ROLES.some(({ role }) => role === value);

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
 * Without staffRoles (an older session, or a read that failed) there is no
 * badge: "none of those" is then unknown, so any label would be a guess.
 */
export function hostBadges(user: {
  role?: 'host' | 'member';
  tier?: HostTier;
  staffRoles?: readonly StaffRole[];
}): SafeHtml | '' {
  if (!user.staffRoles) {
    return '';
  }
  const badges = staffLabels(user.staffRoles);
  if (user.tier === 'promoted') {
    badges.push(okBadge('Community Host'));
  }
  if (badges.length === 0) {
    badges.push(neutralBadge(user.role === 'member' ? 'Member' : 'Guest Host'));
  }
  return group(badges);
}
