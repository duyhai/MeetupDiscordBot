import { randomBytes } from 'node:crypto';

import {
  AttachmentBuilder,
  Client,
  EmbedBuilder,
  TextChannel,
  escapeMarkdown,
} from 'discord.js';
import { Logger } from 'tslog';

import {
  BOT_ACTIVITY_LOG_CHANNEL_ID,
  BOT_ALERTS_CHANNEL_ID,
  EMBED_COLORS,
  MODERATION_LOG_CHANNEL_ID,
} from '../../constants.js';

const logger = new Logger({ name: 'discordLogger' });

export interface LogEntry {
  description?: string;
  fields?: { inline?: boolean; name: string; value: string }[];
  /**
   * The same for every try of one post (at most 25 characters): Discord then
   * posts it once, when the tries are within a few minutes.
   */
  nonce?: string;
  title: string;
}

/** A finished picture to show under an entry (see lib/alertPhotos). */
export interface LogPicture {
  jpeg: Buffer;
  /** For screen readers. Like the picture: no name, reason or note. */
  alt: string;
  /** Text under the entry, above this picture. */
  note?: string;
}

/** The pictures of one message: one embed each, and Discord takes 10. */
export interface LogPictures {
  pictures: readonly LogPicture[];
  /** What to post instead when Discord refuses the pictures. */
  without?: LogEntry;
}

/**
 * Only the error's class name, its code and its HTTP status: a Discord error
 * message can echo what was sent, and a notice's content must stay out of the
 * log. The code (e.g. 50001 Missing Access vs 50013 Missing Permissions) is
 * kept only when it is a number or a short identifier, so it cannot carry text.
 */
function describeSendError(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown error';
  }
  const { code, status } = error as { code?: unknown; status?: unknown };
  const safeCode =
    typeof code === 'number' ||
    (typeof code === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(code))
      ? `[${code}]`
      : '';
  const httpStatus = typeof status === 'number' ? ` (HTTP ${status})` : '';
  return `${error.name}${safeCode}${httpStatus}`;
}

function logPostFailure(channelId: string, entry: LogEntry, error: unknown) {
  // Channel ids are all digits, so they are safe to log.
  logger.warn(
    `Failed to post log entry "${entry.title}" to ${channelId}: ${describeSendError(error)}`,
  );
}

function embedOf(color: number, entry: LogEntry): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(entry.title)
    .setColor(color)
    .setTimestamp(new Date());
  if (entry.description) {
    embed.setDescription(entry.description);
  }
  (entry.fields ?? []).forEach((field) => {
    embed.addFields(field);
  });
  return embed;
}

/** The entry with its first picture, then an embed for each of the others. */
function withPictures(
  color: number,
  entry: LogEntry,
  pictures: readonly LogPicture[],
): { embeds: EmbedBuilder[]; files: AttachmentBuilder[] } {
  const files: AttachmentBuilder[] = [];
  const embeds = pictures.map(({ jpeg, alt, note }, i) => {
    // Only a number: a file's name must say nothing about anyone.
    const name = `photos-${i + 1}.jpg`;
    files.push(new AttachmentBuilder(jpeg, { name, description: alt }));
    const embed =
      i === 0 ? embedOf(color, entry) : new EmbedBuilder().setColor(color);
    if (note !== undefined) {
      embed.addFields({ name: 'In this picture', value: note });
    }
    return embed.setImage(`attachment://${name}`);
  });
  return { embeds, files };
}

/**
 * Whether Discord clearly said no, so that nothing was posted: a 4xx answer,
 * such as a missing permission or a file that is too large. After a timeout
 * or a 5xx nobody knows, and 408 is a timeout too.
 */
function isRefusal(error: unknown): boolean {
  const { status } = (error ?? {}) as { status?: unknown };
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408
  );
}

/**
 * Posts an embed to a log channel. Deliberately swallows every error:
 * Discord logging must never break the command that triggered it.
 *
 * Returns whether the post actually landed. Most callers ignore it -- but a
 * caller that consumed a once-a-day claim to get here needs to know, or an
 * outage silently costs the whole day's digest with no retry.
 *
 * With pictures, the text is sent once more without them only when nothing
 * can have been posted: Discord refused, or the message could not be made.
 */
async function postToChannel(
  client: Client,
  channelId: string,
  color: number,
  entry: LogEntry,
  shown?: LogPictures,
): Promise<boolean> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!(channel instanceof TextChannel)) {
      logger.warn(`Log channel ${channelId} is missing or not a text channel`);
      return false;
    }
    let text = entry;
    let once: { nonce?: string; enforceNonce?: boolean } =
      entry.nonce === undefined
        ? {}
        : { nonce: entry.nonce, enforceNonce: true };
    if (shown !== undefined && shown.pictures.length > 0) {
      text = shown.without ?? entry;
      // discord.js sends again by itself after a timeout or a 5xx. With one
      // number for all tries Discord answers a repeat with the first message.
      once = {
        nonce: entry.nonce ?? randomBytes(12).toString('hex'),
        enforceNonce: true,
      };
      let made: ReturnType<typeof withPictures> | undefined;
      try {
        made = withPictures(color, entry, shown.pictures);
      } catch (error: unknown) {
        logger.warn(
          `Posting without the pictures, which could not be added: ${describeSendError(error)}`,
        );
      }
      if (made !== undefined) {
        try {
          await channel.send({
            ...made,
            ...once,
            allowedMentions: { parse: [] },
          });
          return true;
        } catch (error: unknown) {
          if (!isRefusal(error)) {
            throw error;
          }
          logger.warn(
            `Posting without the pictures, which were refused: ${describeSendError(error)}`,
          );
        }
      }
    }
    await channel.send({
      embeds: [embedOf(color, text)],
      ...once,
      // Nothing this bot logs ever pings (Hai, 2026-10-16): embeds never
      // ping, nothing here sends content, and no mention type is parsed.
      allowedMentions: { parse: [] },
    });
    return true;
  } catch (error) {
    logPostFailure(channelId, entry, error);
    return false;
  }
}

export async function logActivity(
  client: Client,
  entry: LogEntry,
): Promise<boolean> {
  return postToChannel(
    client,
    BOT_ACTIVITY_LOG_CHANNEL_ID,
    EMBED_COLORS.activity,
    entry,
  );
}

/** No-show reports, suspension records, and voids, for staff only. */
export async function logModeration(
  client: Client,
  entry: LogEntry,
): Promise<boolean> {
  return postToChannel(
    client,
    MODERATION_LOG_CHANNEL_ID,
    EMBED_COLORS.activity,
    entry,
  );
}

export async function logAlert(
  client: Client,
  entry: LogEntry,
  shown?: LogPictures,
): Promise<boolean> {
  return postToChannel(
    client,
    BOT_ALERTS_CHANNEL_ID,
    EMBED_COLORS.alert,
    entry,
    shown,
  );
}

/**
 * Titles of the embeds this bot posted among a channel's last `limit`
 * messages, newest first; undefined when they cannot be read (missing Read
 * Message History, Discord down, the bot not logged in yet). Discord returns
 * embeds of the bot's own messages without the MessageContent intent. Never
 * throws; a failure logs only the error's class, code and status.
 */
export async function recentEmbedTitles(
  client: Client,
  channelId: string,
  limit = 50,
): Promise<string[] | undefined> {
  try {
    const self = client.user?.id;
    if (self === undefined) {
      return undefined;
    }
    const channel = await client.channels.fetch(channelId);
    if (!(channel instanceof TextChannel)) {
      return undefined;
    }
    const messages = await channel.messages.fetch({ limit });
    return [...messages.values()]
      .filter((m) => m.author.id === self)
      .flatMap((m) => m.embeds.map((e) => e.title))
      .filter((t): t is string => typeof t === 'string');
  } catch (error) {
    // Channel ids are all digits, so they are safe to log.
    logger.warn(
      `Could not read recent posts in ${channelId}: ${describeSendError(error)}`,
    );
    return undefined;
  }
}

/**
 * Member-typed text (an event title, a host name) for an alert embed: every
 * Discord markdown construct shown as typed, masked links, headings and
 * lists included, which escapeMarkdown leaves alone by default.
 */
export function alertText(text: string): string {
  return escapeMarkdown(text, {
    maskedLink: true,
    heading: true,
    bulletedList: true,
    numberedList: true,
  });
}
