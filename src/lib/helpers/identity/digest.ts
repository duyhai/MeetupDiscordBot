import { Client } from 'discord.js';
import { Logger } from 'tslog';

import {
  drawPhotoChanges,
  IDENTITY_PICTURES_MS,
  ReadThumb,
  readPhotoChanges,
} from '../../alertPhotos/identityPhotos.js';
import { ROWS_PER_PICTURE } from '../../alertPhotos/draw.js';
import {
  alertPhotosEnabled,
  withinPictureTime,
} from '../../alertPhotos/time.js';
import { ApplicationCache } from '../../../util/cache.js';
import { ApplicationIdentityRepository } from '../../../util/identityRepository.js';
import { ApplicationMemberRepository } from '../../../util/memberRepository.js';
import {
  IdentityChangeMetadata,
  IdentityField,
  IdentityPlatform,
} from '../../repositories/identityTypes.js';
import {
  defaultBanPhotoFillDeps,
  runBanPhotoFillSafely,
} from '../../bans/photoFill.js';
import {
  defaultReusedPictureDeps,
  runReusedPictureDailySafely,
} from '../../bans/pictures/daily.js';
import {
  defaultBanWatchDailyDeps,
  runBanWatchDailySafely,
} from '../../bans/watch/daily.js';
import {
  defaultNewMembersDeps,
  finishNewMembersSafely,
  recordNewMembersSafely,
} from '../../bans/watch/newMembers.js';
import { LogEntry, LogPictures, logAlert } from '../discordLogger.js';
import { runMeetupSweep } from './meetupSweep.js';
import {
  IdentityNames,
  displayNameFor,
  escapeDiscordLinkText,
  escapeDiscordText,
  meetupDisplayNameFor,
  meetupProfileUrl,
  visibleSkeleton,
} from './names.js';
import { runIdentitySweep } from './sweep.js';

const logger = new Logger({ name: 'identityDigest' });

// Its own hour, deliberately: the sweep makes a full-guild member pass, and
// two concurrent 2,008-member fetches on a dyno with an R14 history are what
// the separation avoids. (The unlinked digest at 17:00 was the other such pass
// until it was removed on 2026-10-17; report builds keep clear of this hour
// too, see buildSchedule.ts.)
export const IDENTITY_DIGEST_UTC_HOUR = 18; // ≈ 10-11am Pacific

/**
 * Ticks are quarter-hourly, not hourly, and the difference is the whole point
 * of the claim/done split below.
 *
 * `setInterval` is anchored to process boot, so with an hourly tick there is
 * exactly ONE opportunity per process inside the digest hour. A run killed
 * mid-flight therefore had no "next tick" to retry it -- the following tick
 * lands in hour 19 and `shouldRunIdentityDigestNow` rejects it. An expiring
 * lease only helps if something is still checking after it expires.
 *
 * Four opportunities per hour, each a no-op outside hour 18 and each stopped
 * immediately by the done-marker or the live claim inside it, is enough for a
 * lapsed lease to be picked up while costing nothing on a normal day.
 */
const TICK_MS = 15 * 60 * 1000;

/**
 * How long a run may hold the day before another tick may take it over.
 *
 * Sized above a plausible worst-case run (two sequential roster passes over
 * ~8,000 members, ~60 paginated API requests, plus thumbnail fetches: minutes,
 * not tens of minutes) and below the digest hour, so a killed run's lease
 * lapses while ticks are still checking.
 *
 * The residual risk is a run that genuinely exceeds this, where a second tick
 * could start a concurrent pass and post a second digest. That is the right
 * way round: this feature's own failure doctrine already prefers a duplicate
 * row to lost evidence, and a duplicate digest is noise while a skipped day
 * is a change that is never reported at all.
 */
const CLAIM_TTL_SEC = 30 * 60;

/**
 * Long enough to outlast the digest hour comfortably, and set explicitly
 * because neither cache default is safe here: InMemoryCache expires items
 * after 50 minutes, which is shorter than the hour this marker has to cover.
 * The key encodes the date, so a generous value cannot block tomorrow.
 */
const DONE_TTL_SEC = 12 * 60 * 60;

const MAX_DESCRIPTION = 4096; // Discord's hard embed description limit
const MAX_EMBED_TEXT = 6000; // and over all embeds of one message together

/**
 * Caps how many rows a single digest run will read.
 *
 * The high-water mark removed the old ~24h time window, so if `logAlert`
 * fails for a stretch (an outage, a permission change) the mark never
 * advances and the next successful run would otherwise process everything
 * recorded since -- unbounded. Without this cap that blows up the min/max
 * pass below at large sizes. 5000 is comfortably above a busy day's volume
 * and comfortably below where that cost matters.
 */
export const DIGEST_PAGE_LIMIT = 5000;

/**
 * Names are only looked up for rows that can be shown. The embed fits a few
 * dozen rows (the shortest possible row is ~40 characters, so never more
 * than ~100), and rows are shown in order from the first; resolving names
 * for all of DIGEST_PAGE_LIMIT would be thousands of lookups nobody reads.
 */
export const DIGEST_NAME_LOOKUP_LIMIT = 200;

// Short on purpose: every line already carries a platform label (below), so
// these do not need to repeat "Meetup" -- they only need to read as distinct
// from Discord's "user avatar"/"server avatar"/"display name" at a glance.
const FIELD_LABELS: Record<IdentityField, string> = {
  user_avatar: 'user avatar',
  member_avatar: 'server avatar',
  nickname: 'nickname',
  username: 'username',
  global_name: 'display name',
  photo: 'profile photo',
  name: 'name',
};

const PLATFORM_LABELS: Record<IdentityPlatform, string> = {
  discord: 'Discord',
  meetup: 'Meetup',
};

// Fields whose stored value is an opaque id/hash, not human-readable text --
// rendering "old" -> "new" for these would show hashes, not information.
const PHOTO_LIKE_FIELDS = new Set<IdentityField>([
  'user_avatar',
  'member_avatar',
  'photo',
]);

/**
 * Today's claim (held while a digest run is in progress) and completion keys,
 * by UTC date. Exported so the report build job can stay out of the sweep's
 * way without retyping the key names.
 */
export function identityDigestClaimKey(day: string): string {
  return `identity-digest-${day}`;
}

export function identityDigestDoneKey(day: string): string {
  return `identity-digest-done-${day}`;
}

export function shouldRunIdentityDigestNow(now: Date): boolean {
  return now.getUTCHours() === IDENTITY_DIGEST_UTC_HOUR;
}

/**
 * What an organizer may be told about a failure.
 *
 * Errors this codebase composes itself (PaginationCapError,
 * MeetupGroupUnreadableError) mark themselves `organizerSafeMessage` and
 * their text is the actionable part. Everything else -- a graphql-request
 * ClientError above all -- embeds the raw upstream response body, which must
 * never reach Discord, so only the class name is surfaced and the full error
 * goes to the process log.
 */
export function safeErrorSummary(error: unknown): string {
  if (
    error instanceof Error &&
    (error as { organizerSafeMessage?: boolean }).organizerSafeMessage === true
  ) {
    return error.message;
  }
  if (error instanceof Error) {
    return `${error.name} (details in the process log)`;
  }
  return 'unknown error (details in the process log)';
}

/**
 * Runs one reconciliation sweep so that its failure DEGRADES the digest
 * instead of cancelling it.
 *
 * Both sweeps used to run bare inside the claim's try. A single 502 or 429 on
 * one Meetup roster page propagated out, released the claim, and was swallowed
 * by the scheduler's catch -- producing no digest for EITHER platform, no
 * alert, and (because the reporting window only ever moves forward) no later
 * report of the changes that were already recorded. A Meetup outage silently
 * erased a day of Discord monitoring too.
 *
 * Reconciliation is an enhancement to the digest, not a precondition for it:
 * the change log already holds everything the event listeners caught, and the
 * next sweep re-detects whatever this one missed. So a failure here is
 * announced and stepped over.
 */
async function runSweepOrDegrade<T>(
  platform: string,
  client: Client,
  sweep: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await sweep();
  } catch (error: unknown) {
    logger.error(`${platform} identity sweep failed: ${String(error)}`);
    await logAlert(client, {
      title: `${platform} identity sweep failed`,
      description:
        `Today's ${platform} reconciliation pass did not complete: ` +
        `${safeErrorSummary(error)}\n\n` +
        `The rest of the digest is unaffected -- changes already recorded ` +
        `are still reported below, and the next sweep re-checks whatever ` +
        `this pass missed.`,
    });
    return undefined;
  }
}

// Long enough for any real name or nickname; short enough that one hostile
// value cannot crowd every other row out of the embed.
const MAX_VALUE_LENGTH = 100;

/**
 * Who a row is about, readable without relying on Discord's client cache.
 *
 * A mention only renders as a name when the viewer's client happens to have
 * that user cached; otherwise it shows as a raw `<@id>`. So a Discord row
 * keeps the mention (clickable) and adds the stored name as plain text.
 *
 * A Meetup row shows the member's name as a link to their Meetup profile --
 * the id alone told an organizer nothing -- followed by the linked Discord
 * mention when the link table has one. No angle brackets round the url: this
 * goes out in an embed description, and embeds never unfurl link previews.
 *
 * Every name is attacker-controlled and goes through escapeDiscordText (or
 * its link-text variant, inside the masked link).
 */
function subjectFor(
  change: IdentityChangeMetadata,
  meetupToDiscord: Map<string, string>,
  names: IdentityNames,
): string {
  if (change.platform === 'discord') {
    const name = displayNameFor(change, names);
    return name
      ? `<@${change.subjectId}> (${escapeDiscordText(name)})`
      : `<@${change.subjectId}>`;
  }
  const shown = meetupDisplayNameFor(change, names) ?? change.subjectId;
  const url = meetupProfileUrl(change.subjectId);
  const member = url
    ? `[${escapeDiscordLinkText(shown)}](${url})`
    : escapeDiscordText(shown);
  const discordId = meetupToDiscord.get(change.subjectId);
  return discordId ? `${member} (<@${discordId}>)` : member;
}

function quoted(value: string | null): string {
  return value === null || value === undefined
    ? '—'
    : escapeDiscordText(value, MAX_VALUE_LENGTH);
}

/**
 * Sanitising the values for display can erase the very change the row
 * reports: "Bob" -> "Bo<zero-width space>b" would read `"Bob" → "Bob"`. An
 * invisible-character edit made to imitate another member is exactly what
 * this monitor exists to surface, so say that is what happened.
 */
function invisibleOnlyNote(change: IdentityChangeMetadata): string {
  const { oldValue, newValue } = change;
  if (
    typeof oldValue !== 'string' ||
    typeof newValue !== 'string' ||
    oldValue === newValue
  ) {
    return '';
  }
  return visibleSkeleton(oldValue) === visibleSkeleton(newValue)
    ? ' (differs only in invisible characters or spacing)'
    : '';
}

function line(
  change: IdentityChangeMetadata,
  meetupToDiscord: Map<string, string>,
  names: IdentityNames,
): string {
  const time = change.detectedAt.toISOString().slice(11, 16);
  const label = FIELD_LABELS[change.field];
  const platform = PLATFORM_LABELS[change.platform];
  const who = subjectFor(change, meetupToDiscord, names);
  if (PHOTO_LIKE_FIELDS.has(change.field)) {
    return `${time}  ${platform}  ${who}  ${label} changed`;
  }
  return `${time}  ${platform}  ${who}  ${label} "${quoted(
    change.oldValue,
  )}" → "${quoted(change.newValue)}"${invisibleOnlyNote(change)}`;
}

const stamp = (date: Date) => date.toISOString().slice(0, 16).replace('T', ' ');

/** The identity post, with its lines still apart. */
export interface DigestLayout {
  title: string;
  /** The changes that fit, in order; each text ends in a line break. */
  lines: { change: IdentityChangeMetadata; text: string }[];
  /** What follows them: how many did not fit, and the storage. */
  tail: string;
}

export function layOutIdentityDigest(
  changes: IdentityChangeMetadata[],
  stats: { changeCount: number; totalBytes: number },
  meetupToDiscord: Map<string, string>,
  // Defaulted so a caller with no names still renders mentions and ids.
  names: IdentityNames = new Map(),
): DigestLayout | undefined {
  if (changes.length === 0) {
    return undefined;
  }
  const footer = `\n\nStorage: ${stats.changeCount.toLocaleString(
    'en-US',
  )} changes on record, ${Math.round(stats.totalBytes / 1_000_000)} MB`;

  const lines: DigestLayout['lines'] = [];
  let used = footer.length;
  for (const change of changes) {
    const next = `${line(change, meetupToDiscord, names)}\n`;
    // Reserve room for the overflow note (comfortably above its longest
    // realistic length -- "…and 5000 more — run /meetup_identity_report for
    // the full list\n" is 63 characters) so a flood degrades to a truncated
    // digest rather than a rejected one.
    if (used + next.length > MAX_DESCRIPTION - 80) {
      break;
    }
    lines.push({ change, text: next });
    used += next.length;
  }
  const overflow = changes.length - lines.length;
  // The high-water mark still advances past these rows -- they are never
  // shown by a later digest -- so the note points at the one place they are
  // still visible.
  const overflowNote =
    overflow > 0
      ? `…and ${overflow} more — run /meetup_identity_report for the full list\n`
      : '';

  // The actual span of the rows included, not a nominal window. The digest no
  // longer selects by time at all -- it selects by change id -- so quoting a
  // notional 24h window would describe something that is not what was
  // queried. The rows are ordered by id, which is chronological.
  //
  // A single-pass reduce, not Math.min(...times)/Math.max(...times): spread
  // arguments blow the call stack around ~1e5 elements, and DIGEST_PAGE_LIMIT
  // still allows thousands of rows through here in one run.
  const { min: minTime, max: maxTime } = changes.reduce(
    (acc, change) => {
      const t = change.detectedAt.getTime();
      return { min: Math.min(acc.min, t), max: Math.max(acc.max, t) };
    },
    { min: Infinity, max: -Infinity },
  );
  const from = new Date(minTime);
  const to = new Date(maxTime);
  const range =
    from.getTime() === to.getTime()
      ? `at ${stamp(from)} UTC`
      : `${stamp(from)} to ${stamp(to)} UTC`;

  return {
    title: `Identity changes: ${changes.length} ${range}`,
    lines,
    tail: `${overflowNote}${footer}`,
  };
}

const digestEntry = ({ title, lines, tail }: DigestLayout): LogEntry => ({
  title,
  description: `${lines.map(({ text }) => text).join('')}${tail}`,
});

export function formatIdentityDigest(
  ...args: Parameters<typeof layOutIdentityDigest>
): LogEntry | undefined {
  const layout = layOutIdentityDigest(...args);
  return layout && digestEntry(layout);
}

/**
 * The post with picture numbers for these changes, 1 and up. The lines are
 * those of the post without pictures, every one of them. When all the numbers
 * fit, each is at the end of its line. When the post is too full for that,
 * the text stays as it is and a note above each picture says whose photos
 * are in it. `count` is how many got a number: what the notes have no room
 * for either is not shown.
 */
export function numberIdentityDigest(
  layout: DigestLayout,
  ids: readonly string[],
  names: IdentityNames = new Map(),
): { entry: LogEntry; notes: string[]; count: number } {
  const numbers = new Map(ids.map((id, i) => [id, i + 1]));
  const lines = layout.lines.map(({ change, text }) => {
    const number = numbers.get(change.id);
    return number === undefined
      ? { change, text }
      : {
          change,
          text: `${text.trimEnd()}, **picture ${number}**\n`,
        };
  });
  const entry = digestEntry({ ...layout, lines });
  if (entry.description.length <= MAX_DESCRIPTION) {
    return { entry, notes: [], count: ids.length };
  }
  const plain = digestEntry(layout);
  const byId = new Map(layout.lines.map(({ change }) => [change.id, change]));
  const notes: string[] = [];
  // Roomy enough for the title of each note ("In this picture").
  let room =
    MAX_EMBED_TEXT - plain.title.length - plain.description.length - 100;
  let count = 0;
  for (const id of ids) {
    const change = byId.get(id);
    const name =
      change.platform === 'discord'
        ? displayNameFor(change, names)
        : meetupDisplayNameFor(change, names);
    const text = `**${count + 1}** ${escapeDiscordText(name ?? change.subjectId)}, ${FIELD_LABELS[change.field]}\n`;
    room -= text.length;
    if (room < 0) {
      break;
    }
    const page = Math.floor(count / ROWS_PER_PICTURE);
    notes[page] = `${notes[page] ?? ''}${text}`;
    count += 1;
  }
  return { entry: plain, notes, count };
}

/**
 * The post with the before and after photos of its photo changes, or
 * undefined: the `alert-photos` flag is Off, there are none, or they took
 * over IDENTITY_PICTURES_MS or failed. Then the post goes out as it is.
 */
async function picturesFor(
  layout: DigestLayout,
  names: IdentityNames,
  readThumb: ReadThumb,
): Promise<{ entry: LogEntry; shown: LogPictures } | undefined> {
  const photoChanges = layout.lines
    .map(({ change }) => change)
    .filter(({ field }) => PHOTO_LIKE_FIELDS.has(field));
  if (photoChanges.length === 0) {
    return undefined;
  }
  return withinPictureTime(IDENTITY_PICTURES_MS, async (time) => {
    if (!(await alertPhotosEnabled())) {
      return undefined;
    }
    const read = await readPhotoChanges(photoChanges, readThumb, time);
    const { entry, notes, count } = numberIdentityDigest(
      layout,
      read.map(({ id }) => id),
      names,
    );
    if (count === 0) {
      return undefined;
    }
    const drawn = await drawPhotoChanges(read.slice(0, count), time);
    const pictures = drawn.map((picture, i) => ({
      ...picture,
      ...(notes[i] === undefined ? {} : { note: notes[i].trimEnd() }),
    }));
    return { entry, shown: { pictures, without: digestEntry(layout) } };
  });
}

/**
 * The hour-anchored boundary used ONLY on the very first run, before a
 * high-water mark exists.
 *
 * Coverage is otherwise tracked by change id, not by time (see
 * listChangesMetadataAfterId). But the first digest after deploy has no mark
 * to start from, and starting from nothing would report the entire backfill --
 * thousands of rows -- as today's news. So the first run translates this
 * boundary into a starting id once, and every run after it is pure id
 * arithmetic.
 */
export function identityDigestWindow(now: Date): { since: Date; until: Date } {
  const until = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      IDENTITY_DIGEST_UTC_HOUR,
      0,
      0,
      0,
    ),
  );
  return { since: new Date(until.getTime() - 24 * 60 * 60 * 1000), until };
}

export async function runIdentityDigestOnce(client: Client): Promise<void> {
  const repo = await ApplicationIdentityRepository();
  if (!repo) {
    return;
  }

  // Two keys, because "someone is running this" and "this day is finished"
  // are different facts and were previously conflated into one.
  //
  // A single long-lived claim meant a run killed mid-flight consumed the day
  // silently: the claim is only released on a thrown error, and SIGTERM does
  // not throw. Heroku sends SIGTERM on every deploy, and deploys land in the
  // 17:00-19:00 UTC window (mid-morning Pacific) routinely -- so the digest
  // hour is exactly when the process is most likely to be killed.
  //
  // Now: the DONE marker records completion and is checked first, so a
  // finished day never re-runs. The CLAIM is only a lease held while the work
  // is in progress, with a TTL sized to how long the work plausibly takes, so
  // a killed run's claim lapses and a later tick in the same hour picks the
  // day back up.
  const cache = await ApplicationCache();
  const today = new Date().toISOString().slice(0, 10);
  const doneKey = identityDigestDoneKey(today);
  const claimKey = identityDigestClaimKey(today);

  // Completion first. Without this the more frequent ticks below would
  // re-sweep and re-post all afternoon once the lease expired.
  if (await cache.get(doneKey)) {
    return;
  }

  // Claim the day BEFORE the sweep, not after. The sweep is a full
  // 2,008-member pass; running it first means any dyno restart during the
  // digest hour pays for a second full pass whose work is then thrown away
  // at the claim.
  const claimed = await cache.exclusive_set(claimKey, '1', CLAIM_TTL_SEC);
  if (!claimed) {
    return;
  }

  try {
    // Coverage is a high-water mark on the change log's BIGSERIAL id, not a
    // time window.
    //
    // The old window anchored `since` to the fixed digest hour but extended
    // `until` to whenever the sweeps finished, so the span
    // [boundary, sweep-finish] belonged to two consecutive digests at once.
    // Meetup rows are 100% sweep-detected and land squarely in that span, so
    // every Meetup change was reported exactly twice. Narrowing `until` back
    // to the boundary would have swapped double-reporting for a permanent
    // gap. An id mark has no seam to get wrong, and it also removes any
    // dependence on the dyno and Postgres clocks agreeing.
    const stored = await repo.getDigestCursor();
    // First run only: translate the hour boundary into an id, so the first
    // digest after deploy is bounded instead of replaying the whole backfill.
    const afterId =
      stored ??
      (await repo.changeIdBefore(identityDigestWindow(new Date()).since));

    // Reconcile before reading, so the digest includes what the sweeps find
    // as well as anything the event listeners caught. Each sweep is guarded
    // independently: one platform's API being down must not cost the other
    // platform its digest. See runSweepOrDegrade.
    const discord = await runSweepOrDegrade('Discord', client, () =>
      runIdentitySweep(client, 'sweep'),
    );
    const meetup = await runSweepOrDegrade('Meetup', client, () =>
      // Who is new is only known before the sweep stores baselines. If they
      // could not be kept, the answer has the sweep leave them new for the
      // next run. Nothing is read or kept while the `ban-watch` flag is Off.
      runMeetupSweep('sweep', client, (roster) =>
        recordNewMembersSafely(defaultNewMembersDeps(client), roster),
      ),
    );

    // The New members page: old rows out, and one line with today's count.
    // Its own deadline and catch, and only the deleting while `ban-watch` is
    // Off.
    await finishNewMembersSafely(defaultNewMembersDeps(client));

    // Missing ban photos, from the roster just fetched. A failed Discord
    // sweep means the guild cache may be partial, so the fill must not
    // treat a linked member missing from it as gone. Its own 90 s
    // deadline and catch: it can neither delay the digest past that nor
    // break it. Before the ceiling: the fill records no changes; running it
    // first only lets today's ceiling include events that arrive during it.
    try {
      await runBanPhotoFillSafely(
        defaultBanPhotoFillDeps(client),
        meetup?.roster,
        discord !== undefined,
      );
    } catch (error: unknown) {
      logger.warn(
        `Ban photo fill could not start: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }

    // The ban watch: the same roster, upcoming RSVPs and pending join
    // requests against the ban list. It only reports, and with the
    // `ban-watch` flag Off it reads nothing. Its own 60 s deadline and
    // catch, like the fill above: it can neither delay the digest past that
    // nor break it. A failed Meetup sweep leaves no roster; the rest of the
    // check still runs.
    try {
      await runBanWatchDailySafely(
        defaultBanWatchDailyDeps(client),
        meetup?.roster,
      );
    } catch (error: unknown) {
      logger.warn(
        `Ban watch could not start: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }

    // Fix the ceiling BEFORE reading the rows. Advancing to "the highest id
    // that exists when the digest finishes" instead would silently skip any
    // gateway event recorded between the read and the write -- a change that
    // is then never reported by any digest, which is the one outcome this
    // feature cannot tolerate. Anything above the ceiling simply waits for
    // tomorrow.
    const ceiling = await repo.maxChangeId();
    const changes = ceiling
      ? await repo.listChangesMetadataAfterId(
          afterId,
          ceiling,
          DIGEST_PAGE_LIMIT,
        )
      : [];
    const stats = await repo.storageStats();

    // Built fresh each run rather than cached: a link created between
    // yesterday's digest and today's should resolve today, not tomorrow.
    const memberRepo = await ApplicationMemberRepository();
    const members = await memberRepo.listAll();
    const meetupToDiscord = new Map<string, string>();
    for (const member of members) {
      if (member.meetupId) {
        meetupToDiscord.set(member.meetupId, member.discordUserId);
      }
    }

    // Names make the rows readable; they are not evidence. A failed lookup
    // degrades to mentions and ids rather than costing the day's digest.
    let names: IdentityNames = new Map();
    try {
      names = await repo.listIdentityNames(
        changes.slice(0, DIGEST_NAME_LOOKUP_LIMIT),
      );
    } catch (error: unknown) {
      logger.error(`Identity name lookup failed: ${String(error)}`);
    }

    const layout = layOutIdentityDigest(changes, stats, meetupToDiscord, names);
    if (layout) {
      const pictured = await picturesFor(layout, names, (id, side) =>
        repo.getChangeThumb(id, side),
      );
      // logAlert swallows every error by design, so an outage or a permission
      // change would otherwise leave the claim consumed, a success logged, no
      // digest, and no retry. Verify the post landed.
      const posted = await (pictured
        ? logAlert(client, pictured.entry, pictured.shown)
        : logAlert(client, digestEntry(layout)));
      if (!posted) {
        throw new Error(
          'identity digest could not be posted to the alerts channel',
        );
      }
    }
    // Advance to the id of the LAST ROW ACTUALLY RETURNED, not the
    // pre-computed ceiling: DIGEST_PAGE_LIMIT can cap the read below the
    // ceiling, and advancing past rows that were never read would skip them
    // forever, since the mark only moves forward. When nothing was returned
    // (a quiet stretch, or the range above the mark is empty) the ceiling is
    // exactly what was covered, so it is the correct value to fall back to.
    //
    // Advance the mark only once the digest has demonstrably been delivered.
    // Ordered before the done-marker on purpose: if this write fails, the run
    // throws, the day stays unfinished, and a retry reports the same rows
    // again. Duplicating a digest is recoverable by reading it twice; losing
    // the rows is not recoverable at all.
    const advanceTo =
      changes.length > 0 ? changes[changes.length - 1].id : ceiling;
    if (advanceTo) {
      await repo.setDigestCursor(advanceTo);
    }

    // The day is finished. Written on a silent day too: nothing was posted,
    // but the work was done and redoing two full roster passes to re-discover
    // that nothing changed is pure waste.
    //
    // Written only here, after the post is confirmed landed, so every path
    // that throws above leaves the day unfinished and retryable.
    await cache.set(doneKey, '1', DONE_TTL_SEC);
    logger.info(`Identity digest ran: ${changes.length} changes`);

    // The reused-picture check, on the same roster (flag `reused-picture`,
    // Off by default). After the day is marked done, so it can neither delay
    // the digest nor make it run again. Its own 5 minute deadline and catch.
    try {
      await runReusedPictureDailySafely(
        defaultReusedPictureDeps(client),
        meetup?.roster,
      );
    } catch (error: unknown) {
      logger.warn(
        `Reused picture check could not start: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
  } catch (error) {
    // Release the lease so a later tick inside the digest hour retries.
    // Guard the release itself: if the cache is unavailable, `remove` can
    // throw too, and letting that escape would replace the original failure
    // with a cache error while still leaving the claim consumed.
    try {
      await cache.remove(claimKey);
    } catch (releaseError) {
      logger.error(
        `Failed to release identity digest claim: ${String(releaseError)}`,
      );
    }
    throw error;
  }
}

export function startIdentityDigestScheduler(client: Client): void {
  const tick = () => {
    if (!shouldRunIdentityDigestNow(new Date())) {
      return;
    }
    runIdentityDigestOnce(client).catch((error) =>
      logger.error(`Identity digest failed: ${String(error)}`),
    );
  };
  tick();
  setInterval(tick, TICK_MS);
}
