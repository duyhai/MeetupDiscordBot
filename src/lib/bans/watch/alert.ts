import { Client } from 'discord.js';
import { Logger } from 'tslog';

import { LogEntry, logAlert } from '../../helpers/discordLogger.js';
import { PostgresBanRepository } from '../../repositories/postgresBanRepository.js';
import { PostgresFeatureFlagRepository } from '../../repositories/postgresFeatureFlagRepository.js';
import { BANNED_TAB_URL } from '../service.js';
import {
  BanHitClaim,
  banHitId,
  BanHitKey,
  banHitPersonId,
  BanHitSource,
  isDiscordSource,
} from '../types.js';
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
  /**
   * Which of these were already alerted, as banHitId: the same sighting, or
   * the same Discord account by another check (see banHitPersonId).
   */
  posted: (keys: readonly BanHitKey[]) => Promise<readonly string[]>;
  /**
   * A token when this caller should post now, undefined otherwise (see the
   * repository's claimHit). The token goes back with markPosted or release.
   */
  claimHit: (hit: BanHitClaim) => Promise<string | undefined>;
  /** The alert landed. */
  markPosted: (key: BanHitKey, token: string) => Promise<void>;
  /** The alert did not land: the next run may take it. */
  release: (key: BanHitKey, token: string) => Promise<void>;
  /** Whether the post landed. */
  post: (entry: LogEntry) => Promise<boolean>;
}

/** New alerts one call posts; the rest wait for the next run. */
export const BAN_ALERT_CAP = 10;
/** Waits between the tries at marking a hit posted once its alert landed. */
const MARK_WAITS_MS = [250, 1000, 3000] as const;
export const BAN_MARK_TRIES = MARK_WAITS_MS.length + 1;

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
  verify: 'tried to verify with a Meetup account.',
  link: 'linked a Meetup account.',
  'server-join': 'is in the Discord server.',
};

const NO_ACTION = 'The bot has taken no action. A person decides.';
const LIKELY_SOMEONE_ELSE =
  'Many members share a name: this is most likely a different person. ' +
  'Compare with the ban record first.';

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
  // Sightings on Discord or the site name the Discord account first.
  if (isDiscordSource(hit.source) && discord !== undefined) {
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
 * The hit as it is stored: its key, what it matched on and the subject's
 * other id, so the same alert can be written again after a failed post.
 */
export function banHitClaim(hit: BanHit): BanHitClaim | undefined {
  const key = banHitKey(hit);
  const named = namedBy(hit);
  if (key === undefined || named === undefined) {
    return undefined;
  }
  const { meetup, discord } = idsOf(hit.subject);
  const otherId = named.kind === 'm' ? discord : meetup;
  return {
    ...key,
    reason: hit.match.reason,
    ...(otherId === undefined ? {} : { otherId }),
  };
}

const STORED_SUBJECT = /^([md]):([0-9]+)(?::e:(.+))?$/;

/** A stored hit back as a hit: banHitEntry of it is the alert first written. */
export function banHitFromClaim(claim: BanHitClaim): BanHit {
  const [, kind, id, eventId] = STORED_SUBJECT.exec(claim.subjectKey) ?? [];
  const subject: BanSubject =
    kind === 'm'
      ? { meetupId: id, discordId: claim.otherId }
      : { discordId: id, meetupId: claim.otherId };
  return {
    match: { banId: claim.banId, reason: claim.reason },
    source: claim.source,
    subject,
    ...(eventId === undefined ? {} : { eventId }),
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
    description: [
      `${who} ${SEEN[hit.source]}`,
      ...(hit.match.reason === 'name' ? [LIKELY_SOMEONE_ELSE] : []),
      NO_ACTION,
    ].join('\n'),
    fields,
  };
}

export interface BanReportCounts {
  posted: number;
  /** Already alerted, or held by another run that is posting it. */
  suppressed: number;
  /** New, and left for a later run by the cap. */
  overCap: number;
  /** Tried and not landed: a later run posts them. */
  failed: number;
  /** Not tried because the run was cancelled: a later run posts them. */
  stopped: number;
}

async function quietly(
  step: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (error: unknown) {
    logger.warn(
      `Ban watch: ${step} failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
}

/**
 * Marks a landed alert posted, trying again a few times: a hit left unmarked
 * would be posted a second time by a later run.
 */
async function markLanded(
  deps: BanAlertDeps,
  claim: BanHitClaim,
  token: string,
): Promise<void> {
  for (let tried = 0; tried < BAN_MARK_TRIES; tried += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await deps.markPosted(claim, token);
      return;
    } catch (error: unknown) {
      logger.warn(
        `Ban watch: marking a hit posted failed for ban ${claim.banId} ` +
          `(${claim.source}), try ${tried + 1} of ${BAN_MARK_TRIES}: ` +
          `${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    if (tried < MARK_WAITS_MS.length) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, MARK_WAITS_MS[tried]);
      });
    }
  }
}

/**
 * Posts each hit once. Off: nothing is read, claimed or posted. A hit is
 * claimed, posted, then marked posted. When the post does not land the claim
 * is released, and a claim whose run died expires, so either way a later run
 * posts it. Only the run holding the claim posts, so two runs at once do not
 * both post; a second alert is possible only when a post outlasts its
 * claim's lease, or lands and every try at marking it fails. A Discord
 * account seen by more than one of the verify, link and server checks is one
 * alert per ban (banHitPersonId). One hit that cannot be claimed (an error)
 * is counted failed and the rest go on. Past `cap` tries in one call, one
 * summary is posted and the rest are left unclaimed for the next run; the
 * summary counts only hits that were never alerted.
 *
 * `signal` is checked before each claim and again before each post. Once it
 * is aborted nothing more is posted, the summary included, and a claim just
 * taken is released for the next run. A post already under way is finished
 * and marked.
 */
export async function reportBanHits(
  deps: BanAlertDeps,
  hits: readonly BanHit[],
  cap = BAN_ALERT_CAP,
  signal?: AbortSignal,
): Promise<BanReportCounts> {
  const counts: BanReportCounts = {
    posted: 0,
    suppressed: 0,
    overCap: 0,
    failed: 0,
    stopped: 0,
  };
  if (hits.length === 0 || !(await deps.enabled())) {
    return counts;
  }
  const seen = new Set<string>();
  const todo: { hit: BanHit; claim: BanHitClaim }[] = [];
  for (const hit of hits) {
    const claim = banHitClaim(hit);
    if (claim === undefined) {
      logger.warn(
        `Ban watch: a ${hit.source} hit on ban ${hit.match.banId} had no usable id`,
      );
    } else if (seen.has(banHitPersonId(claim))) {
      counts.suppressed += 1;
    } else {
      seen.add(banHitPersonId(claim));
      todo.push({ hit, claim });
    }
  }
  if (todo.length === 0) {
    return counts;
  }
  if (signal?.aborted) {
    counts.stopped = todo.length;
    return counts;
  }
  // One read, so a standing hit costs no write and never counts as new.
  // Should it fail, the claim below still stops a second alert.
  let alerted = new Set<string>();
  await quietly('the read of posted hits', async () => {
    alerted = new Set(await deps.posted(todo.map(({ claim }) => claim)));
  });

  /** One hit: claim, post unless cancelled, then mark or release. */
  const attempt = async (hit: BanHit, claim: BanHitClaim): Promise<void> => {
    let token: string | undefined;
    try {
      token = await deps.claimHit(claim);
    } catch (error: unknown) {
      counts.failed += 1;
      logger.warn(
        `Ban watch: claim failed for ban ${claim.banId} (${claim.source}): ` +
          `${error instanceof Error ? error.name : 'Error'}`,
      );
      return;
    }
    if (token === undefined) {
      counts.suppressed += 1;
      return;
    }
    const held = token;
    if (signal?.aborted) {
      counts.stopped += 1;
      await quietly('releasing a hit', () => deps.release(claim, held));
      return;
    }
    let landed = false;
    await quietly('an alert post', async () => {
      landed = await deps.post(banHitEntry(hit));
    });
    if (landed) {
      counts.posted += 1;
      await markLanded(deps, claim, held);
    } else {
      counts.failed += 1;
      logger.warn(
        `Ban watch: alert not posted for ban ${claim.banId} (${claim.source}); a later run posts it`,
      );
      await quietly('releasing a hit', () => deps.release(claim, held));
    }
  };

  let tried = 0;
  for (const { hit, claim } of todo) {
    if (alerted.has(banHitId(claim))) {
      counts.suppressed += 1;
    } else if (signal?.aborted) {
      counts.stopped += 1;
    } else if (tried >= cap) {
      counts.overCap += 1;
    } else {
      // One at a time, in order: the cap counts what was tried before.
      tried += 1;
      // eslint-disable-next-line no-await-in-loop
      await attempt(hit, claim);
    }
  }
  if (counts.overCap > 0 && !signal?.aborted) {
    await quietly('the summary post', () =>
      deps.post({
        title: 'Ban watch: more hits than usual',
        description:
          `${counts.overCap} more possible matches were not posted this time. ` +
          `They are posted on the next runs.\n${BANNED_TAB_URL}\n${NO_ACTION}`,
      }),
    );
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
  const repo = () => PostgresBanRepository.instance();
  return {
    enabled: banWatchEnabled,
    posted: async (keys) => (await repo()).postedHits(keys),
    claimHit: async (hit) => (await repo()).claimHit(hit),
    markPosted: async (key, token) => (await repo()).markHitPosted(key, token),
    release: async (key, token) => (await repo()).releaseHit(key, token),
    // logAlert parses no mentions and sends no content: nobody is pinged.
    post: (entry) => logAlert(client, entry),
  };
}
