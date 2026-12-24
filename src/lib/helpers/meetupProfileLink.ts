/**
 * The member number in a link to someone's Meetup profile: on its own, under
 * a group or a locale (meetup.com/<group or locale>/members/<id>/), and with
 * anything after the number. The phone site (m.meetup.com) and a link in angle
 * brackets, as Discord writes one with no preview, count too. Undefined for any
 * other text. Anchored to the start, so the host must be Meetup's own: not a
 * lookalike, and not meetup.com inside another site's address.
 */
export function memberIdInProfileLink(text: string): string | undefined {
  return /^(?:https?:\/\/)?(?:www\.|m\.)?meetup\.com\/(?:[a-z0-9_-]+\/){0,2}members\/([0-9]+)(?:[/?#]|$)/i.exec(
    text.trim().replace(/^<(.*)>$/, '$1'),
  )?.[1];
}
