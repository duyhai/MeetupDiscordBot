/**
 * Whether digits typed as a Meetup member id are as long as a Discord id
 * (17 to 20, no leading zero). Meetup member numbers are far shorter, so it is
 * a Discord id in the wrong field: stored, it would match nobody. Only for
 * what someone types; ids already stored are never checked again.
 */
export function looksLikeDiscordId(text: string): boolean {
  return /^[1-9][0-9]{16,19}$/.test(text);
}
