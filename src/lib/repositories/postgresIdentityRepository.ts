import pg from 'pg';
import { Logger } from 'tslog';

import Configuration from '../../configuration.js';
import { GUILD_ID } from '../../constants.js';
import {
  MeetupBaselineThumbs,
  MeetupSnapshot,
  StoredMeetupSnapshot,
} from '../helpers/identity/meetupSnapshot.js';
import {
  IdentityNames,
  IdentitySubject,
  discordDisplayName,
  identityNameKey,
  sanitizeDisplayText,
} from '../helpers/identity/names.js';
import {
  DASHBOARD_CONNECTION_TIMEOUT_MS,
  limitedRead,
  ReadLimit,
} from './dashboardPool.js';
import {
  ChangeSource,
  ChangeThumbMap,
  IdentityBaselineThumbs,
  IdentityChange,
  IdentityChangeMetadata,
  IdentityChangeRecord,
  IdentityField,
  IdentityPlatform,
  IdentitySnapshot,
  StoredIdentitySnapshot,
  WritableChangeSource,
} from './identityTypes.js';
import { migrateIdentitySchema } from './identitySchema.js';

const logger = new Logger({ name: 'PostgresIdentityRepository' });

/**
 * The digest's high-water mark: the id of the last change already reported.
 *
 * In Postgres rather than the cache, deliberately. Both cache backends expire
 * entries -- Redis after 12 hours, the in-memory one after 50 minutes -- and
 * the digest runs 24 hours apart, so a cached mark would be gone every single
 * time it was needed. A long explicit TTL would still be subject to eviction
 * on a small Redis plan. Keeping the mark in the same store as the rows it
 * refers to also means the two can never disagree about what exists.
 */
const DIGEST_CURSOR_KEY = 'identity-digest-last-id';

/**
 * Every read that feeds the digest or the report is restricted to the scopes
 * this bot actually monitors.
 *
 * The guild's own `guildMemberUpdate` handler already returns early unless
 * `after.guild.id === GUILD_ID`, but nothing downstream enforced the same
 * boundary: a row written under any other scope -- a test server, a staging
 * guild, a second Meetup group, or leftovers from an earlier configuration --
 * would be reported to these organizers as if it were theirs. Filtering at
 * the query keeps the write path's guarantee true on the read path too.
 */
const SCOPE_FILTER = `(platform, scope_id) IN (('discord', $DISCORD_SCOPE),
                                               ('meetup', $MEETUP_SCOPE))`;

/**
 * Builds the scope predicate with placeholders numbered from `next`, plus the
 * two values to append to the parameter list. Written this way so each query
 * can position its own parameters first and still share one definition of
 * "in scope".
 */
function scopeClause(next: number): { sql: string; params: string[] } {
  return {
    sql: SCOPE_FILTER.replace('$DISCORD_SCOPE', `$${next}`).replace(
      '$MEETUP_SCOPE',
      `$${next + 1}`,
    ),
    params: [GUILD_ID, Configuration.meetup.groupId],
  };
}

/** A Discord or Meetup member id: digits only. */
const SUBJECT_ID = /^[0-9]{1,20}$/;
/** A change row id: digits only, and at most 18 so it always fits a bigint. */
const CHANGE_ID = /^[0-9]{1,18}$/;
const PAGE_LIMIT = 50;
/**
 * The largest stored thumbnail the dashboard will read (256 KB). Real ones
 * are ~2-4 KB; anything larger is never sent to Node, so it is a 404.
 */
export const MAX_THUMB_BYTES = 262144;

/** A dashboard list row: metadata plus whether each thumbnail exists, never the bytes. */
export interface IdentityChangeListItem extends IdentityChangeMetadata {
  hasOldThumb: boolean;
  hasNewThumb: boolean;
}

/** The identity page's filters. Every field is optional; a malformed one is a RangeError, never SQL. */
export interface IdentityChangeFilter {
  from?: Date;
  to?: Date;
  platform?: IdentityPlatform;
  /** ^[0-9]{1,20}$ */
  subjectId?: string;
  /** ^[0-9]{1,18}$, keyset: only rows with id < beforeId. */
  beforeId?: string;
  /** 1..50 (default and anything else: 50). */
  limit?: number;
}

const isValidDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

interface SnapshotRow {
  scope_id: string;
  discord_user_id: string;
  username: string | null;
  global_name: string | null;
  nickname: string | null;
  user_avatar_hash: string | null;
  member_avatar_hash: string | null;
  user_avatar_thumb: Buffer | null;
  member_avatar_thumb: Buffer | null;
}

interface MetadataRow {
  id: string;
  platform: IdentityPlatform;
  scope_id: string;
  subject_id: string;
  field: IdentityField;
  old_value: string | null;
  new_value: string | null;
  detected_at: Date;
  source: ChangeSource;
}

interface ChangeRow extends MetadataRow {
  old_thumb: Buffer | null;
  new_thumb: Buffer | null;
}

interface MeetupSnapshotRow {
  scope_id: string;
  meetup_member_id: string;
  name: string | null;
  username: string | null;
  photo_id: string | null;
  photo_thumb: Buffer | null;
}

function toSnapshot(row: SnapshotRow): StoredIdentitySnapshot {
  return {
    scopeId: row.scope_id,
    discordUserId: row.discord_user_id,
    username: row.username,
    globalName: row.global_name,
    nickname: row.nickname,
    userAvatarHash: row.user_avatar_hash,
    memberAvatarHash: row.member_avatar_hash,
    userAvatarThumb: row.user_avatar_thumb,
    memberAvatarThumb: row.member_avatar_thumb,
  };
}

function toMeetupSnapshot(row: MeetupSnapshotRow): StoredMeetupSnapshot {
  return {
    scopeId: row.scope_id,
    meetupMemberId: row.meetup_member_id,
    name: row.name,
    username: row.username,
    photoId: row.photo_id,
    photoThumb: row.photo_thumb,
  };
}

function toChangeMetadata(row: MetadataRow): IdentityChangeMetadata {
  return {
    id: row.id,
    platform: row.platform,
    scopeId: row.scope_id,
    subjectId: row.subject_id,
    field: row.field,
    oldValue: row.old_value,
    newValue: row.new_value,
    detectedAt: row.detected_at,
    source: row.source,
  };
}

function toChangeRecord(row: ChangeRow): IdentityChangeRecord {
  return {
    ...toChangeMetadata(row),
    oldThumb: row.old_thumb,
    newThumb: row.new_thumb,
  };
}

export class PostgresIdentityRepository {
  private pool: pg.Pool;

  private schemaEnsured: Promise<void> | undefined;

  private static singleton: PostgresIdentityRepository;

  private constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        'PostgresIdentityRepository requires DATABASE_URL to be set',
      );
    }
    const isLocal =
      connectionString.includes('localhost') ||
      connectionString.includes('127.0.0.1');
    this.pool = new pg.Pool({
      connectionString,
      // The member repository already takes 5 of essential-0's 20
      // connections, and a deploy briefly doubles both across overlapping
      // dynos; the backfill script also opens its own pool on top of
      // whatever's running. 2 leaves enough headroom for all of that at once.
      max: 2,
      // Heroku Postgres requires TLS but uses certs node rejects by default
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
      // A connection that opens but never answers gives its place back.
      connectionTimeoutMillis: DASHBOARD_CONNECTION_TIMEOUT_MS,
      allowExitOnIdle: true, // lets test processes exit cleanly instead of waiting on idle clients
    });
    // Heroku recycles idle connections; pg.Pool is an EventEmitter, so without
    // a listener the resulting 'error' event would crash the whole process --
    // taking onboarding and OAuth down with identity monitoring. Learned in
    // production on the member repository; the same pattern applies here.
    this.pool.on('error', (error) => {
      logger.error(`Postgres pool error: ${String(error)}`);
    });
  }

  static async instance(): Promise<PostgresIdentityRepository> {
    if (!PostgresIdentityRepository.singleton) {
      PostgresIdentityRepository.singleton = new PostgresIdentityRepository();
    }
    await PostgresIdentityRepository.singleton.ensureSchema();
    return PostgresIdentityRepository.singleton;
  }

  private async ensureSchema(): Promise<void> {
    if (this.schemaEnsured === undefined) {
      this.schemaEnsured = this.runSchemaMigration().then(() => {
        logger.info('member_identity schema ensured');
      });
    }
    try {
      await this.schemaEnsured;
    } catch (error) {
      // Never cache a rejection: a Postgres blip at boot would otherwise
      // poison the singleton for the life of the dyno, so the sweep, the
      // digest and the report all fail permanently until someone restarts.
      this.schemaEnsured = undefined; // retry on next call
      throw error;
    }
  }

  /**
   * Creates or migrates the schema on one dedicated connection: the
   * migration is a multi-statement transaction, and BEGIN/COMMIT issued
   * through pool.query could land on different connections. See
   * identitySchema.ts -- the migration is one-way.
   */
  private async runSchemaMigration(): Promise<void> {
    const client = await this.pool.connect();
    let failure: unknown;
    try {
      await migrateIdentitySchema(client, GUILD_ID);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // A connection that failed mid-transaction is discarded rather than
      // returned: if even the ROLLBACK did not get through, reusing it would
      // hand the next query an aborted transaction.
      client.release(failure instanceof Error ? failure : undefined);
    }
  }

  async getSnapshot(
    scopeId: string,
    discordUserId: string,
  ): Promise<StoredIdentitySnapshot | undefined> {
    const result = await this.pool.query<SnapshotRow>(
      'SELECT * FROM member_identity WHERE scope_id = $1 AND discord_user_id = $2',
      [scopeId, discordUserId],
    );
    const row = result.rows[0];
    return row ? toSnapshot(row) : undefined;
  }

  /**
   * Upserts a baseline. `thumbs` is separate from the snapshot because a
   * snapshot is derived purely from Discord's own data, while the thumbs are
   * bytes we fetched and keep.
   *
   * A thumb column is written ONLY when its key is present in `thumbs`; the
   * CASE guards, not COALESCE, so an explicit `null` can still clear one. The
   * distinction is load-bearing in both directions: every nickname-only
   * update passes no thumbs at all and must leave the stored images alone,
   * while an avatar change whose fetch failed must not leave the superseded
   * image sitting under the new hash.
   */
  async putSnapshot(
    snapshot: IdentitySnapshot,
    thumbs: IdentityBaselineThumbs = {},
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO member_identity (scope_id, discord_user_id, username,
         global_name, nickname, user_avatar_hash, member_avatar_hash,
         user_avatar_thumb, member_avatar_thumb, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (scope_id, discord_user_id) DO UPDATE SET
         username = EXCLUDED.username,
         global_name = EXCLUDED.global_name,
         nickname = EXCLUDED.nickname,
         user_avatar_hash = EXCLUDED.user_avatar_hash,
         member_avatar_hash = EXCLUDED.member_avatar_hash,
         user_avatar_thumb = CASE WHEN $10::boolean
           THEN EXCLUDED.user_avatar_thumb
           ELSE member_identity.user_avatar_thumb END,
         member_avatar_thumb = CASE WHEN $11::boolean
           THEN EXCLUDED.member_avatar_thumb
           ELSE member_identity.member_avatar_thumb END,
         updated_at = now()`,
      [
        snapshot.scopeId,
        snapshot.discordUserId,
        snapshot.username,
        snapshot.globalName,
        snapshot.nickname,
        snapshot.userAvatarHash,
        snapshot.memberAvatarHash,
        thumbs.userAvatarThumb ?? null,
        thumbs.memberAvatarThumb ?? null,
        'userAvatarThumb' in thumbs,
        'memberAvatarThumb' in thumbs,
      ],
    );
  }

  async getMeetupSnapshot(
    scopeId: string,
    meetupMemberId: string,
  ): Promise<StoredMeetupSnapshot | undefined> {
    const result = await this.pool.query<MeetupSnapshotRow>(
      'SELECT * FROM meetup_identity WHERE scope_id = $1 AND meetup_member_id = $2',
      [scopeId, meetupMemberId],
    );
    const row = result.rows[0];
    return row ? toMeetupSnapshot(row) : undefined;
  }

  /** Which of these Meetup ids have a stored baseline: the bot saw them before. */
  async knownMeetupIds(
    scopeId: string,
    memberIds: readonly string[],
  ): Promise<Set<string>> {
    const result = await this.pool.query<{ meetup_member_id: string }>(
      `SELECT meetup_member_id FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = ANY($2::text[])`,
      [scopeId, memberIds],
    );
    return new Set(result.rows.map((row) => row.meetup_member_id));
  }

  /**
   * The stored name of each of these Meetup members, and whether
   * getMeetupPhoto has a picture for them; never the bytes. Someone with no
   * baseline is absent.
   */
  async listMeetupMembers(
    memberIds: readonly string[],
    limit?: ReadLimit,
  ): Promise<Map<string, { name: string | null; hasPhoto: boolean }>> {
    const result = await limitedRead<{
      meetup_member_id: string;
      name: string | null;
      has_photo: boolean;
    }>(
      this.pool,
      'member names read',
      limit,
      `SELECT meetup_member_id, name,
              coalesce(octet_length(photo_thumb) BETWEEN 1 AND ${MAX_THUMB_BYTES},
                       false) AS has_photo
         FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = ANY($2::text[])`,
      [Configuration.meetup.groupId, memberIds],
    );
    return new Map(
      result.rows.map((row) => [
        row.meetup_member_id,
        { name: row.name, hasPhoto: row.has_photo },
      ]),
    );
  }

  /** The picture stored with a Meetup member's baseline, if there is one. */
  async getMeetupPhoto(memberId: string): Promise<Buffer | undefined> {
    if (typeof memberId !== 'string' || !SUBJECT_ID.test(memberId)) {
      throw new RangeError('bad meetup member id');
    }
    const result = await this.pool.query<{ photo: Buffer | null }>(
      `SELECT CASE WHEN octet_length(photo_thumb) <= ${MAX_THUMB_BYTES}
                   THEN photo_thumb END AS photo
         FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = $2`,
      [Configuration.meetup.groupId, memberId],
    );
    return result.rows[0]?.photo ?? undefined;
  }

  /**
   * Display names for the subjects of a set of changes, keyed by
   * identityNameKey, read from the stored baselines.
   *
   * At most two queries however many subjects are passed, and no thumbnail
   * columns: this runs inside the digest, on a pool of two connections.
   * Subjects with no baseline row, or no stored name, are simply absent.
   */
  async listIdentityNames(
    subjects: IdentitySubject[],
    readLimit?: ReadLimit,
  ): Promise<IdentityNames> {
    const names: IdentityNames = new Map();
    const pairsFor = (platform: IdentityPlatform) => {
      const unique = new Map<string, IdentitySubject>();
      subjects
        .filter((subject) => subject.platform === platform)
        .forEach((subject) =>
          unique.set(`${subject.scopeId}:${subject.subjectId}`, subject),
        );
      const list = [...unique.values()];
      return {
        scopeIds: list.map((subject) => subject.scopeId),
        subjectIds: list.map((subject) => subject.subjectId),
      };
    };

    const discord = pairsFor('discord');
    if (discord.subjectIds.length > 0) {
      const result = await limitedRead<{
        scope_id: string;
        discord_user_id: string;
        username: string | null;
        global_name: string | null;
        nickname: string | null;
      }>(
        this.pool,
        'identity names read',
        readLimit,
        `SELECT scope_id, discord_user_id, username, global_name, nickname
           FROM member_identity
          WHERE (scope_id, discord_user_id) IN (
                  SELECT * FROM unnest($1::text[], $2::text[]))`,
        [discord.scopeIds, discord.subjectIds],
      );
      result.rows.forEach((row) => {
        const name = discordDisplayName({
          nickname: row.nickname,
          globalName: row.global_name,
          username: row.username,
        });
        if (name) {
          names.set(
            identityNameKey('discord', row.scope_id, row.discord_user_id),
            name,
          );
        }
      });
    }

    const meetup = pairsFor('meetup');
    if (meetup.subjectIds.length > 0) {
      const result = await limitedRead<{
        scope_id: string;
        meetup_member_id: string;
        name: string | null;
      }>(
        this.pool,
        'identity names read',
        readLimit,
        `SELECT scope_id, meetup_member_id, name
           FROM meetup_identity
          WHERE (scope_id, meetup_member_id) IN (
                  SELECT * FROM unnest($1::text[], $2::text[]))`,
        [meetup.scopeIds, meetup.subjectIds],
      );
      result.rows.forEach((row) => {
        if (row.name && sanitizeDisplayText(row.name)) {
          names.set(
            identityNameKey('meetup', row.scope_id, row.meetup_member_id),
            row.name,
          );
        }
      });
    }

    return names;
  }

  /** Same presence-versus-value rule for `thumbs` as putSnapshot. */
  async putMeetupSnapshot(
    snapshot: MeetupSnapshot,
    thumbs: MeetupBaselineThumbs = {},
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO meetup_identity (scope_id, meetup_member_id, name,
         username, photo_id, photo_thumb, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (scope_id, meetup_member_id) DO UPDATE SET
         name = EXCLUDED.name,
         username = EXCLUDED.username,
         photo_id = EXCLUDED.photo_id,
         photo_thumb = CASE WHEN $7::boolean
           THEN EXCLUDED.photo_thumb
           ELSE meetup_identity.photo_thumb END,
         updated_at = now()`,
      [
        snapshot.scopeId,
        snapshot.meetupMemberId,
        snapshot.name,
        snapshot.username,
        snapshot.photoId,
        thumbs.photoThumb ?? null,
        'photoThumb' in thumbs,
      ],
    );
  }

  async recordChanges(
    changes: IdentityChange[],
    source: WritableChangeSource,
    thumbs: ChangeThumbMap,
  ): Promise<void> {
    for (const change of changes) {
      const thumb = thumbs.get(
        `${change.platform}:${change.scopeId}:${change.subjectId}:${change.field}`,
      );
      // Sequential rather than Promise.all: these share one small pool and a
      // burst from the sweep would otherwise exhaust it.
      // eslint-disable-next-line no-await-in-loop
      await this.pool.query(
        `INSERT INTO member_identity_changes (platform, scope_id, subject_id,
           field, old_value, new_value, old_thumb, new_thumb, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          change.platform,
          change.scopeId,
          change.subjectId,
          change.field,
          change.oldValue,
          change.newValue,
          thumb?.oldThumb ?? null,
          thumb?.newThumb ?? null,
          source,
        ],
      );
    }
  }

  /**
   * One page of the dashboard's identity changes, newest id first.
   *
   * Keyset paging on `id` (a BIGSERIAL), not on detected_at: the order is
   * total and a change recorded between two page reads lands before page 1,
   * so it never shifts a later page. Never selects old_thumb/new_thumb: the
   * IS NOT NULL tests read the null bitmap, not the bytes. Every filter is
   * a bound parameter.
   */
  async listChangesPage(
    filter: IdentityChangeFilter,
    readLimit?: ReadLimit,
  ): Promise<IdentityChangeListItem[]> {
    if (
      (filter.subjectId !== undefined && !SUBJECT_ID.test(filter.subjectId)) ||
      (filter.beforeId !== undefined && !CHANGE_ID.test(filter.beforeId)) ||
      (filter.platform !== undefined &&
        filter.platform !== 'discord' &&
        filter.platform !== 'meetup') ||
      (filter.from !== undefined && !isValidDate(filter.from)) ||
      (filter.to !== undefined && !isValidDate(filter.to))
    ) {
      throw new RangeError('bad identity change filter');
    }
    const requested = Math.trunc(filter.limit ?? PAGE_LIMIT);
    const limit =
      requested >= 1 && requested <= PAGE_LIMIT ? requested : PAGE_LIMIT;
    const scope = scopeClause(1);
    const result = await limitedRead<
      MetadataRow & { has_old_thumb: boolean; has_new_thumb: boolean }
    >(
      this.pool,
      'identity changes read',
      readLimit,
      `SELECT id::text AS id, platform, scope_id, subject_id, field,
              old_value, new_value, detected_at, source,
              old_thumb IS NOT NULL AS has_old_thumb,
              new_thumb IS NOT NULL AS has_new_thumb
         FROM member_identity_changes
        WHERE ${scope.sql}
          AND ($3::timestamptz IS NULL OR detected_at >= $3::timestamptz)
          AND ($4::timestamptz IS NULL OR detected_at < $4::timestamptz)
          AND ($5::text IS NULL OR platform = $5::text)
          AND ($6::text IS NULL OR subject_id = $6::text)
          AND ($7::bigint IS NULL OR member_identity_changes.id < $7::bigint)
        -- Qualified: a bare "id" here is the id::text output column, which
        -- sorts '999' above '1077'.
        ORDER BY member_identity_changes.id DESC
        LIMIT $8`,
      [
        ...scope.params,
        filter.from ?? null,
        filter.to ?? null,
        filter.platform ?? null,
        filter.subjectId ?? null,
        filter.beforeId ?? null,
        limit,
      ],
    );
    return result.rows.map((row) => ({
      ...toChangeMetadata(row),
      hasOldThumb: row.has_old_thumb,
      hasNewThumb: row.has_new_thumb,
    }));
  }

  /**
   * One thumbnail: one column of one change row, looked up by the row's id
   * alone (never by member), inside the monitored scopes. Undefined when
   * the row is absent, out of scope, or has no image on that side.
   */
  async getChangeThumb(
    id: string,
    side: 'old' | 'new',
  ): Promise<Buffer | undefined> {
    if (
      typeof id !== 'string' ||
      !CHANGE_ID.test(id) ||
      (side !== 'old' && side !== 'new')
    ) {
      throw new RangeError('bad thumbnail request');
    }
    // From the closed union, never from request text.
    const column = side === 'old' ? 'old_thumb' : 'new_thumb';
    const scope = scopeClause(2);
    // Over the cap the CASE yields NULL in Postgres: the bytes never leave it.
    const result = await this.pool.query<{ thumb: Buffer | null }>(
      `SELECT CASE WHEN octet_length(${column}) <= ${MAX_THUMB_BYTES}
                   THEN ${column} END AS thumb
         FROM member_identity_changes
        WHERE id = $1::bigint AND ${scope.sql}`,
      [id, ...scope.params],
    );
    return result.rows[0]?.thumb ?? undefined;
  }

  /**
   * The newest stored image of a member, for the ban photo fill (D12 source
   * 3): the Meetup subject's photo changes and baseline photo, and, when
   * linked, the Discord subject's avatar changes and baseline (guild avatar
   * before user avatar), in the monitored scopes, at most `maxBytes` each
   * (checked in SQL, so a larger image never reaches Node). One query.
   * Undefined for an id that is not 1-20 digits, with no query.
   */
  async latestStoredPhoto(
    meetupId: string,
    discordId: string | undefined,
    maxBytes: number,
  ): Promise<Buffer | undefined> {
    if (
      typeof meetupId !== 'string' ||
      !SUBJECT_ID.test(meetupId) ||
      (discordId !== undefined &&
        (typeof discordId !== 'string' || !SUBJECT_ID.test(discordId))) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1
    ) {
      return undefined;
    }
    const scope = scopeClause(4);
    // $4 is the monitored guild and $5 the Meetup group (scopeClause).
    const result = await this.pool.query<{ img: Buffer }>(
      `SELECT img FROM (
         SELECT new_thumb AS img, detected_at AS at, 0 AS rank
           FROM member_identity_changes
          WHERE ${scope.sql}
            AND ((platform = 'meetup' AND subject_id = $1 AND field = 'photo')
              OR (platform = 'discord' AND subject_id = $2::text
                  AND field IN ('member_avatar', 'user_avatar')))
            AND octet_length(new_thumb) <= $3
         UNION ALL
         SELECT photo_thumb, updated_at, 0 FROM meetup_identity
          WHERE scope_id = $5 AND meetup_member_id = $1
            AND octet_length(photo_thumb) <= $3
         UNION ALL
         SELECT member_avatar_thumb, updated_at, 1 FROM member_identity
          WHERE scope_id = $4 AND discord_user_id = $2::text
            AND octet_length(member_avatar_thumb) <= $3
         UNION ALL
         SELECT user_avatar_thumb, updated_at, 2 FROM member_identity
          WHERE scope_id = $4 AND discord_user_id = $2::text
            AND octet_length(user_avatar_thumb) <= $3
       ) photos
       ORDER BY at DESC, rank ASC
       LIMIT 1`,
      [meetupId, discordId ?? null, maxBytes, ...scope.params],
    );
    return result.rows[0]?.img ?? undefined;
  }

  /**
   * For the host check-in page: of these members of the monitored Meetup
   * group, each one's stored name and whether a photo of at most
   * MAX_THUMB_BYTES is on file. One query, no image bytes. Members with no
   * baseline row are absent; ids that are not 1-20 digits are not asked.
   */
  async meetupPhotoFacts(
    meetupMemberIds: readonly string[],
  ): Promise<Map<string, { name: string | null; hasPhoto: boolean }>> {
    const ids = meetupMemberIds.filter(
      (id) => typeof id === 'string' && SUBJECT_ID.test(id),
    );
    if (ids.length === 0) {
      return new Map();
    }
    const result = await this.pool.query<{
      meetup_member_id: string;
      name: string | null;
      has_photo: boolean;
    }>(
      `SELECT meetup_member_id, name,
              COALESCE(octet_length(photo_thumb) BETWEEN 1 AND ${MAX_THUMB_BYTES}, false) AS has_photo
         FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = ANY($2::text[])`,
      [Configuration.meetup.groupId, ids],
    );
    return new Map(
      result.rows.map((row) => [
        row.meetup_member_id,
        { name: row.name, hasPhoto: row.has_photo },
      ]),
    );
  }

  /**
   * One member's current Meetup photo thumbnail, as stored by the identity
   * sweep, for the host check-in page. Over MAX_THUMB_BYTES the bytes never
   * leave Postgres. Undefined when there is none, or for an id that is not
   * 1-20 digits (no query).
   */
  async meetupPhotoThumb(meetupMemberId: string): Promise<Buffer | undefined> {
    if (
      typeof meetupMemberId !== 'string' ||
      !SUBJECT_ID.test(meetupMemberId)
    ) {
      return undefined;
    }
    const result = await this.pool.query<{ thumb: Buffer | null }>(
      `SELECT CASE WHEN octet_length(photo_thumb) <= ${MAX_THUMB_BYTES}
                   THEN photo_thumb END AS thumb
         FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = $2`,
      [Configuration.meetup.groupId, meetupMemberId],
    );
    return result.rows[0]?.thumb ?? undefined;
  }

  /** Changes detected at or after `since`, in scope. */
  async countChangesSince(since: Date, limit?: ReadLimit): Promise<number> {
    const scope = scopeClause(2);
    const result = await limitedRead<{ count: string }>(
      this.pool,
      'identity count read',
      limit,
      `SELECT count(*)::text AS count FROM member_identity_changes
        WHERE detected_at >= $1 AND ${scope.sql}`,
      [since, ...scope.params],
    );
    return Number(result.rows[0].count);
  }

  /**
   * Metadata only -- no thumbnails. This feeds the text digest, which never
   * renders an image; `SELECT *` here would drag every BYTEA thumb from the
   * last 24h into memory on a dyno with an R14 history.
   */
  async listChangesMetadataBetween(
    from: Date,
    to: Date,
  ): Promise<IdentityChangeMetadata[]> {
    const scope = scopeClause(3);
    const result = await this.pool.query<MetadataRow>(
      `SELECT id, platform, scope_id, subject_id, field, old_value, new_value,
              detected_at, source
         FROM member_identity_changes
        WHERE detected_at >= $1 AND detected_at < $2 AND ${scope.sql}
        ORDER BY detected_at ASC`,
      [from, to, ...scope.params],
    );
    return result.rows.map(toChangeMetadata);
  }

  /**
   * The digest's real query: everything recorded after the last reported id,
   * up to and including a ceiling captured before this read.
   *
   * Ordered and bounded by `id`, not by `detected_at`, because a time window
   * cannot be both contiguous and non-overlapping here. The old window
   * anchored `since` to the fixed digest hour but extended `until` to
   * whenever the sweeps finished, so `[boundary, finish]` fell inside two
   * consecutive digests -- and since Meetup rows are 100% sweep-detected,
   * every Meetup change was reported exactly twice. A monotonic BIGSERIAL has
   * no such seam, and it is immune to the dyno and Postgres clocks disagreeing.
   *
   * The caller passes an explicit ceiling rather than letting this read
   * "everything so far": a gateway event landing between the read and the
   * mark being stored would otherwise be skipped forever.
   *
   * `limit` bounds a single run's row count. Without it, a stretch where
   * `logAlert` keeps failing (so the mark never advances) leaves the next
   * successful run to process everything recorded since -- unbounded, and
   * cheap in-memory passes over that result (min/max, O(n^2) revert
   * annotation) stop being cheap. The caller is responsible for advancing the
   * mark only to the last row actually returned, not to `throughId`, since a
   * capped page may not reach it.
   */
  async listChangesMetadataAfterId(
    afterId: string,
    throughId: string,
    limit: number,
  ): Promise<IdentityChangeMetadata[]> {
    const scope = scopeClause(3);
    const result = await this.pool.query<MetadataRow>(
      `SELECT id, platform, scope_id, subject_id, field, old_value, new_value,
              detected_at, source
         FROM member_identity_changes
        WHERE id > $1 AND id <= $2 AND ${scope.sql}
        ORDER BY id ASC
        LIMIT $5`,
      [afterId, throughId, ...scope.params, limit],
    );
    return result.rows.map(toChangeMetadata);
  }

  /** Highest change id currently in scope, or undefined when there are none. */
  async maxChangeId(): Promise<string | undefined> {
    const scope = scopeClause(1);
    const result = await this.pool.query<{ max: string | null }>(
      `SELECT max(id)::text AS max FROM member_identity_changes
        WHERE ${scope.sql}`,
      scope.params,
    );
    return result.rows[0].max ?? undefined;
  }

  /**
   * Highest change id recorded strictly before `cutoff`, or '0' when there is
   * none. Used once: to translate the very first digest's hour-anchored
   * `since` into a starting id, so the first run after deploy reports a
   * bounded window instead of the entire backfill.
   */
  async changeIdBefore(cutoff: Date): Promise<string> {
    const scope = scopeClause(2);
    const result = await this.pool.query<{ max: string | null }>(
      `SELECT max(id)::text AS max FROM member_identity_changes
        WHERE detected_at < $1 AND ${scope.sql}`,
      [cutoff, ...scope.params],
    );
    return result.rows[0].max ?? '0';
  }

  /** The id of the last change the digest reported, if a digest has run. */
  async getDigestCursor(): Promise<string | undefined> {
    const result = await this.pool.query<{ value: string }>(
      'SELECT value FROM identity_digest_state WHERE key = $1',
      [DIGEST_CURSOR_KEY],
    );
    return result.rows[0]?.value;
  }

  /**
   * Monotonic on purpose: two overlapping digest runs (the accepted
   * >30-minute-lease case) can finish out of order, and a blind overwrite
   * from the slower run would move the mark backwards -- re-reporting every
   * row the faster run already covered. GREATEST keeps the mark at whichever
   * value is higher regardless of write order.
   */
  async setDigestCursor(id: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO identity_digest_state (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET
         value = GREATEST(identity_digest_state.value::bigint,
                           EXCLUDED.value::bigint)::text,
         updated_at = now()`,
      [DIGEST_CURSOR_KEY, id],
    );
  }

  async listChangesBetween(
    from: Date,
    to: Date,
  ): Promise<IdentityChangeRecord[]> {
    const scope = scopeClause(3);
    const result = await this.pool.query<ChangeRow>(
      `SELECT * FROM member_identity_changes
       WHERE detected_at >= $1 AND detected_at < $2 AND ${scope.sql}
       ORDER BY detected_at ASC`,
      [from, to, ...scope.params],
    );
    return result.rows.map(toChangeRecord);
  }

  /**
   * Row count and total thumbnail bytes for a range, without transferring a
   * single thumbnail. The report command uses this to refuse an oversized
   * window BEFORE the rows -- and their base64 expansion, and the assembled
   * document, and writeFileSync's copy -- are all resident on a 512 MB dyno.
   */
  async measureChangesBetween(
    from: Date,
    to: Date,
  ): Promise<{ changeCount: number; thumbBytes: number }> {
    const scope = scopeClause(3);
    const result = await this.pool.query<{ bytes: string; count: string }>(
      `SELECT count(*)::text AS count,
              coalesce(sum(coalesce(octet_length(old_thumb), 0)
                         + coalesce(octet_length(new_thumb), 0)), 0)::text
                AS bytes
         FROM member_identity_changes
        WHERE detected_at >= $1 AND detected_at < $2 AND ${scope.sql}`,
      [from, to, ...scope.params],
    );
    return {
      changeCount: Number(result.rows[0].count),
      thumbBytes: Number(result.rows[0].bytes),
    };
  }

  async storageStats(): Promise<{ changeCount: number; totalBytes: number }> {
    const result = await this.pool.query<{ count: string; bytes: string }>(
      `SELECT (SELECT count(*) FROM member_identity_changes)::text AS count,
              (pg_total_relation_size('member_identity_changes')
               + pg_total_relation_size('member_identity'))::text AS bytes`,
    );
    return {
      changeCount: Number(result.rows[0].count),
      totalBytes: Number(result.rows[0].bytes),
    };
  }

  /**
   * Deletes changes older than the cutoff. Deliberately never scheduled: at
   * the measured sizes pruning saves nothing worth the risk of destroying
   * evidence, so removing history stays a deliberate act.
   */
  async pruneChangesBefore(cutoff: Date): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM member_identity_changes WHERE detected_at < $1',
      [cutoff],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Erases one member's identity history and baseline. Deliberately never
   * called automatically -- like pruneChangesBefore, using it is a considered
   * act, because this data is impersonation evidence.
   */
  async deleteMemberIdentity(
    platform: IdentityPlatform,
    scopeId: string,
    subjectId: string,
  ): Promise<number> {
    const changes = await this.pool.query(
      `DELETE FROM member_identity_changes
       WHERE platform = $1 AND scope_id = $2 AND subject_id = $3`,
      [platform, scopeId, subjectId],
    );
    // The two platforms keep separate baseline tables (member_identity vs.
    // meetup_identity), so erasing one platform's baseline must not touch the
    // other's -- a Discord-only erasure that also cleared meetup_identity, or
    // vice versa, would silently wipe evidence for an unrelated platform.
    if (platform === 'discord') {
      await this.pool.query(
        'DELETE FROM member_identity WHERE scope_id = $1 AND discord_user_id = $2',
        [scopeId, subjectId],
      );
    } else if (platform === 'meetup') {
      await this.pool.query(
        'DELETE FROM meetup_identity WHERE scope_id = $1 AND meetup_member_id = $2',
        [scopeId, subjectId],
      );
      // Their profile picture's hash goes with the record. The table is the
      // ban repository's, so it may not exist yet.
      const hashes = await this.pool.query<{ there: boolean }>(
        `SELECT to_regclass('member_picture_hashes') IS NOT NULL AS there`,
      );
      if (hashes.rows[0].there) {
        await this.pool.query(
          'DELETE FROM member_picture_hashes WHERE member_id = $1',
          [subjectId],
        );
      }
    }
    return changes.rowCount ?? 0;
  }
}
