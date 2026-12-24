import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { LogEntry, logAlert } from '../../helpers/discordLogger.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { PostgresFeatureFlagRepository } from '../../repositories/postgresFeatureFlagRepository.js';
import { BANNED_TAB_URL } from '../service.js';
import { BanHitKey, BanHitSource } from '../types.js';
import { BanMatch, BanMatchReason, BanSubject } from './match.js';

const logger = new Logger({ name: 'banWatch' });

/** One sighting of someone who matches a ban record. */
export interface BanHit {
  match: BanMatch;
  source: BanHitSource;
  subject: BanSubject;
  /** The Meetup event, for an RSVP. */
  eventId?: string;
}

export interface BanAlertDeps {
  /** Whether the stored ban-watch stage is anything but Off. */
  enabled: () => Promise<boolean>;
  /** True the first time only. */
  claimHit: (key: BanHitKey) => Promise<boolean>;
  /** Whether the post landed. */
  post: (entry: LogEntry) => Promise<boolean>;
}

/** New alerts one call posts; the rest wait for the next run. */
export const BAN_ALERT_CAP = 10;

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const DISCORD_ID = /^[0-9]{17,20}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

const TITLES: Record<BanMatchReason, string> = {
  'meetup-id': 'URGENT: possible banned member',
  'discord-id': 'URGENT: possible banned member',
  name: 'Check: name close to a ban record',
};

const MATCHED_ON: Record<BanMatchReason, string> = {
  'meetup-id': 'Meetup id',
  'discord-id': 'Discord id',
  name: 'Name',
};

const SEEN: Record<BanHitSource, string> = {
  roster: 'is in the Meetup group.',
  rsvp: 'has an RSVP for an upcoming event.',
  pending: 'has asked to join the Meetup group.',
  verify: 'tried to verify on Discord.',
  link: 'linked a Meetup account.',
  'server-join': 'joined the Discord server through the site.',
};

/** Sightings on Discord or the site name the Discord account first. */
const DISCORD_FIRST = new Set<BanHitSource>(['verify', 'link', 'server-join']);

const NO_ACTION = 'The bot has taken no action. A person decides.';

/** The subject's ids, only when they are plain digits (never free text). */
function idsOf(subject: BanSubject): { meetup?: string; discord?: string } {
  return {
    meetup:
      subject.meetupId !== undefined && MEETUP_ID.test(subject.meetupId)
        ? subject.meetupId
        : undefined,
    discord:
      subject.discordId !== undefined && DISCORD_ID.test(subject.discordId)
        ? subject.discordId
        : undefined,
  };
}

/** Which id names the subject in the alert and in its dedupe key. */
function namedBy(hit: BanHit): { kind: 'm' | 'd'; id: string } | undefined {
  const { meetup, discord } = idsOf(hit.subject);
  if (DISCORD_FIRST.has(hit.source) && discord !== undefined) {
    return { kind: 'd', id: discord };
  }
  if (meetup !== undefined) {
    return { kind: 'm', id: meetup };
  }
  return discord === undefined ? undefined : { kind: 'd', id: discord };
}

/**
 * The same ban, source and subject (and event, for an RSVP) are one hit.
 * Undefined when the subject has no usable id: nothing to key it on.
 */
export function banHitKey(hit: BanHit): BanHitKey | undefined {
  const named = namedBy(hit);
  if (named === undefined) {
    return undefined;
  }
  const event =
    hit.source === 'rsvp' &&
    hit.eventId !== undefined &&
    EVENT_ID.test(hit.eventId)
      ? `:e:${hit.eventId}`
      : '';
  return {
    banId: hit.match.banId,
    source: hit.source,
    subjectKey: `${named.kind}:${named.id}${event}`,
  };
}

/**
 * The alert for one hit. Ids, the ban record number and a link only: never a
 * name, a photo, a reason or notes, and never a mention (ids are plain text).
 */
export function banHitEntry(hit: BanHit): LogEntry {
  const { meetup, discord } = idsOf(hit.subject);
  const named = namedBy(hit);
  let who = 'Someone';
  if (named?.kind === 'm') {
    who = `Meetup member ${named.id}`;
  } else if (named?.kind === 'd') {
    who = `Discord user ${named.id}`;
  }
  const fields: NonNullable<LogEntry['fields']> = [
    { name: 'Ban record', value: `#${hit.match.banId}`, inline: true },
    { name: 'Matched on', value: MATCHED_ON[hit.match.reason], inline: true },
  ];
  if (named?.kind === 'd' && meetup !== undefined) {
    fields.push({ name: 'Meetup id', value: meetup, inline: true });
  }
  if (named?.kind === 'm' && discord !== undefined) {
    fields.push({ name: 'Discord id', value: discord, inline: true });
  }
  if (
    hit.source === 'rsvp' &&
    hit.eventId !== undefined &&
    EVENT_ID.test(hit.eventId)
  ) {
    fields.push({ name: 'Event', value: hit.eventId, inline: true });
  }
  fields.push({ name: 'Open', value: BANNED_TAB_URL });
  return {
    title: TITLES[hit.match.reason],
    description: `${who} ${SEEN[hit.source]}\n${NO_ACTION}`,
    fields,
  };
}

/**
 * Posts each hit once, ever. Off: nothing is read, claimed or posted. Past
 * `cap` new alerts in one call, one summary is posted and the rest are left
 * unclaimed, so they come back on the next run. A post that fails keeps its
 * claim: a lost alert is preferred to the same alert every day.
 */
export async function reportBanHits(
  deps: BanAlertDeps,
  hits: readonly BanHit[],
  cap = BAN_ALERT_CAP,
): Promise<{ posted: number; suppressed: number; overCap: number }> {
  const counts = { posted: 0, suppressed: 0, overCap: 0 };
  if (hits.length === 0 || !(await deps.enabled())) {
    return counts;
  }
  let claimed = 0;
  for (const hit of hits) {
    const key = banHitKey(hit);
    if (key === undefined) {
      logger.warn(
        `Ban watch: a ${hit.source} hit on ban ${hit.match.banId} had no usable id`,
      );
    } else if (claimed >= cap) {
      counts.overCap += 1;
    } else {
      // One at a time, in order: the cap counts what was claimed before.
      // eslint-disable-next-line no-await-in-loop
      const first = await deps.claimHit(key);
      if (!first) {
        counts.suppressed += 1;
      } else {
        claimed += 1;
        // eslint-disable-next-line no-await-in-loop
        if (await deps.post(banHitEntry(hit))) {
          counts.posted += 1;
        } else {
          logger.warn(
            `Ban watch: alert not posted for ban ${hit.match.banId} (${hit.source})`,
          );
        }
      }
    }
  }
  if (counts.overCap > 0) {
    await deps.post({
      title: 'Ban watch: more hits than usual',
      description:
        `${counts.overCap} more possible matches were not posted this time. ` +
        `They are checked again on the next run.\n${BANNED_TAB_URL}\n${NO_ACTION}`,
    });
  }
  return counts;
}

/**
 * Whether the ban watch runs at all: the stored stage of the `ban-watch`
 * flag is anything but Off. No database configured means Off.
 */
export async function banWatchEnabled(): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    return false;
  }
  const flags = await PostgresFeatureFlagRepository.instance();
  return (await flags.get('ban-watch')).stage !== 'off';
}

/** Production wiring: the stored flag, the hit table, the bot alerts channel. */
export function productionBanAlertDeps(client: Client): BanAlertDeps {
  return {
    enabled: banWatchEnabled,
    claimHit: async (key) =>
      (await PostgresBanRepository.instance()).claimHit(key),
    // logAlert parses no mentions and sends no content: nobody is pinged.
    post: (entry) => logAlert(client, entry),
  };
}
