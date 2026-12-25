import { withoutAngleBrackets } from './meetupProfileLink.js';

/**
 * Whether digits typed as a Meetup member id are as long as a Discord id
 * (17 to 20, no leading zero). Meetup member numbers are far shorter, so it is
 * a Discord id in the wrong field: stored, it would match nobody. Only for
 * what someone types; ids already stored are never checked again.
 */
export function looksLikeDiscordId(text: string): boolean {
  return /^[1-9][0-9]{16,19}$/.test(text);
}

/** After a profile link's host: the id, then nothing that belongs to it. */
const USER_PATH = /^\/users\/([0-9]{17,20})(?:[/?#]\S*)?$/i;
/** Discord's own hosts, and the app's own links (discord://-/users/<id>). */
const HOST =
  /^(?:(?:https?:\/\/)?(?:www\.|ptb\.|canary\.)?discord(?:app)?\.com|discord:\/\/(?:-|discord(?:app)?\.com)?)(?=\/)/i;

/**
 * The Discord id when the whole text is one Discord account: the bare id (17
 * to 20 digits), a mention (<@id>, <@!id>, @id) or a link to its profile, in
 * angle brackets or not. Undefined for any other text, a name with an id in
 * it included.
 */
export function discordIdIn(text: string): string | undefined {
  const bare = withoutAngleBrackets(text.trim());
  const host = HOST.exec(bare)?.[0];
  return (
    host === undefined
      ? /^(?:@!?)?([0-9]{17,20})$/.exec(bare)
      : USER_PATH.exec(bare.slice(host.length))
  )?.[1];
}
