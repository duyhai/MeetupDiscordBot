/**
 * Whether digits typed as a Meetup member id are as long as a Discord id
 * (17 to 20, no leading zero). Meetup member numbers are far shorter, so it is
 * a Discord id in the wrong field: stored, it would match nobody. Only for
 * what someone types; ids already stored are never checked again.
 */
export function looksLikeDiscordId(text: string): boolean {
  return /^[1-9][0-9]{16,19}$/.test(text);
}

/**
 * Whether the whole text is one Discord account: the bare id (17 to 20
 * digits), a mention (<@id>, <@!id>, @id) or a link to its profile on
 * discord.com, in angle brackets or not. A name with an id in it is not.
 */
export function isDiscordAccount(text: string): boolean {
  const bare = text.trim().replace(/^<(.*)>$/, '$1');
  return (
    /^(?:@!?)?[0-9]{17,20}$/.test(bare) ||
    /^(?:https?:\/\/)?(?:www\.)?discord\.com\/users\/[0-9]{17,20}(?:[/?#]\S*)?$/i.test(
      bare,
    )
  );
}
