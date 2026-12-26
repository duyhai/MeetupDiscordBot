import { randomUUID } from 'node:crypto';

import pg from 'pg';

import {
  BAN_CERTAIN_REASONS,
  BAN_DISCORD_SOURCES,
  BAN_FILL_MAX_PER_RUN,
  BAN_HIT_LEASE_MINUTES,
  BAN_HIT_REASONS,
  BAN_HIT_SOURCES,
  BAN_IDENTITIES_MAX,
  BAN_LIFT_REASON_MAX,
  BAN_NAME_MAX,
  BAN_NOTES_MAX,
  BAN_PHOTO_MAX_BYTES,
  BanImportOutcome,
  BanInsert,
  BanFillSource,
  BanHitClaim,
  banHitId,
  BanHitKey,
  BanHitReason,
  BanHitSource,
  BanHolder,
  BanIdentity,
  BanIdentityKind,
  BanIdentityOutcome,
  BanIdentityRefusal,
  BanPhotoSource,
  BanPlace,
  BanRecordOutcome,
  BanRow,
  BanSighting,
  BanState,
  BanWatchEntry,
  isCertainReason,
  isDiscordSource,
} from '../bans/types.js';
import type { AccountIds } from '../hosts/accountIds.js';
import { bannedAmong, meetupIdOfAccount } from './bannedAccounts.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  dashboardPoolOnly,
  DashboardTransactionOptions,
  inDashboardTransaction,
  MEMBER_LOCK_CLASS,
  ReadLimit,
  SCHEMA_LOCK_KEY,
  limitedRead,
} from './dashboardPool.js';
import { PICTURE_HASH_SCHEMA_SQL } from './pictureHashSchema.js';

const DISCORD_ID = `'^[0-9]{17,20}$'`;
const HIT_SOURCES_SQL = BAN_HIT_SOURCES.map((source) => `'${source}'`).join(
  ', ',
);
const HIT_REASONS_SQL = BAN_HIT_REASONS.map((reason) => `'${reason}'`).join(
  ', ',
);

/** What member_ban_watch_state may hold: a closed list, ids only. */
const STATE_NAMES_SQL =
  `name IN ('rsvp-cursor', 'server-cursor') ` +
  `OR name ~ '^rsvp-fail:[0-9]{1,20}$'`;

/**
 * Idempotent; runs under the dashboard schema lock. A boot on an existing
 * schema only reads the catalog: CREATE TABLE IF NOT EXISTS returns before
 * locking anything, but CREATE INDEX IF NOT EXISTS takes a ShareLock on the
 * table (blocking writes) before it notices the index exists, so the index
 * sits behind a to_regclass check scoped to current_schema().
 *
 * One active (unlifted) ban per member. A lifted row keeps its photo, so the
 * person can still be recognised.
 *
 * member_ban_identities: what else a ban is known by (other Meetup ids,
 * Discord ids, other names), for the ban watch. member_ban_hits: one row per
 * ban watch sighting, so the same one is never alerted twice. posted_at is
 * null until its alert has landed; claimed_at is when a run last took it to
 * post, so a post that failed (or a run that died) is retried and two runs
 * never post the same one; claim_token names the run holding it, so a run
 * that lost its claim cannot release or mark it. first_at: when the sighting
 * was last seen while its alert was due. left_at: when the person was seen to
 * have left since the alert, so their return alerts again; a sighting dropped
 * before its alert (settleHits) has posted_at and left_at set together. Both
 * tables hold their
 * unique key inline (no separate index to guard), and both go with their ban
 * row. member_ban_watch_state: how far the daily RSVP and server lookups
 * got, and how many runs in a row a member's RSVPs could not be read
 * (`rsvp-fail:<Meetup id>`). A table made before the last two were stored
 * has its name check widened, once, under the same guard on the catalog: the
 * check is found by the column it is on, whatever its name, and what it
 * already allowed stays allowed. The checks on member_ban_hits are widened
 * the same way, only when a value of ours is missing, in
 * PICTURE_HASH_SCHEMA_SQL: values another build added to them stay.
 */
export const BAN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS member_bans (
  id               SERIAL PRIMARY KEY,
  member_id        TEXT NOT NULL CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  member_name      TEXT NOT NULL DEFAULT '' CHECK (length(member_name) <= ${BAN_NAME_MAX}),
  banned_on        DATE,
  notes            TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= ${BAN_NOTES_MAX}),
  recorded_by      TEXT NOT NULL CHECK (recorded_by ~ ${DISCORD_ID}),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  photo            BYTEA CHECK (photo IS NULL OR octet_length(photo) BETWEEN 1 AND ${BAN_PHOTO_MAX_BYTES}),
  photo_source     TEXT CHECK (photo_source IN ('upload', 'profile', 'identity-thumb')),
  photo_updated_at TIMESTAMPTZ,
  photo_updated_by TEXT CHECK (photo_updated_by IS NULL OR photo_updated_by ~ ${DISCORD_ID}),
  lifted_at        TIMESTAMPTZ,
  lifted_by        TEXT CHECK (lifted_by IS NULL OR lifted_by ~ ${DISCORD_ID}),
  lift_reason      TEXT CHECK (length(lift_reason) BETWEEN 1 AND ${BAN_LIFT_REASON_MAX}),
  CHECK ((photo IS NULL) = (photo_source IS NULL)
     AND (photo IS NULL) = (photo_updated_at IS NULL)),
  CHECK (photo_source IS DISTINCT FROM 'upload' OR photo_updated_by IS NOT NULL),
  CHECK (photo_source NOT IN ('profile', 'identity-thumb') OR photo_updated_by IS NULL),
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL)
     AND (lifted_at IS NULL) = (lift_reason IS NULL))
);
DO $do$
BEGIN
  IF to_regclass(quote_ident(current_schema()) || '.member_bans_active_member_idx') IS NULL THEN
    CREATE UNIQUE INDEX member_bans_active_member_idx
      ON member_bans (member_id) WHERE lifted_at IS NULL;
  END IF;
END
$do$;
CREATE TABLE IF NOT EXISTS member_ban_identities (
  id         SERIAL PRIMARY KEY,
  ban_id     INTEGER NOT NULL REFERENCES member_bans(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('meetup', 'discord', 'name')),
  value      TEXT NOT NULL CHECK (
               (kind = 'meetup'  AND value ~ '^[1-9][0-9]{0,19}$') OR
               (kind = 'discord' AND value ~ ${DISCORD_ID}) OR
               (kind = 'name'    AND length(value) BETWEEN 1 AND ${BAN_NAME_MAX}
                                 AND value ~ '[^[:space:]]')),
  added_by   TEXT NOT NULL CHECK (added_by ~ ${DISCORD_ID}),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT member_ban_identities_uniq UNIQUE (ban_id, kind, value)
);
CREATE TABLE IF NOT EXISTS member_ban_hits (
  ban_id      INTEGER NOT NULL REFERENCES member_bans(id) ON DELETE CASCADE,
  source      TEXT NOT NULL CHECK (source IN (${HIT_SOURCES_SQL})),
  subject_key TEXT NOT NULL CHECK (subject_key ~ '^[md]:[0-9]{1,20}(:e:[A-Za-z0-9_-]{1,64})?$'),
  reason      TEXT NOT NULL CHECK (reason IN (${HIT_REASONS_SQL})),
  other_id    TEXT CHECK (other_id IS NULL OR other_id ~ '^[0-9]{1,20}$'),
  first_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at   TIMESTAMPTZ,
  claim_token TEXT,
  left_at     TIMESTAMPTZ,
  PRIMARY KEY (ban_id, source, subject_key)
);
DO $do$
BEGIN
  -- A hits table made by an earlier build (this schema step runs whenever
  -- bans are used, whatever the ban-watch flag) lacks the later columns.
  -- Guarded on the catalog, so an up-to-date table is only read. Its rows
  -- were alerted under the old build: they count as posted.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'member_ban_hits' AND column_name = 'posted_at'
  ) THEN
    ALTER TABLE member_ban_hits
      ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT 'meetup-id'
        CHECK (reason IN (${HIT_REASONS_SQL})),
      ADD COLUMN IF NOT EXISTS other_id TEXT
        CHECK (other_id IS NULL OR other_id ~ '^[0-9]{1,20}$'),
      ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ADD COLUMN IF NOT EXISTS posted_at TIMESTAMPTZ;
    UPDATE member_ban_hits SET posted_at = first_at;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'member_ban_hits' AND column_name = 'claim_token'
  ) THEN
    ALTER TABLE member_ban_hits ADD COLUMN IF NOT EXISTS claim_token TEXT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'member_ban_hits' AND column_name = 'left_at'
  ) THEN
    ALTER TABLE member_ban_hits ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ;
  END IF;
END
$do$;
CREATE TABLE IF NOT EXISTS member_ban_watch_state (
  name       TEXT PRIMARY KEY
               CONSTRAINT member_ban_watch_state_name_check CHECK (${STATE_NAMES_SQL}),
  value      TEXT NOT NULL CHECK (value ~ '^[0-9]{1,20}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
DO $do$
DECLARE
  old RECORD;
BEGIN
  -- The first build allowed 'rsvp-cursor' only. The new check is the stored
  -- one OR ours, so it cannot fail on stored rows and drops no value.
  -- The CASE keeps the server from reading checks of other tables.
  FOR old IN
    SELECT c.conname, pg_get_expr(c.conbin, c.conrelid) AS allowed
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'name'
     WHERE c.conrelid = to_regclass(quote_ident(current_schema()) || '.member_ban_watch_state')
       AND c.contype = 'c'
       AND c.conkey = ARRAY[a.attnum]
       AND CASE WHEN c.conrelid = to_regclass(quote_ident(current_schema()) || '.member_ban_watch_state')
         THEN NOT (pg_get_constraintdef(c.oid) LIKE '%server-cursor%'
                   AND pg_get_constraintdef(c.oid) LIKE '%rsvp-fail:%')
         ELSE false END
  LOOP
    EXECUTE format(
      'ALTER TABLE member_ban_watch_state DROP CONSTRAINT %1$I, '
        'ADD CONSTRAINT %1$I CHECK ((%2$s) OR (%3$s))',
      old.conname, old.allowed, $names$${STATE_NAMES_SQL}$names$);
  END LOOP;
END
$do$;
`;

/**
 * BAN_SCHEMA_SQL and PICTURE_HASH_SCHEMA_SQL in one dashboard transaction
 * under the dashboard schema advisory lock, with its lock_timeout.
 */
export async function ensureBanSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'ban schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(BAN_SCHEMA_SQL);
      await client.query(PICTURE_HASH_SCHEMA_SQL);
    },
    options,
  );
}

/**
 * Every column a read returns. The photo bytes are never among them: only
 * whether there is one. banned_on is read as text (node-pg would parse a
 * DATE at local midnight).
 */
function banColumns(table = ''): string {
  const t = table === '' ? '' : `${table}.`;
  return `${t}id, ${t}member_id, ${t}member_name,
  to_char(${t}banned_on, 'YYYY-MM-DD') AS banned_on, ${t}notes, ${t}recorded_by,
  ${t}created_at, ${t}photo IS NOT NULL AS has_photo, ${t}photo_source,
  ${t}photo_updated_at, ${t}photo_updated_by, ${t}lifted_at, ${t}lifted_by,
  ${t}lift_reason`;
}

const BAN_COLUMNS = banColumns();

/**
 * One new ban; a re-ban starts with the member's latest lifted photo (all
 * four photo columns, copied in SQL so the bytes never pass through Node).
 * Must name the partial index's predicate, or Postgres can't match it. No
 * row back means the member already has an active ban.
 */
const INSERT_BAN_SQL = `INSERT INTO member_bans
  (member_id, member_name, banned_on, notes, recorded_by,
   photo, photo_source, photo_updated_at, photo_updated_by)
SELECT $1::text, $2::text, $3::date, $4::text, $5::text,
       l.photo, l.photo_source, l.photo_updated_at, l.photo_updated_by
  FROM (SELECT 1) one
  LEFT JOIN LATERAL (
    SELECT p.photo, p.photo_source, p.photo_updated_at, p.photo_updated_by
      FROM member_bans p
     WHERE p.member_id = $1::text AND p.lifted_at IS NOT NULL AND p.photo IS NOT NULL
     ORDER BY p.lifted_at DESC, p.id DESC
     LIMIT 1
  ) l ON true
ON CONFLICT (member_id) WHERE lifted_at IS NULL DO NOTHING
RETURNING ${BAN_COLUMNS}`;

const LIFT_SQL = `UPDATE member_bans
   SET lifted_at = now(), lifted_by = $2, lift_reason = $3
 WHERE id = $1 AND lifted_at IS NULL
RETURNING ${BAN_COLUMNS}`;

/** A staff upload: active bans only; `had` says whether it replaced a photo. */
export const UPLOAD_PHOTO_SQL = `WITH old AS (
  SELECT id, photo IS NOT NULL AS had FROM member_bans
   WHERE id = $1 AND lifted_at IS NULL
   FOR UPDATE
)
UPDATE member_bans b
   SET photo = $2, photo_source = 'upload', photo_updated_at = now(),
       photo_updated_by = $3
  FROM old
 WHERE b.id = old.id
RETURNING ${banColumns('b')}, old.had`;

/**
 * The sweep's fill: only into an active ban with no photo, so it never
 * replaces one (re-checked after waiting on a concurrent upload's row lock).
 */
export const FILL_PHOTO_SQL = `UPDATE member_bans
   SET photo = $2, photo_source = $3, photo_updated_at = now(),
       photo_updated_by = NULL
 WHERE id = $1 AND photo IS NULL AND lifted_at IS NULL`;

const LIST_ORDER: Record<BanState, { where: string; order: string }> = {
  active: { where: 'lifted_at IS NULL', order: 'created_at DESC, id DESC' },
  lifted: { where: 'lifted_at IS NOT NULL', order: 'lifted_at DESC, id DESC' },
};

const MAX_PAGE_ROWS = 50;
/** activeMemberIds' ids per query (it reads any number, in chunks of this many). */
const MAX_ACTIVE_LOOKUP = 1000;
const MAX_SERIAL = 2 ** 31 - 1;
/** 1-20 ASCII digits, no leading zero (PR review M4): `0123` is not member 123. */
const MEMBER_ID = /^[1-9][0-9]{0,19}$/;
const UTC_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const DISCORD_ID_RE = /^[0-9]{17,20}$/;
/** As the member_ban_hits check: ids (and an event id) only, never a name. */
const SUBJECT_KEY = /^[md]:[0-9]{1,20}(:e:[A-Za-z0-9_-]{1,64})?$/;

/** Whether `value` is storable as an identity of `kind` (the table's own check). */
function isIdentityValue(kind: BanIdentityKind, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  switch (kind) {
    case 'meetup':
      return MEMBER_ID.test(value);
    case 'discord':
      return DISCORD_ID_RE.test(value);
    case 'name': {
      const length = [...value].length;
      return (
        length >= 1 &&
        length <= BAN_NAME_MAX &&
        // Postgres text cannot hold a NUL, and a blank name names nobody.
        !value.includes('\u0000') &&
        value.trim() !== ''
      );
    }
    default:
      return false;
  }
}

/** A name as duplicates compare it: case, spacing and compatibility forms aside. */
const nameText = (name: string): string =>
  name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

function sameIdentity(kind: BanIdentityKind, a: string, b: string): boolean {
  return kind === 'name' ? nameText(a) === nameText(b) : a === b;
}

const OTHER_ID = /^[0-9]{1,20}$/;

type WatchCursor = 'rsvp-cursor' | 'server-cursor';
/** member_ban_watch_state: a member's RSVP reads that failed in a row. */
const RSVP_FAIL = 'rsvp-fail:';

/** Whether a reason names the person by id ($n: BAN_CERTAIN_REASONS). */
const CERTAIN = (reason: string, certain: string): string =>
  `${reason} = ANY(${certain}::text[])`;

/**
 * Whether what `row` saw at `seenAt` was already alerted for this ban, at
 * least as surely: by the same check or, for a Discord account, by another
 * one. An alert does not count for a sighting from after the person left.
 */
const ALERTED_SQL = (
  row: string,
  sources: string,
  certain: string,
  seenAt: string,
): string =>
  `EXISTS (
     SELECT 1 FROM member_ban_hits o
      WHERE o.ban_id = ${row}.ban_id AND o.subject_key = ${row}.subject_key
        AND (o.source = ${row}.source
          OR (${row}.source = ANY(${sources}::text[])
            AND o.source = ANY(${sources}::text[])))
        AND o.posted_at IS NOT NULL
        AND (o.left_at IS NULL OR o.left_at >= ${seenAt})
        AND (${CERTAIN('o.reason', certain)}
          OR NOT ${CERTAIN(`${row}.reason`, certain)}))`;

/** The Meetup ('m') or Discord ('d') id of whoever `row` saw, if it has it. */
const ID_SQL = (row: string, kind: 'm' | 'd'): string =>
  `CASE WHEN ${row}.subject_key LIKE '${kind}:%'
        THEN split_part(${row}.subject_key, ':', 2) ELSE ${row}.other_id END`;

/**
 * Whether the ban `row` is for is active and, for an id match, still lists
 * that id. The names people had are not stored, so a name match passes.
 */
const LISTED_SQL = (row: string): string =>
  `EXISTS (
     SELECT 1 FROM member_bans b
      WHERE b.id = ${row}.ban_id AND b.lifted_at IS NULL
        AND CASE ${row}.reason
          WHEN 'meetup-id' THEN ${ID_SQL(row, 'm')} IS NULL
            OR ${ID_SQL(row, 'm')} = b.member_id
            OR EXISTS (SELECT 1 FROM member_ban_identities i
                        WHERE i.ban_id = b.id AND i.kind = 'meetup'
                          AND i.value = ${ID_SQL(row, 'm')})
          WHEN 'discord-id' THEN ${ID_SQL(row, 'd')} IS NULL
            OR EXISTS (SELECT 1 FROM member_ban_identities i
                        WHERE i.ban_id = b.id AND i.kind = 'discord'
                          AND i.value = ${ID_SQL(row, 'd')})
          ELSE TRUE END)`;

/**
 * Whether a new sighting may take over a row whose alert was never posted:
 * any may, but a likeness not the place of an id the ban still lists.
 */
const AS_SURE_SQL = (certain: string): string =>
  `(${CERTAIN('EXCLUDED.reason', certain)}
     OR NOT ${CERTAIN('member_ban_hits.reason', certain)}
     OR NOT ${LISTED_SQL('member_ban_hits')})`;
/** An id match on a row whose alert, sent or not, was only for a likeness. */
const SURER_SQL = (certain: string): string =>
  `(${CERTAIN('EXCLUDED.reason', certain)}
     AND NOT ${CERTAIN('member_ban_hits.reason', certain)})`;
/** A sighting at `seenAt` of someone who had left after their alert. */
const RETURNED_SQL = (seenAt: string): string =>
  `(member_ban_hits.posted_at IS NOT NULL AND member_ban_hits.left_at < ${seenAt})`;
/** What a new sighting changes on a row that is to be alerted (again). */
const REOPEN_SQL = `first_at = GREATEST(member_ban_hits.first_at, EXCLUDED.first_at),
             reason = EXCLUDED.reason,
             other_id = COALESCE(EXCLUDED.other_id, member_ban_hits.other_id),
             posted_at = NULL, left_at = NULL`;

/** Which sources leaving a place re-arms, and how their subjects are keyed. */
const PLACES: Record<BanPlace, { sources: BanHitSource[]; key: 'm' | 'd' }> = {
  group: { sources: ['roster'], key: 'm' },
  server: { sources: [...BAN_DISCORD_SOURCES], key: 'd' },
  pending: { sources: ['pending'], key: 'm' },
};

function assertHitKey(key: BanHitKey): void {
  if (
    !isSerialId(key.banId) ||
    !BAN_HIT_SOURCES.includes(key.source) ||
    typeof key.subjectKey !== 'string' ||
    !SUBJECT_KEY.test(key.subjectKey)
  ) {
    throw new RangeError('bad ban hit key');
  }
}

function assertHitClaim(hit: BanHitClaim): void {
  assertHitKey(hit);
  if (
    !BAN_HIT_REASONS.includes(hit.reason) ||
    (hit.otherId !== undefined && !OTHER_ID.test(hit.otherId)) ||
    (hit.seenAt !== undefined && Number.isNaN(hit.seenAt.getTime()))
  ) {
    throw new RangeError('bad ban hit');
  }
}

const toClaim = (row: HitDbRow): BanHitClaim => ({
  banId: row.ban_id,
  source: row.source,
  subjectKey: row.subject_key,
  reason: row.reason,
  ...(row.other_id === null ? {} : { otherId: row.other_id }),
});

interface HitDbRow {
  ban_id: number;
  source: BanHitSource;
  subject_key: string;
  reason: BanHitReason;
  other_id: string | null;
}

interface IdentityDbRow {
  id: number;
  ban_id: number;
  kind: BanIdentityKind;
  value: string;
  added_by: string;
  created_at: Date;
}

const IDENTITY_COLUMNS = 'id, ban_id, kind, value, added_by, created_at';

const toIdentity = (row: IdentityDbRow): BanIdentity => ({
  id: row.id,
  banId: row.ban_id,
  kind: row.kind,
  value: row.value,
  addedBy: row.added_by,
  createdAt: row.created_at,
});

const isState = (value: unknown): value is BanState =>
  value === 'active' || value === 'lifted';

const isSerialId = (id: number): boolean =>
  Number.isInteger(id) && id >= 1 && id <= MAX_SERIAL;

/** A whole, non-negative number: junk, negatives and infinities become `fallback`. */
function wholeCount(value: number, fallback: number): number {
  const n = Math.trunc(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

/** A row limit 1..max; 0 or junk is max. */
function rowLimit(value: number, max: number): number {
  const n = wholeCount(value, 0);
  return n === 0 ? max : Math.min(n, max);
}

interface BanDbRow {
  id: number;
  member_id: string;
  member_name: string;
  banned_on: string | null;
  notes: string;
  recorded_by: string;
  created_at: Date;
  has_photo: boolean;
  photo_source: BanPhotoSource | null;
  photo_updated_at: Date | null;
  photo_updated_by: string | null;
  lifted_at: Date | null;
  lifted_by: string | null;
  lift_reason: string | null;
}

function toBan(row: BanDbRow): BanRow {
  return {
    id: row.id,
    memberId: row.member_id,
    memberName: row.member_name,
    bannedOn: row.banned_on,
    notes: row.notes,
    recordedBy: row.recorded_by,
    createdAt: row.created_at,
    hasPhoto: row.has_photo,
    photoSource: row.photo_source,
    photoUpdatedAt: row.photo_updated_at,
    photoUpdatedBy: row.photo_updated_by,
    liftedAt: row.lifted_at,
    liftedBy: row.lifted_by,
    liftReason: row.lift_reason,
  };
}

/**
 * Why this ban cannot take this value, or undefined when it can. A duplicate
 * is a value the ban already has, its own id or name included. `lock` holds
 * the ban's row until the caller's transaction ends.
 */
async function refusalOf(
  db: Pick<pg.PoolClient, 'query'>,
  banId: number,
  kind: BanIdentityKind,
  value: string,
  lock: boolean,
): Promise<BanIdentityRefusal | undefined> {
  const ban = await db.query<{ member_id: string; member_name: string }>(
    `SELECT member_id, member_name FROM member_bans
      WHERE id = $1 AND lifted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
    [banId],
  );
  if (ban.rows.length === 0) return 'not-active';
  const held = await db.query<{ kind: BanIdentityKind; value: string }>(
    'SELECT kind, value FROM member_ban_identities WHERE ban_id = $1',
    [banId],
  );
  const known = [
    { kind: 'meetup', value: ban.rows[0].member_id },
    { kind: 'name', value: ban.rows[0].member_name },
    ...held.rows,
  ];
  if (known.some((k) => k.kind === kind && sameIdentity(kind, k.value, value)))
    return 'duplicate';
  return held.rows.length >= BAN_IDENTITIES_MAX ? 'too-many' : undefined;
}

/** A collision inside record/importMany: rolls the transaction back. */
class BanRefusal extends Error {
  constructor(readonly index: number) {
    super('ban refused');
    this.name = 'BanRefusal';
  }
}

/**
 * Every active ban with all it is known by, for the ban watch and whoever
 * else must mean the same by "banned". Never the photo, the notes or the
 * reason.
 */
export async function readBanWatchList(
  db: Pick<pg.PoolClient, 'query'>,
): Promise<BanWatchEntry[]> {
  const result = await db.query<{
    id: number;
    member_id: string;
    member_name: string;
    kind: BanIdentityKind | null;
    value: string | null;
  }>(
    `SELECT b.id, b.member_id, b.member_name, i.kind, i.value
       FROM member_bans b
       LEFT JOIN member_ban_identities i ON i.ban_id = b.id
      WHERE b.lifted_at IS NULL
      ORDER BY b.id, i.id`,
  );
  const entries = new Map<number, BanWatchEntry>();
  for (const row of result.rows) {
    let entry = entries.get(row.id);
    if (entry === undefined) {
      entry = {
        banId: row.id,
        meetupIds: [row.member_id],
        discordIds: [],
        names: row.member_name === '' ? [] : [row.member_name],
      };
      entries.set(row.id, entry);
    }
    if (row.kind === 'meetup' && row.value !== null) {
      entry.meetupIds.push(row.value);
    } else if (row.kind === 'discord' && row.value !== null) {
      entry.discordIds.push(row.value);
    } else if (row.kind === 'name' && row.value !== null) {
      entry.names.push(row.value);
    }
  }
  return [...entries.values()];
}

/** member_bans on the dashboard pool. */
export class PostgresBanRepository {
  private static singleton: Promise<PostgresBanRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: DashboardTransactionOptions = {},
  ) {}

  static instance(): Promise<PostgresBanRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureBanSchema(pool);
        return new PostgresBanRepository(pool);
      });
      this.singleton = pending;
      // A failed schema ensure is retried on the next call.
      pending.catch(() => {
        if (this.singleton === pending) {
          this.singleton = undefined;
        }
      });
    }
    return this.singleton;
  }

  async record(input: BanInsert): Promise<BanRecordOutcome> {
    try {
      const [ban] = await this.insertAll([input]);
      return { ok: true, ban };
    } catch (error) {
      if (error instanceof BanRefusal) {
        return { ok: false, reason: 'already-banned' };
      }
      throw error;
    }
  }

  /** All rows or none: one collision (with a stored ban or an earlier input) writes nothing. */
  async importMany(inputs: BanInsert[]): Promise<BanImportOutcome> {
    try {
      const rows = await this.insertAll(inputs);
      return { ok: true, count: rows.length };
    } catch (error) {
      if (error instanceof BanRefusal) {
        return { ok: false, reason: 'already-banned', index: error.index };
      }
      throw error;
    }
  }

  /**
   * One transaction. Takes each member's suspension lock first (the key
   * applyAction takes for record/link: hashtext('suspension:' || id)),
   * deduped and in ascending key order, so a ban and a suspension cannot
   * interleave and two imports cannot deadlock.
   */
  private insertAll(inputs: BanInsert[]): Promise<BanRow[]> {
    return inDashboardTransaction(
      this.pool,
      'ban insert transaction',
      async (client) => {
        // Lock keys distinct and ascending: two writers always take
        // shared keys in the same order, even when two members' keys
        // collide, so they can never deadlock.
        const keys = await client.query<{ k: number }>(
          `SELECT DISTINCT hashtext('suspension:' || m) AS k
             FROM unnest($1::text[]) m ORDER BY k`,
          [inputs.map((i) => i.memberId)],
        );
        for (const { k } of keys.rows) {
          // Sequential on one client, in key order.
          // eslint-disable-next-line no-await-in-loop
          await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
            MEMBER_LOCK_CLASS,
            k,
          ]);
        }
        const rows: BanRow[] = [];
        for (const [index, input] of inputs.entries()) {
          // eslint-disable-next-line no-await-in-loop
          const result = await client.query<BanDbRow>(INSERT_BAN_SQL, [
            input.memberId,
            input.memberName,
            input.bannedOn,
            input.notes,
            input.recordedBy,
          ]);
          if (result.rows.length === 0) {
            throw new BanRefusal(index);
          }
          rows.push(toBan(result.rows[0]));
        }
        return rows;
      },
      this.options,
    );
  }

  /**
   * Undefined when the ban is unknown or already lifted. Photo columns stay;
   * the photo's hash (the reused-picture check) goes. A second statement, so
   * that it also sees a hash stored while the first waited for the row.
   */
  async lift(
    id: number,
    liftedBy: string,
    reason: string,
  ): Promise<BanRow | undefined> {
    if (!isSerialId(id)) return undefined;
    return inDashboardTransaction(
      this.pool,
      'ban lift transaction',
      async (client) => {
        const result = await client.query<BanDbRow>(LIFT_SQL, [
          id,
          liftedBy,
          reason,
        ]);
        if (result.rows[0] === undefined) return undefined;
        await client.query(
          'DELETE FROM member_ban_picture_hashes WHERE ban_id = $1',
          [id],
        );
        return toBan(result.rows[0]);
      },
      this.options,
    );
  }

  /** Active bans only; undefined when the ban is unknown or lifted. */
  async setUploadedPhoto(
    id: number,
    photo: Buffer,
    by: string,
  ): Promise<{ ban: BanRow; replaced: boolean } | undefined> {
    if (!isSerialId(id)) return undefined;
    const result = await this.pool.query<BanDbRow & { had: boolean }>(
      UPLOAD_PHOTO_SQL,
      [id, photo, by],
    );
    const row = result.rows[0];
    return row === undefined
      ? undefined
      : { ban: toBan(row), replaced: row.had };
  }

  /**
   * True only when this call stored the photo (active, and none before).
   * `source` is 'profile' for a live avatar or Meetup photo and
   * 'identity-thumb' for a stored identity thumbnail.
   */
  async fillProfilePhoto(
    id: number,
    photo: Buffer,
    source: BanFillSource,
  ): Promise<boolean> {
    if (
      !isSerialId(id) ||
      (source !== 'profile' && source !== 'identity-thumb')
    )
      return false;
    const result = await this.pool.query(FILL_PHOTO_SQL, [id, photo, source]);
    return result.rowCount === 1;
  }

  /**
   * Active bans with no photo, in an order fixed for `day` (the run's UTC
   * 'YYYY-MM-DD', from the caller's clock) that changes the next day: bans
   * with no usable photo source cannot hold the first places every run and
   * keep the rest from ever being reached.
   */
  async listPhotoFillCandidates(
    limit: number,
    day: string,
  ): Promise<{ id: number; memberId: string }[]> {
    if (typeof day !== 'string' || !UTC_DAY.test(day)) {
      throw new RangeError('bad fill day');
    }
    const result = await this.pool.query<{ id: number; member_id: string }>(
      `SELECT id, member_id FROM member_bans
        WHERE lifted_at IS NULL AND photo IS NULL
        ORDER BY hashtext(id::text || ':' || $2::text), id
        LIMIT least($1::int, ${BAN_FILL_MAX_PER_RUN})`,
      [rowLimit(limit, BAN_FILL_MAX_PER_RUN), day],
    );
    return result.rows.map((r) => ({ id: r.id, memberId: r.member_id }));
  }

  async listPage(options: {
    state: BanState;
    offset: number;
    limit: number;
  }): Promise<BanRow[]> {
    if (!isState(options.state)) {
      throw new RangeError('unknown ban state');
    }
    const { where, order } = LIST_ORDER[options.state];
    const result = await this.pool.query<BanDbRow>(
      `SELECT ${BAN_COLUMNS} FROM member_bans
        WHERE ${where}
        ORDER BY ${order}
        LIMIT $1 OFFSET $2`,
      [rowLimit(options.limit, MAX_PAGE_ROWS), wholeCount(options.offset, 0)],
    );
    return result.rows.map(toBan);
  }

  /**
   * Which list a ban is on and how many bans are listed before it (LIST_ORDER:
   * a lifted ban is ordered by when it was lifted, an active one by when it
   * was recorded). Undefined for an unknown id.
   */
  async placeOf(
    id: number,
  ): Promise<{ state: BanState; index: number } | undefined> {
    if (!isSerialId(id)) return undefined;
    const result = await this.pool.query<{ lifted: boolean; before: number }>(
      `SELECT b.lifted_at IS NOT NULL AS lifted,
              (SELECT count(*)::int FROM member_bans o
                WHERE (o.lifted_at IS NULL) = (b.lifted_at IS NULL)
                  AND (coalesce(o.lifted_at, o.created_at), o.id)
                    > (coalesce(b.lifted_at, b.created_at), b.id)) AS before
         FROM member_bans b WHERE b.id = $1`,
      [id],
    );
    const row = result.rows[0];
    return (
      row && { state: row.lifted ? 'lifted' : 'active', index: row.before }
    );
  }

  async countByState(): Promise<Record<BanState, number>> {
    const result = await this.pool.query<{ active: number; lifted: number }>(
      `SELECT count(*) FILTER (WHERE lifted_at IS NULL)::int AS active,
              count(*) FILTER (WHERE lifted_at IS NOT NULL)::int AS lifted
         FROM member_bans`,
    );
    const row = result.rows[0];
    return { active: row?.active ?? 0, lifted: row?.lifted ?? 0 };
  }

  /** One ban's photo bytes, or undefined (unknown id, no photo, or over the cap). */
  async getPhoto(id: number): Promise<Buffer | undefined> {
    if (!isSerialId(id)) return undefined;
    const result = await this.pool.query<{ photo: Buffer | null }>(
      `SELECT CASE WHEN octet_length(photo) <= ${BAN_PHOTO_MAX_BYTES} THEN photo END AS photo
         FROM member_bans WHERE id = $1`,
      [id],
    );
    return result.rows[0]?.photo ?? undefined;
  }

  /**
   * Which of these Meetup ids count as banned (the rule: bannedAccounts.ts).
   * Only digit ids count; they are read MAX_ACTIVE_LOOKUP distinct ids per
   * query, one query at a time, and none left runs no query (PR review M7: a
   * month with more members than one chunk must not lose its ban status).
   */
  async activeMemberIds(memberIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(memberIds)].filter((id) => MEMBER_ID.test(id));
    const found = new Set<string>();
    for (let i = 0; i < ids.length; i += MAX_ACTIVE_LOOKUP) {
      // eslint-disable-next-line no-await-in-loop -- one chunk at a time on a small pool
      const { meetupIds } = await bannedAmong(this.pool, {
        meetupIds: ids.slice(i, i + MAX_ACTIVE_LOOKUP),
        discordIds: [],
      });
      meetupIds.forEach((id) => found.add(id));
    }
    return found;
  }

  /**
   * One more thing an active ban is known by. One transaction holding the
   * ban's row lock, so two requests cannot pass the cap together and a lift
   * cannot land in between. Throws RangeError for a value that does not fit
   * its kind (the caller validates what a person typed).
   */
  async addIdentity(
    banId: number,
    kind: BanIdentityKind,
    value: string,
    addedBy: string,
  ): Promise<BanIdentityOutcome> {
    if (!isIdentityValue(kind, value) || !DISCORD_ID_RE.test(addedBy)) {
      throw new RangeError('bad ban identity');
    }
    if (!isSerialId(banId)) return { ok: false, reason: 'not-active' };
    return inDashboardTransaction(
      this.pool,
      'ban identity transaction',
      async (client) => {
        // As recording a ban does, and before the ban's row: a suspension
        // being recorded for this account, or for the Meetup account a
        // Discord one is linked to, is seen, or sees this.
        const memberId =
          kind === 'name'
            ? undefined
            : await meetupIdOfAccount(client, kind, value);
        if (memberId !== undefined) {
          await client.query(
            "SELECT pg_advisory_xact_lock($1, hashtext('suspension:' || $2))",
            [MEMBER_LOCK_CLASS, memberId],
          );
        }
        const reason = await refusalOf(client, banId, kind, value, true);
        if (reason !== undefined) {
          return { ok: false, reason } as const;
        }
        const inserted = await client.query<IdentityDbRow>(
          `INSERT INTO member_ban_identities (ban_id, kind, value, added_by)
           VALUES ($1, $2, $3, $4)
           RETURNING ${IDENTITY_COLUMNS}`,
          [banId, kind, value, addedBy],
        );
        return { ok: true, identity: toIdentity(inserted.rows[0]) } as const;
      },
      this.options,
    );
  }

  /** What addIdentity would refuse this with right now; stores nothing. */
  async identityRefusal(
    banId: number,
    kind: BanIdentityKind,
    value: string,
  ): Promise<BanIdentityRefusal | undefined> {
    if (!isSerialId(banId)) return 'not-active';
    return refusalOf(this.pool, banId, kind, value, false);
  }

  /**
   * The other bans this account is on, as the main id or an added one:
   * active ones first, at most five. A lifted ban of the same member as
   * `exceptBanId` is that person's own history, so it is left out.
   */
  async bansHolding(
    kind: Exclude<BanIdentityKind, 'name'>,
    value: string,
    exceptBanId: number,
    limit?: ReadLimit,
  ): Promise<BanHolder[]> {
    const result = await limitedRead<{
      id: number;
      member_id: string;
      member_name: string;
      active: boolean;
    }>(
      this.pool,
      'ban holders read',
      limit,
      `SELECT b.id, b.member_id, b.member_name, b.lifted_at IS NULL AS active
         FROM member_bans b
        WHERE b.id <> $3::int
          AND (($1::text = 'meetup' AND b.member_id = $2::text)
               OR EXISTS (SELECT 1 FROM member_ban_identities i
                           WHERE i.ban_id = b.id AND i.kind = $1::text
                             AND i.value = $2::text))
          AND (b.lifted_at IS NULL OR b.member_id IS DISTINCT FROM
                 (SELECT m.member_id FROM member_bans m WHERE m.id = $3::int))
        ORDER BY active DESC, b.id
        LIMIT 5`,
      [kind, value, exceptBanId],
    );
    return result.rows.map((row) => ({
      banId: row.id,
      memberId: row.member_id,
      memberName: row.member_name,
      active: row.active,
    }));
  }

  /**
   * On the same pool, for isBanned with a limit alone: it makes no table and
   * waits for none. The rule reads a missing table as nothing recorded.
   */
  static withoutSchema(): PostgresBanRepository {
    return new PostgresBanRepository(dashboardPoolOnly());
  }

  /**
   * Whether any of these accounts of one person counts as banned (the rule:
   * bannedAccounts.ts). No query when no id is valid. With a limit the
   * database itself ends a late statement, and the connection goes back.
   */
  async isBanned(accounts: AccountIds, limit?: ReadLimit): Promise<boolean> {
    const { meetupIds, discordIds } =
      limit === undefined
        ? await this.bannedAmong(accounts)
        : await inDashboardTransaction(
            this.pool,
            'limited account read',
            (client) => bannedAmong(client, accounts),
            {
              statementTimeoutMs: limit.timeoutMs,
              // Two statements, one after the other.
              giveUpAfterMs: 2 * limit.timeoutMs,
            },
          );
    return meetupIds.length > 0 || discordIds.length > 0;
  }

  /** Which of these accounts, of any number of people, count as banned. */
  async bannedAmong(accounts: AccountIds): Promise<AccountIds> {
    return bannedAmong(this.pool, accounts);
  }

  /**
   * What this call removed: undefined when it was already gone, is another
   * ban's, or the ban is lifted (a lifted ban's record no longer changes).
   */
  async removeIdentity(
    banId: number,
    identityId: number,
  ): Promise<BanIdentity | undefined> {
    if (!isSerialId(banId) || !isSerialId(identityId)) return undefined;
    const result = await this.pool.query<IdentityDbRow>(
      `DELETE FROM member_ban_identities i
        USING member_bans b
        WHERE i.id = $2 AND i.ban_id = $1
          AND b.id = i.ban_id AND b.lifted_at IS NULL
        RETURNING i.id, i.ban_id, i.kind, i.value, i.added_by, i.created_at`,
      [banId, identityId],
    );
    return result.rows[0] === undefined
      ? undefined
      : toIdentity(result.rows[0]);
  }

  /** The extra identities of these bans, oldest first; a ban with none is absent. */
  async identitiesOf(banIds: number[]): Promise<Map<number, BanIdentity[]>> {
    const ids = [...new Set(banIds)].filter(isSerialId);
    const byBan = new Map<number, BanIdentity[]>();
    if (ids.length === 0) return byBan;
    const result = await this.pool.query<IdentityDbRow>(
      `SELECT ${IDENTITY_COLUMNS} FROM member_ban_identities
        WHERE ban_id = ANY($1::int[]) ORDER BY ban_id, id`,
      [ids],
    );
    for (const row of result.rows) {
      const list = byBan.get(row.ban_id) ?? [];
      list.push(toIdentity(row));
      byBan.set(row.ban_id, list);
    }
    return byBan;
  }

  /** readBanWatchList on the pool. */
  async watchList(): Promise<BanWatchEntry[]> {
    return readBanWatchList(this.pool);
  }

  /**
   * Takes a sighting to post its alert. A token when this caller should post
   * now: the first time the ban, source and subject are seen together, or
   * when an earlier claim never posted and is no longer held (released, or
   * older than the lease). Undefined once it is posted, and while another
   * run holds it: two runs never both post; and when the ban is lifted or
   * no longer lists the id matched on. The token goes back with
   * markHitPosted or releaseHit. A re-ban is a new row with a new id, so it
   * claims (and alerts) again.
   *
   * The verify, link and server sightings of one Discord account are one
   * alert per ban: while one is posted or held, the others get undefined.
   * They are different rows, so claims for one account take turns on an
   * advisory lock; each statement after it sees what the last one stored.
   *
   * An id match is not held back by an alert (or a claim) for a name: it
   * takes the row over. A name match is held back by either, also by an id
   * match still waiting to be posted while the ban lists that id.
   *
   * A claim is a sighting at `seenAt`, or of now without it. Someone who
   * left (markLeft) after their alert and before that moment is claimed
   * again; one seen only before they left is not.
   */
  async claimHit(hit: BanHitClaim): Promise<string | undefined> {
    assertHitClaim(hit);
    const token = randomUUID();
    const shared = isDiscordSource(hit.source);
    const claim = (db: pg.Pool | pg.PoolClient) =>
      db.query(
        `INSERT INTO member_ban_hits
           (ban_id, source, subject_key, reason, other_id, claim_token, first_at)
         SELECT k.*
           FROM (VALUES ($1::int, $2::text, $3::text, $4::text, $5::text,
                         $7::text, COALESCE($10::timestamptz, now())))
                AS k(ban_id, source, subject_key, reason, other_id, token, seen_at)
          WHERE ${LISTED_SQL('k')}
            AND NOT EXISTS (
            SELECT 1 FROM member_ban_hits o
             WHERE o.ban_id = k.ban_id AND o.subject_key = k.subject_key
               AND o.source = ANY($8::text[]) AND o.source <> k.source
               AND (${CERTAIN('o.reason', '$9')} OR NOT ${CERTAIN('k.reason', '$9')})
               AND ((o.posted_at IS NOT NULL
                   AND (o.left_at IS NULL OR o.left_at >= k.seen_at))
                 OR (o.posted_at IS NULL
                   AND o.claimed_at >= now() - make_interval(mins => $6))))
         ON CONFLICT (ban_id, source, subject_key) DO UPDATE
           SET claimed_at = now(), claim_token = EXCLUDED.claim_token,
             ${REOPEN_SQL}
         WHERE (member_ban_hits.posted_at IS NULL
             AND member_ban_hits.claimed_at < now() - make_interval(mins => $6)
             AND ${AS_SURE_SQL('$9')})
            OR ${RETURNED_SQL('EXCLUDED.first_at')}
            OR ${SURER_SQL('$9')}`,
        [
          hit.banId,
          hit.source,
          hit.subjectKey,
          hit.reason,
          hit.otherId ?? null,
          BAN_HIT_LEASE_MINUTES,
          token,
          shared ? BAN_DISCORD_SOURCES : [],
          BAN_CERTAIN_REASONS,
          hit.seenAt ?? null,
        ],
      );
    const result = shared
      ? await inDashboardTransaction(
          this.pool,
          'ban hit claim transaction',
          async (client) => {
            await client.query(
              `SELECT pg_advisory_xact_lock($1, hashtext('ban-hit:' || $2::text))`,
              [MEMBER_LOCK_CLASS, `${hit.banId}:${hit.subjectKey}`],
            );
            return claim(client);
          },
          this.options,
        )
      : await claim(this.pool);
    return result.rowCount === 1 ? token : undefined;
  }

  /**
   * Stores sightings whose alert is still to be posted, held by nobody, so
   * one this run does not get to is offered by unpostedHits. A sighting that
   * was already alerted or that the ban no longer lists (see claimHit)
   * changes nothing; one already stored is only noted as seen again, so a
   * run posting it keeps its claim.
   */
  async storeHits(hits: readonly BanHitClaim[]): Promise<void> {
    hits.forEach(assertHitClaim);
    // One statement may touch a row once: the id match, when there are two.
    const rows = new Map<string, BanHitClaim>();
    for (const hit of hits) {
      const held = rows.get(banHitId(hit));
      if (
        held === undefined ||
        (isCertainReason(hit.reason) && !isCertainReason(held.reason))
      ) {
        rows.set(banHitId(hit), hit);
      }
    }
    if (rows.size === 0) return;
    const list = [...rows.values()];
    await this.pool.query(
      `INSERT INTO member_ban_hits
         (ban_id, source, subject_key, reason, other_id, claimed_at, first_at)
       SELECT k.ban_id, k.source, k.subject_key, k.reason, k.other_id,
              '-infinity', COALESCE(k.seen_at, now())
         FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[],
                     $8::timestamptz[])
              AS k(ban_id, source, subject_key, reason, other_id, seen_at)
        WHERE ${LISTED_SQL('k')}
          AND NOT ${ALERTED_SQL('k', '$6', '$7', 'COALESCE(k.seen_at, now())')}
        ORDER BY k.ban_id, k.source, k.subject_key
       ON CONFLICT (ban_id, source, subject_key) DO UPDATE
         SET claimed_at = CASE WHEN ${RETURNED_SQL('EXCLUDED.first_at')} OR ${SURER_SQL('$7')}
                               THEN '-infinity' ELSE member_ban_hits.claimed_at END,
             claim_token = CASE WHEN ${RETURNED_SQL('EXCLUDED.first_at')} OR ${SURER_SQL('$7')}
                                THEN NULL ELSE member_ban_hits.claim_token END,
             ${REOPEN_SQL}
       WHERE ${RETURNED_SQL('EXCLUDED.first_at')} OR ${SURER_SQL('$7')}
          OR (member_ban_hits.posted_at IS NULL AND ${AS_SURE_SQL('$7')})`,
      [
        list.map((hit) => hit.banId),
        list.map((hit) => hit.source),
        list.map((hit) => hit.subjectKey),
        list.map((hit) => hit.reason),
        list.map((hit) => hit.otherId ?? null),
        BAN_DISCORD_SOURCES,
        BAN_CERTAIN_REASONS,
        list.map((hit) => hit.seenAt ?? null),
      ],
    );
  }

  /**
   * The database's time, which every stored time is in: what was stored
   * before this call is earlier than it, what is stored after is not.
   */
  async clock(): Promise<Date> {
    const result = await this.pool.query<{ at: Date }>(
      `SELECT date_trunc('milliseconds', clock_timestamp())
                + interval '1 millisecond' AS at`,
    );
    return result.rows[0].at;
  }

  /**
   * Who was alerted for an active ban and where, RSVPs left out: whom the
   * daily run checks for having left, or come back.
   */
  async sightings(): Promise<BanSighting[]> {
    const result = await this.pool.query<HitDbRow & { gone: boolean }>(
      `SELECT h.ban_id, h.source, h.subject_key, h.reason, h.other_id,
              h.left_at IS NOT NULL AS gone
         FROM member_ban_hits h
         JOIN member_bans b ON b.id = h.ban_id
        WHERE h.posted_at IS NOT NULL AND b.lifted_at IS NULL
          AND h.source = ANY($1::text[])
        ORDER BY h.ban_id, h.source, h.subject_key`,
      [Object.values(PLACES).flatMap(({ sources }) => sources)],
    );
    return result.rows.map((row) => ({ ...toClaim(row), left: row.gone }));
  }

  /**
   * These people (Meetup ids for the group, Discord ids for the server) are
   * no longer in the place: their next sighting there alerts again. The
   * other places, and alerts for an RSVP, are not touched; nor, with
   * `before`, is an alert from that moment on: whoever says they are gone
   * looked before they came back.
   */
  async markLeft(
    place: BanPlace,
    ids: readonly string[],
    before?: Date,
  ): Promise<void> {
    if (!ids.every((id) => OTHER_ID.test(id))) {
      throw new RangeError('bad ban watch id');
    }
    if (ids.length === 0) return;
    const { sources, key } = PLACES[place];
    await this.pool.query(
      `UPDATE member_ban_hits SET left_at = now()
        WHERE source = ANY($1::text[]) AND subject_key = ANY($2::text[])
          AND left_at IS NULL AND posted_at < COALESCE($3::timestamptz, 'infinity')`,
      [sources, ids.map((id) => `${key}:${id}`), before ?? null],
    );
  }

  /**
   * Drops stored sightings that are no longer so before anyone was alerted
   * (`seenAt` from unpostedHits). They are kept as alerted and left right
   * then: not offered again, and alerted when they are seen anew. That says
   * nothing about a sighting from after it by another check. One that a run
   * holds, or that was seen again after `seenAt`, is left alone.
   */
  async settleHits(
    hits: readonly (BanHitKey & { seenAt: Date })[],
  ): Promise<void> {
    hits.forEach(assertHitKey);
    if (hits.length === 0) return;
    await this.pool.query(
      `UPDATE member_ban_hits h
          SET posted_at = now(), left_at = h.first_at, claim_token = NULL
         FROM unnest($1::int[], $2::text[], $3::text[], $4::timestamptz[])
              AS k(ban_id, source, subject_key, seen_at)
        WHERE h.ban_id = k.ban_id AND h.source = k.source
          AND h.subject_key = k.subject_key AND h.posted_at IS NULL
          AND h.claimed_at < now() - make_interval(mins => $5)
          AND date_trunc('milliseconds', h.first_at) <= k.seen_at`,
      [
        hits.map((hit) => hit.banId),
        hits.map((hit) => hit.source),
        hits.map((hit) => hit.subjectKey),
        hits.map((hit) => hit.seenAt),
        BAN_HIT_LEASE_MINUTES,
      ],
    );
  }

  /**
   * The alert landed: this sighting is never claimed again. Only for the
   * run whose claim still stands (`token` from claimHit).
   */
  async markHitPosted(key: BanHitKey, token: string): Promise<void> {
    assertHitKey(key);
    await this.pool.query(
      `UPDATE member_ban_hits SET posted_at = now()
        WHERE ban_id = $1 AND source = $2 AND subject_key = $3
          AND posted_at IS NULL AND claim_token = $4`,
      [key.banId, key.source, key.subjectKey, token],
    );
  }

  /**
   * The post failed: the next run may claim it at once. Only for the run
   * whose claim still stands, so a slow poster cannot free another's claim.
   */
  async releaseHit(key: BanHitKey, token: string): Promise<void> {
    assertHitKey(key);
    await this.pool.query(
      `UPDATE member_ban_hits SET claimed_at = '-infinity'
        WHERE ban_id = $1 AND source = $2 AND subject_key = $3
          AND posted_at IS NULL AND claim_token = $4`,
      [key.banId, key.source, key.subjectKey, token],
    );
  }

  /** The Meetup id the daily RSVP lookups last got through, if any. */
  async rsvpCursor(): Promise<string | undefined> {
    return this.cursor('rsvp-cursor');
  }

  async setRsvpCursor(memberId: string): Promise<void> {
    await this.setCursor('rsvp-cursor', memberId);
  }

  /** The Discord id the daily server lookups last got through, if any. */
  async serverCursor(): Promise<string | undefined> {
    return this.cursor('server-cursor');
  }

  async setServerCursor(discordId: string): Promise<void> {
    await this.setCursor('server-cursor', discordId);
  }

  private async cursor(name: WatchCursor): Promise<string | undefined> {
    const result = await this.pool.query<{ value: string }>(
      'SELECT value FROM member_ban_watch_state WHERE name = $1',
      [name],
    );
    return result.rows[0]?.value;
  }

  private async setCursor(name: WatchCursor, id: string): Promise<void> {
    if (typeof id !== 'string' || !OTHER_ID.test(id)) {
      throw new RangeError('bad ban watch cursor');
    }
    await this.pool.query(
      `INSERT INTO member_ban_watch_state (name, value)
       VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE
         SET value = EXCLUDED.value, updated_at = now()`,
      [name, id],
    );
  }

  /** Members whose last RSVP read failed, the longest since asked first. */
  async rsvpFailures(): Promise<string[]> {
    const result = await this.pool.query<{ name: string }>(
      `SELECT name FROM member_ban_watch_state
        WHERE starts_with(name, $1) ORDER BY updated_at, name`,
      [RSVP_FAIL],
    );
    return result.rows.map((row) => row.name.slice(RSVP_FAIL.length));
  }

  /**
   * Counts, per member, the runs in a row their RSVPs could not be read:
   * one more for each of `failed`, and back to none for each of `read` and
   * for anyone no longer among `candidates` (a lifted ban, someone who left
   * the group). Returns the counts of `failed`.
   */
  async noteRsvpReads(run: {
    candidates: readonly string[];
    read: readonly string[];
    failed: readonly string[];
  }): Promise<Map<string, number>> {
    const failed = [...new Set(run.failed)];
    if (!failed.every((id) => OTHER_ID.test(id))) {
      throw new RangeError('bad rsvp member id');
    }
    const read = new Set(run.read);
    const keep = [...run.candidates, ...failed]
      .filter((id) => !read.has(id))
      .map((id) => `${RSVP_FAIL}${id}`);
    return inDashboardTransaction(
      this.pool,
      'ban watch state transaction',
      async (client) => {
        await client.query(
          `DELETE FROM member_ban_watch_state
            WHERE starts_with(name, $1) AND NOT (name = ANY($2::text[]))`,
          [RSVP_FAIL, keep],
        );
        const result = await client.query<{ name: string; value: string }>(
          `INSERT INTO member_ban_watch_state AS s (name, value)
           SELECT f, '1' FROM unnest($1::text[]) f ORDER BY f
           ON CONFLICT (name) DO UPDATE
             SET value = (s.value::numeric + 1)::text, updated_at = now()
           RETURNING name, value`,
          [failed.map((id) => `${RSVP_FAIL}${id}`)],
        );
        return new Map(
          result.rows.map((row) => [
            row.name.slice(RSVP_FAIL.length),
            Number(row.value),
          ]),
        );
      },
      this.options,
    );
  }

  /**
   * Which of these sightings already had their alert posted, as banHitId:
   * by the same check, or for a Discord account by another one (see
   * claimHit). With a reason, only when that alert was at least as sure. An
   * alert the person left behind before `seenAt` (now) does not count.
   */
  async postedHits(
    keys: readonly (BanHitKey & { reason?: BanHitReason; seenAt?: Date })[],
  ): Promise<string[]> {
    keys.forEach(assertHitKey);
    if (keys.length === 0) return [];
    const result = await this.pool.query<
      Pick<HitDbRow, 'ban_id' | 'source' | 'subject_key'>
    >(
      `SELECT k.ban_id, k.source, k.subject_key
         FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $7::timestamptz[])
              AS k(ban_id, source, subject_key, reason, seen_at)
        WHERE ${ALERTED_SQL('k', '$5', '$6', 'COALESCE(k.seen_at, now())')}`,
      [
        keys.map((key) => key.banId),
        keys.map((key) => key.source),
        keys.map((key) => key.subjectKey),
        // No reason asks about any alert, as a name match does.
        keys.map((key) => key.reason ?? 'name'),
        BAN_DISCORD_SOURCES,
        BAN_CERTAIN_REASONS,
        keys.map((key) => key.seenAt ?? null),
      ],
    );
    return result.rows.map((row) =>
      banHitId({
        banId: row.ban_id,
        source: row.source,
        subjectKey: row.subject_key,
      }),
    );
  }

  /**
   * Sightings of active bans whose alert never landed and that no run holds
   * now: the daily run posts these again. Id matches first, and one of each
   * person's RSVPs before anyone's second, so the limit leaves nobody out
   * for long; then oldest first. Not one that was since alerted by another
   * check (it is settled), nor a kind this build cannot write an alert for,
   * nor the reused-picture check's: that has its own flag and finds its own
   * again. Each with when it was last seen (`seenAt`).
   */
  async unpostedHits(limit: number): Promise<BanHitClaim[]> {
    const result = await this.pool.query<HitDbRow & { first_at: Date }>(
      `SELECT h.ban_id, h.source, h.subject_key, h.reason, h.other_id, h.first_at
         FROM member_ban_hits h
         JOIN member_bans b ON b.id = h.ban_id
        WHERE h.posted_at IS NULL
          AND h.source <> 'picture'
          AND b.lifted_at IS NULL
          AND h.claimed_at < now() - make_interval(mins => $1)
          AND h.source = ANY($5::text[]) AND h.reason = ANY($6::text[])
          AND NOT ${ALERTED_SQL('h', '$3', '$4', 'h.first_at')}
        ORDER BY NOT ${CERTAIN('h.reason', '$4')},
                 row_number() OVER (
                   PARTITION BY h.ban_id, h.source, split_part(h.subject_key, ':e:', 1)
                   ORDER BY h.first_at, h.subject_key),
                 h.first_at, h.ban_id, h.source, h.subject_key
        LIMIT $2`,
      [
        BAN_HIT_LEASE_MINUTES,
        Math.max(0, Math.min(Math.trunc(limit), 1000)),
        BAN_DISCORD_SOURCES,
        BAN_CERTAIN_REASONS,
        BAN_HIT_SOURCES,
        BAN_HIT_REASONS,
      ],
    );
    return result.rows.map((row) => ({
      ...toClaim(row),
      seenAt: row.first_at,
    }));
  }

  async deleteAllForTest(): Promise<void> {
    await this.pool.query('DELETE FROM member_bans');
  }
}
