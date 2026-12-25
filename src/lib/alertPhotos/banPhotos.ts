import { Client } from 'discord.js';

import { GUILD_ID } from '../../constants.js';
import { fetchBytesCappedOutcome } from '../../util/boundedFetch.js';
import { isBanPhotoSourceUrl } from '../bans/photoFill.js';
import { PICTURE_MAX_BYTES } from '../bans/pictures/pictureHash.js';
import { BanSubject } from '../bans/watch/match.js';
import { LogPicture } from '../helpers/discordLogger.js';
import { avatarThumbUrl } from '../helpers/identity/snapshot.js';
import { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import { PostgresIdentityRepository } from '../repositories/postgresIdentityRepository.js';
import { BAN_SIDE, drawBanPicture, readSquare } from './draw.js';
import { alertPhotosEnabled, orNothing, PictureTime } from './time.js';

/** All downloads of one alert together; its drawing needs what is left. */
export const BAN_DOWNLOADS_MS = 1200;
/** Left alone by the downloads, for reading and drawing. */
const DRAWING_MS = 1600;

/** A Discord account's current picture: where it is, and the small copies kept. */
export interface DiscordPicture {
  urls: readonly string[];
  stored: readonly Buffer[];
}

export interface BanPhotoDeps {
  enabled: () => Promise<boolean>;
  banPhoto: (banId: number) => Promise<Buffer | undefined>;
  meetupPhoto: (meetupId: string) => Promise<Buffer | undefined>;
  discordPhoto: (discordId: string) => Promise<DiscordPicture | undefined>;
  fetchBytes: (
    url: string,
    timeoutMs: number,
  ) => Promise<Buffer | 'too-large' | null>;
}

/**
 * The picture for one ban alert: the ban record's photo beside the person's
 * current one, for staff to compare. It says nothing about whether they
 * match. Undefined while the flag is Off, or when neither can be shown.
 *
 * `photoUrls` are the Meetup addresses today's read gave for the person, in
 * memory only. Else, or when they do not download, the copies on file.
 * Meetup comes before Discord.
 */
export async function banAlertPicture(
  deps: BanPhotoDeps,
  banId: number,
  subject: BanSubject,
  photoUrls: readonly string[],
  time: PictureTime,
): Promise<LogPicture | undefined> {
  if (!(await deps.enabled())) {
    return undefined;
  }
  time.check();
  const square = async (
    bytes: Buffer | undefined,
  ): Promise<Buffer | undefined> => {
    time.check();
    return bytes && readSquare(bytes, BAN_SIDE, time);
  };

  const onRecord = await orNothing('the ban photo', () => deps.banPhoto(banId));
  const ban = await square(onRecord.value);

  const downloadsEnd = Date.now() + BAN_DOWNLOADS_MS;
  /** The first of these that downloads and can be read. */
  const download = async (
    urls: readonly string[],
  ): Promise<Buffer | undefined> => {
    for (const url of urls) {
      const ms = Math.min(
        downloadsEnd - Date.now(),
        time.leftMs() - DRAWING_MS,
      );
      if (ms > 0) {
        // One at a time: the first that does is the only one needed.
        // eslint-disable-next-line no-await-in-loop
        const body = await deps.fetchBytes(url, Math.ceil(ms));
        // eslint-disable-next-line no-await-in-loop
        const made = Buffer.isBuffer(body) ? await square(body) : undefined;
        if (made !== undefined) {
          return made;
        }
      }
    }
    return undefined;
  };

  const { meetupId, discordId } = subject;
  let person: Buffer | undefined;
  let from = 'Meetup';
  if (meetupId !== undefined) {
    person =
      (await download(photoUrls)) ??
      (await square(
        (await orNothing('a Meetup photo', () => deps.meetupPhoto(meetupId)))
          .value,
      ));
  }
  if (person === undefined && discordId !== undefined) {
    from = 'Discord';
    const { value } = await orNothing('a Discord photo', () =>
      deps.discordPhoto(discordId),
    );
    person = await download(value?.urls ?? []);
    for (const copy of value?.stored ?? []) {
      // eslint-disable-next-line no-await-in-loop -- the first that can be read
      person ??= await square(copy);
    }
  }
  if (ban === undefined && person === undefined) {
    return undefined;
  }
  const noBanPhoto = !onRecord.failed && onRecord.value === undefined;
  const banWord = noBanPhoto ? 'ban-none' : 'ban-unavailable';
  const banAlt = noBanPhoto
    ? 'no photo on the ban record'
    : 'the photo on the ban record is not available';
  return {
    jpeg: await drawBanPicture(
      ban ?? banWord,
      person ?? 'ban-unavailable',
      time,
    ),
    alt:
      `Left: ${ban ? 'the photo on the ban record' : banAlt}. ` +
      `Right: ${person ? `this person's ${from} picture` : 'no picture of this person is available'}.`,
  };
}

/** Production wiring: stored photos, and capped downloads from two hosts. */
export function defaultBanPhotoDeps(client: Client): BanPhotoDeps {
  return {
    enabled: alertPhotosEnabled,
    banPhoto: async (banId) =>
      (await PostgresBanRepository.instance()).getPhoto(banId),
    meetupPhoto: async (meetupId) =>
      (await PostgresIdentityRepository.instance()).getMeetupPhoto(meetupId),
    discordPhoto: async (discordId) => {
      const kept = await (
        await PostgresIdentityRepository.instance()
      ).getSnapshot(GUILD_ID, discordId);
      // Someone who just joined may not be on file yet; asks Discord nothing.
      const here = client.guilds?.cache
        ?.get(GUILD_ID)
        ?.members.cache.get(discordId);
      const server = here ? here.avatar : kept?.memberAvatarHash;
      const own = here ? here.user.avatar : kept?.userAvatarHash;
      // A copy on file only while it is still the picture they have.
      const copyOf = (
        hash: string | null | undefined,
        keptHash: string | null | undefined,
        copy: Buffer | null | undefined,
      ): Buffer[] => {
        const same = Boolean(hash) && hash === keptHash;
        return same && copy ? [copy] : [];
      };
      const address = (
        field: 'member_avatar' | 'user_avatar',
        hash: string | null | undefined,
      ): string[] => {
        return hash
          ? [avatarThumbUrl(discordId, field, hash, GUILD_ID, 256)]
          : [];
      };
      return {
        urls: [
          ...address('member_avatar', server),
          ...address('user_avatar', own),
        ],
        stored: [
          ...copyOf(server, kept?.memberAvatarHash, kept?.memberAvatarThumb),
          ...copyOf(own, kept?.userAvatarHash, kept?.userAvatarThumb),
        ],
      };
    },
    fetchBytes: async (url, timeoutMs) => {
      return isBanPhotoSourceUrl(url)
        ? fetchBytesCappedOutcome(url, PICTURE_MAX_BYTES, timeoutMs)
        : null;
    },
  };
}
