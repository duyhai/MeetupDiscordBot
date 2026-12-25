import pg from 'pg';

import Configuration from '../../configuration.js';
import { isCertainReason } from '../bans/types.js';
import { buildBanIndex, matchSubject } from '../bans/watch/match.js';
import { CHECKIN_ID } from '../checkin/types.js';
import { sniffImageType } from '../helpers/imageBytes.js';
import { pacificToday } from '../helpers/suspensionList.js';
import { OneAtATime } from '../../util/oneAtATime.js';
import { sleep } from '../../util/sleep.js';
import {
  NO_PAIRS,
  NotTherePairs,
  ReadNotThere,
  notThereOrNone,
} from '../noShows/attendance.js';
import {
  KNOWN_PEOPLE_RULES,
  KnownPeopleRules,
  LEFT_OUT_MONTHS,
  PersonFacts,
  RefusedPerson,
  SavedBatch,
  SavedPerson,
  SavedPersonState,
  SaveOutcome,
  UndoOutcome,
  leftOutReasons,
} from '../photoBackfill/types.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  limitedRead,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureBanSchema, readBanWatchList } from './postgresBanRepository.js';
import {
  ensureCheckinSchema,
  hostSaidAtSql,
} from './postgresCheckinRepository.js';
import {
  MAX_THUMB_BYTES,
  PostgresIdentityRepository,
} from './postgresIdentityRepository.js';
import { PostgresMemberRepository } from './postgresMemberRepository.js';
import { ensureSuspensionSchema } from './postgresSuspensionRepository.js';

const DISCORD_ID = /^[0-9]{17,20}$/;
/**
 * A leader's Meetup member id. Shorter than any Discord id, so the one can
 * never be stored as the other: member_photo_checks itself takes both.
 */
const LEADER_MEETUP_ID = /^[1-9][0-9]{0,15}$/;
const DISCORD_ID_SQL = `'${DISCORD_ID.source}'`;
const LEADER_MEETUP_ID_SQL = `'${LEADER_MEETUP_ID.source}'`;
const MAX_SERIAL = 2 ** 31 - 1;

/** Advisory lock class: one save or undo at a time. */
const PHOTO_BACKFILL_LOCK_CLASS = 52082;

/**
 * Idempotent; runs under the dashboard schema lock, after the tables it is
 * used with. On an existing schema it only reads the catalog (CREATE INDEX
 * IF NOT EXISTS would lock the table first, so it is guarded). No names.
 *
 * - photo_check_batches: one row per save; its id is batch_id in
 *   member_photo_checks. `undone_at` is set when the whole save is undone.
 * - photo_check_log: one line per person per change, append-only. Undo
 *   deletes the member_photo_checks row, so this is what still says who
 *   marked whom. A leader who undoes needs no linked Meetup account.
 * - photo_check_left_out: who a leader left unticked in a save, or took
 *   back, and when, so that they start unticked for that leader the next
 *   time. It says what one leader remembers and nothing about the person:
 *   read for that leader only, and no reason to leave anyone off.
 */
export const PHOTO_BACKFILL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS photo_check_batches (
  id                SERIAL PRIMARY KEY,
  saved_by_discord  TEXT NOT NULL CHECK (saved_by_discord ~ ${DISCORD_ID_SQL}),
  saved_by_meetup   TEXT NOT NULL CHECK (saved_by_meetup ~ ${LEADER_MEETUP_ID_SQL}),
  saved_at          TIMESTAMPTZ NOT NULL,
  people            INTEGER NOT NULL CHECK (people > 0),
  undone_at         TIMESTAMPTZ,
  undone_by_discord TEXT CHECK (undone_by_discord ~ ${DISCORD_ID_SQL}),
  undone_by_meetup  TEXT CHECK (undone_by_meetup ~ ${LEADER_MEETUP_ID_SQL}),
  CHECK ((undone_at IS NULL) = (undone_by_discord IS NULL)),
  CHECK (undone_at IS NOT NULL OR undone_by_meetup IS NULL)
);
CREATE TABLE IF NOT EXISTS photo_check_log (
  id         BIGSERIAL PRIMARY KEY,
  batch_id   INTEGER NOT NULL REFERENCES photo_check_batches (id),
  member_id  TEXT NOT NULL CHECK (member_id ~ '${CHECKIN_ID.source}'),
  change     TEXT NOT NULL CHECK (change IN ('marked', 'undone')),
  by_discord TEXT NOT NULL CHECK (by_discord ~ ${DISCORD_ID_SQL}),
  by_meetup  TEXT CHECK (by_meetup ~ ${LEADER_MEETUP_ID_SQL}),
  at         TIMESTAMPTZ NOT NULL,
  CHECK (change = 'undone' OR by_meetup IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS photo_check_left_out (
  leader_discord TEXT NOT NULL CHECK (leader_discord ~ ${DISCORD_ID_SQL}),
  member_id      TEXT NOT NULL CHECK (member_id ~ '${CHECKIN_ID.source}'),
  left_out_at    TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (leader_discord, member_id)
);
DO $do$
BEGIN
  IF to_regclass(quote_ident(current_schema()) || '.photo_check_log_batch_idx') IS NULL THEN
    CREATE INDEX photo_check_log_batch_idx ON photo_check_log (batch_id, member_id);
  END IF;
END
$do$;
`;

/**
 * PHOTO_BACKFILL_SCHEMA_SQL in one transaction under the dashboard schema
 * lock, after the dashboard-pool tables the queries here read. Each step
 * has its own transaction, as at every other caller.
 */
export async function ensurePhotoBackfillSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await ensureCheckinSchema(pool, options);
  await ensureBanSchema(pool, options);
  await ensureSuspensionSchema(pool, options);
  await inDashboardTransaction(
    pool,
    'photo backfill schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(PHOTO_BACKFILL_SCHEMA_SQL);
    },
    options,
  );
}

/**
 * The facts about everyone active ($4 null), or about exactly the asked
 * ids. One statement, no image bytes.
 *
 * An event counts by the attended rule (countsAsAttended; the test holds
 * the title regex to it): PAST, not deleted, not called cancelled. Whoever
 * said yes came, and so did its hosts, who may have no RSVP; Open Houses
 * count for both. WAITLIST never does, nor an event the person was not at
 * ($7 and $8, pairs of the same length): whether our no-show marks say so is
 * decided in src/lib/noShows alone, as for every other attendance number.
 *
 * A host's doubt counts until a later match, whatever else was marked since
 * (event_checkin_doubts, and the marks for one stored before that table).
 * Leadership correcting a mark is neither: it changes no date of either.
 *
 * Bans are not read here (withBans).
 */
const FACTS_SQL = `
WITH events AS (
  SELECT event_id, date_time, host_ids FROM meetup_events
   WHERE status = 'PAST' AND deleted_at IS NULL AND title !~* 'cancell?ed'
     AND date_time <= $1::timestamptz
     AND date_time >= $1::timestamptz - make_interval(months => $2::int)
), came AS (
  SELECT r.member_id, e.event_id, e.date_time
    FROM events e JOIN meetup_event_rsvps r USING (event_id)
   WHERE r.status IN ('YES', 'ATTENDED')
  UNION
  SELECT h.member_id, e.event_id, e.date_time
    FROM events e CROSS JOIN LATERAL unnest(e.host_ids) AS h (member_id)
), active AS (
  SELECT member_id, count(*)::int AS events, max(date_time) AS last_event
    FROM came c WHERE member_id ~ '${CHECKIN_ID.source}'
     AND NOT EXISTS (SELECT 1 FROM unnest($7::text[], $8::text[]) AS n (event_id, member_id)
                      WHERE n.event_id = c.event_id
                        AND n.member_id = c.member_id)
   GROUP BY member_id
), asked AS (
  SELECT member_id FROM active WHERE $4::text[] IS NULL AND events >= $3::int
  UNION
  SELECT unnest($4::text[])
), answers AS (
  SELECT member_id,
         max(at) FILTER (WHERE doubt) AS not_sure_at,
         max(at) FILTER (WHERE NOT doubt) AS matched_at
    FROM (SELECT member_id, ${hostSaidAtSql('m')} AS at,
                 answer = 'not-sure' AS doubt
            FROM event_checkin_marks m WHERE answer IN ('not-sure', 'matched')
          UNION ALL
          SELECT member_id, doubted_at, true FROM event_checkin_doubts) said
   GROUP BY member_id
)
SELECT p.member_id, m.name,
       COALESCE(a.events, 0) AS events, a.last_event,
       m.meetup_member_id IS NOT NULL AS on_file,
       COALESCE(octet_length(m.photo_thumb) BETWEEN 1 AND ${MAX_THUMB_BYTES}, false) AS has_photo,
       (m.meetup_member_id IS NULL OR m.photo_id IS NOT NULL
         OR m.photo_thumb IS NOT NULL) AS photo_on_meetup,
       EXISTS (SELECT 1 FROM member_photo_checks c
                WHERE c.meetup_member_id = p.member_id) AS photo_checked,
       l.discord_user_id,
       EXISTS (SELECT 1 FROM suspension_records s
                WHERE s.member_id = p.member_id AND s.voided_at IS NULL
                  AND (s.suspended_at AT TIME ZONE 'UTC')::date + s.duration_days - 1
                      >= $6::date) AS suspended,
       CASE WHEN w.matched_at > w.not_sure_at THEN NULL
            ELSE w.not_sure_at END AS not_sure_at
  FROM asked p
  LEFT JOIN active a USING (member_id)
  LEFT JOIN answers w USING (member_id)
  LEFT JOIN members l ON l.meetup_id = p.member_id
  LEFT JOIN meetup_identity m
         ON m.scope_id = $5 AND m.meetup_member_id = p.member_id
 ORDER BY events DESC, a.last_event DESC NULLS LAST,
          length(p.member_id), p.member_id`;

interface FactsRow {
  member_id: string;
  name: string | null;
  events: number;
  last_event: Date | null;
  on_file: boolean;
  has_photo: boolean;
  photo_on_meetup: boolean;
  photo_checked: boolean;
  discord_user_id: string | null;
  suspended: boolean;
  not_sure_at: Date | null;
}

/**
 * The facts, with bans as the ban watch means them: an active ban that
 * matches this Meetup id, or the Discord account linked to it, for certain.
 * Someone who only has a banned person's name is not banned.
 */
async function withBans(
  db: pg.Pool | pg.PoolClient,
  rows: readonly FactsRow[],
): Promise<PersonFacts[]> {
  const index = buildBanIndex(await readBanWatchList(db));
  return rows.map((row) => toFacts(row, isBanned(index, row)));
}

const isBanned = (
  index: ReturnType<typeof buildBanIndex>,
  row: { member_id: string; discord_user_id: string | null },
): boolean =>
  matchSubject(index, {
    meetupId: row.member_id,
    discordId: row.discord_user_id ?? undefined,
  }).some((match) => isCertainReason(match.reason));

const toFacts = (row: FactsRow, banned: boolean): PersonFacts => ({
  memberId: row.member_id,
  name: row.name,
  events: row.events,
  lastEvent: row.last_event,
  onFile: row.on_file,
  hasPhoto: row.has_photo,
  photoOnMeetup: row.photo_on_meetup,
  photoChecked: row.photo_checked,
  banned,
  suspended: row.suspended,
  notSureAt: row.not_sure_at,
});

/** What we know about an id that nothing stored can belong to. */
const nobody = (memberId: string): PersonFacts => ({
  memberId,
  name: null,
  events: 0,
  lastEvent: null,
  onFile: false,
  hasPhoto: false,
  photoOnMeetup: true,
  photoChecked: false,
  banned: false,
  suspended: false,
  notSureAt: null,
});

/**
 * How long a save or undo waits for one lock, and how long it may hold up
 * hosts' marks and new bans, all its statements together. Postgres keeps
 * these two. `workMs` is ours, for a connection that has gone silent, on
 * which Postgres cannot be heard: the whole of the work, after which its
 * connection is dropped and the next one has its turn. Less than
 * MAX_TURN_WAIT_MS, so that one is still waiting. `askMs`: for how long
 * Postgres is asked what became of work that was given up on at its end
 * (wasStored); nobody waits behind that.
 */
export const LIMITS = {
  waitMs: 2_000,
  holdMs: 5_000,
  workMs: 7_500,
  askMs: 20_000,
};
/**
 * How long a save or undo waits for its turn in this process. Less than the
 * page waits for its answer, so none starts after the page gave up on it.
 */
export const MAX_TURN_WAIT_MS = 8_000;

/**
 * One save or undo at a time, and none while a host's mark is half
 * written. A mark holds event_checkin_marks for writing until it commits,
 * so this waits for the ones under way and new ones wait for this: their
 * photo check is then written, or seen, whole. Both locks are taken before
 * any row is touched, so this never waits while holding something a mark
 * needs.
 *
 * Marks made at the door wait behind this, even while it waits itself, so
 * from the second lock on everything has short limits: a save or undo that
 * meets a slow database fails (nothing is changed, and it can be sent
 * again) and the marks go through. Postgres limits one statement at a time,
 * so the answer is a function to call before each statement that follows:
 * it gives that statement only what is left of holdMs. Postgres does not
 * limit the commit itself, where nothing is left to do (no deferred
 * constraint on these tables).
 */
async function lockOutOthers(
  client: pg.PoolClient,
  { waitMs, holdMs }: typeof LIMITS,
): Promise<() => Promise<void>> {
  await client.query('SELECT pg_advisory_xact_lock($1, 0)', [
    PHOTO_BACKFILL_LOCK_CLASS,
  ]);
  const until = performance.now() + holdMs;
  const withinLimit = async (): Promise<void> => {
    const left = Math.floor(until - performance.now());
    if (left < 1) {
      // As Postgres says it: query_canceled.
      throw new PhotoBackfillStorageError('57014');
    }
    await client.query(
      `SELECT set_config('lock_timeout', $1, true),
              set_config('statement_timeout', $2, true),
              set_config('idle_in_transaction_session_timeout', $2, true)`,
      [`${waitMs}ms`, `${left}ms`],
    );
  };
  await withinLimit();
  await client.query('LOCK TABLE event_checkin_marks IN SHARE MODE');
  return withinLimit;
}

/**
 * No ban is added or lifted from here to the end of the transaction, so a
 * ban is either seen by this save or recorded after it. Taken as late as
 * possible: recording a ban matters more than this save, which fails first
 * (lockOutOthers). No ban write touches anything lockOutOthers holds, so
 * the two cannot block each other for good.
 */
async function holdBans(
  client: pg.PoolClient,
  withinLimit: () => Promise<void>,
): Promise<void> {
  await withinLimit();
  await client.query('LOCK TABLE member_bans IN SHARE MODE');
  await withinLimit();
  await client.query('LOCK TABLE member_ban_identities IN SHARE MODE');
}

/** The Meetup id linked to this leader's Discord account, if any. */
async function leaderMeetupId(
  client: pg.PoolClient,
  leaderDiscordId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ meetup_id: string | null }>(
    'SELECT meetup_id FROM members WHERE discord_user_id = $1',
    [leaderDiscordId],
  );
  const id = rows[0]?.meetup_id ?? null;
  if (id !== null && !LEADER_MEETUP_ID.test(id)) {
    throw new Error("a leader's linked id is not a Meetup member id");
  }
  return id;
}

/**
 * Postgres refused something. Only its code is kept: the detail of a
 * Postgres error names the row, member ids included, and whoever catches
 * this may log it whole.
 */
export class PhotoBackfillStorageError extends Error {
  constructor(readonly code: string | undefined) {
    super(`photo check storage failed (${code ?? 'no code'})`);
    this.name = 'PhotoBackfillStorageError';
  }
}

async function withoutDetails<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof pg.DatabaseError) {
      throw new PhotoBackfillStorageError(error.code);
    }
    throw error;
  }
}

interface BatchRow {
  id: number;
  saved_by_discord: string;
  saved_at: Date;
  people: number;
  still_marked: number;
  undone_at: Date | null;
  undone_by_discord: string | null;
}

const BATCHES_SQL = `
SELECT b.id, b.saved_by_discord, b.saved_at, b.people,
       (SELECT count(*)::int FROM member_photo_checks c
         WHERE c.source = 'backfill' AND c.batch_id = b.id) AS still_marked,
       b.undone_at, b.undone_by_discord
  FROM photo_check_batches b`;

function undoneBy(at: Date | null, byDiscord: string | null) {
  return at !== null && byDiscord !== null ? { at, byDiscord } : null;
}

const toBatch = (row: BatchRow): SavedBatch => ({
  id: row.id,
  savedByDiscord: row.saved_by_discord,
  savedAt: row.saved_at,
  people: row.people,
  stillMarked: row.still_marked,
  undone: undoneBy(row.undone_at, row.undone_by_discord),
});

interface SavedPersonRow {
  member_id: string;
  name: string | null;
  discord_user_id: string | null;
  source: string | null;
  this_save: boolean;
  undone_at: Date | null;
  undone_by: string | null;
}

function stateOf(row: SavedPersonRow): SavedPersonState {
  if (row.this_save) {
    return 'marked';
  }
  if (row.source === 'host') {
    return 'host-check';
  }
  if (row.source !== null) {
    return 'other-save';
  }
  return row.undone_at !== null ? 'undone' : 'not-sure';
}

const isBatchId = (id: number) =>
  Number.isInteger(id) && id >= 1 && id <= MAX_SERIAL;

/** People marked as photo-checked by the Leadership Team, save by save. */
export class PostgresPhotoBackfillRepository {
  private static singleton:
    Promise<PostgresPhotoBackfillRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    readonly rules: Readonly<KnownPeopleRules> = KNOWN_PEOPLE_RULES,
    /** Tests on a slow machine give more room. */
    private readonly limits: Readonly<typeof LIMITS> = LIMITS,
    /** Absent in production: the read that all pages share. */
    private readonly readNotThere?: ReadNotThere,
  ) {}

  /**
   * Events people were not at by our own no-show marks: nobody while the
   * switch or check-in is off, or when that cannot be read within a page's
   * limit, as on the other staff pages. Never asked with a connection or a
   * lock in hand.
   */
  private async missed(): Promise<NotTherePairs> {
    return (await notThereOrNone(this.readNotThere))?.pairs() ?? NO_PAIRS;
  }

  /**
   * Postgres lets one save or undo through at a time anyway
   * (lockOutOthers), also behind one that was given up on here and is not
   * over there. Waiting for that there would keep a connection each,
   * and the pool has few: hosts' marks need them too.
   */
  private readonly turns = new OneAtATime(MAX_TURN_WAIT_MS);

  /** The tables are made on the first call, never at boot. */
  static instance(): Promise<PostgresPhotoBackfillRepository> {
    if (this.singleton === undefined) {
      const pending = (async () => {
        // These two make their own tables, which the queries here read.
        await PostgresMemberRepository.instance();
        await PostgresIdentityRepository.instance();
        const pool = await dashboardPool();
        await ensurePhotoBackfillSchema(pool);
        return new PostgresPhotoBackfillRepository(pool);
      })();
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

  /** Everyone active by the rules, most events first, left out or not. */
  async activePeople(now: Date): Promise<PersonFacts[]> {
    const missed = await this.missed();
    return withoutDetails(async () =>
      withBans(this.pool, await this.facts(this.pool, now, null, missed)),
    );
  }

  /**
   * The newest reading of the group's events, once it and a full one have
   * ended; null otherwise. A later reading has a higher number.
   */
  async eventsRead(): Promise<number | null> {
    return withoutDetails(async () => {
      const { rows } = await this.pool.query<{ run: number }>(
        `SELECT max(id) AS run FROM meetup_snapshot_runs
         HAVING bool_and(finished_at IS NOT NULL) AND bool_or(kind = 'full')`,
      );
      return rows[0]?.run ?? null;
    });
  }

  /** The same facts about exactly these people, in the list's order. */
  async peopleById(
    memberIds: readonly string[],
    now: Date,
  ): Promise<PersonFacts[]> {
    const missed = await this.missed();
    return withoutDetails(async () =>
      withBans(this.pool, await this.facts(this.pool, now, memberIds, missed)),
    );
  }

  /**
   * photoPrint of each stored photo that can be shown. The first bytes say
   * whether it is a picture, as they do when it is served.
   */
  async photoPrints(
    memberIds: readonly string[],
  ): Promise<Map<string, string>> {
    return withoutDetails(() => this.prints(this.pool, memberIds));
  }

  private async prints(
    db: pg.Pool | pg.PoolClient,
    memberIds: readonly string[],
  ): Promise<Map<string, string>> {
    const { rows } = await db.query<{
      id: string;
      head: Buffer;
      print: string;
    }>(
      `SELECT meetup_member_id AS id, substring(photo_thumb FROM 1 FOR 16) AS head,
              encode(sha256(photo_thumb), 'hex') AS print
         FROM meetup_identity
        WHERE scope_id = $1 AND meetup_member_id = ANY($2::text[])
          AND octet_length(photo_thumb) BETWEEN 1 AND ${MAX_THUMB_BYTES}`,
      [Configuration.meetup.groupId, [...memberIds]],
    );
    return new Map(
      rows
        .filter((row) => sniffImageType(row.head) !== undefined)
        .map((row) => [row.id, row.print]),
    );
  }

  /** Who of these this leader left out before, and not too long ago. */
  async leftOutBy(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    now: Date;
  }): Promise<Set<string>> {
    return withoutDetails(async () => {
      const { rows } = await this.pool.query<{ member_id: string }>(
        `SELECT member_id FROM photo_check_left_out
          WHERE leader_discord = $1 AND member_id = ANY($2::text[])
            AND left_out_at > $3::timestamptz - make_interval(months => ${LEFT_OUT_MONTHS})`,
        [input.leaderDiscordId, [...input.memberIds], input.now],
      );
      return new Set(rows.map((row) => row.member_id));
    });
  }

  /**
   * Deletes what is kept about people who left the group, for every leader,
   * about whoever is not among `cameWithPhoto`, and whatever is too old. An
   * empty `cameWithPhoto` says that our records are not there, not that
   * nobody came, so it deletes nothing; nor does it when the group's events
   * were being read as that list was made, or have begun to be read again
   * since (`eventsRead`: someone's last one may not be on it), or for a save
   * made after `now`. Nor about someone marked as a no-show in those months,
   * though they are not on the list: that mark can be corrected, and may have
   * been since the list was read. A row that a save is writing is passed
   * over, so the two never wait for each other.
   */
  async forgetLeftOut(input: {
    goneIds: readonly string[];
    cameWithPhoto: readonly string[];
    eventsRead: number | null;
    now: Date;
  }): Promise<void> {
    await withoutDetails(() =>
      this.pool.query(
        `DELETE FROM photo_check_left_out o
          USING (SELECT leader_discord, member_id FROM photo_check_left_out l
                  WHERE member_id = ANY($1::text[])
                     OR left_out_at <= $2::timestamptz - make_interval(months => ${LEFT_OUT_MONTHS})
                     OR (cardinality($3::text[]) > 0
                         AND member_id <> ALL ($3::text[]) AND left_out_at <= $2
                         AND $4::int = (SELECT max(id) FROM meetup_snapshot_runs)
                         AND NOT EXISTS (
                           SELECT 1 FROM event_checkin_log n
                            WHERE n.member_id = l.member_id AND n.new_answer = 'no-show'
                              AND n.at > $2::timestamptz - make_interval(months => ${LEFT_OUT_MONTHS})))
                    FOR UPDATE SKIP LOCKED) x
          WHERE o.leader_discord = x.leader_discord AND o.member_id = x.member_id`,
        [
          [...input.goneIds],
          input.now,
          [...input.cameWithPhoto],
          input.eventsRead,
        ],
      ),
    );
  }

  private async leaveOut(
    client: pg.PoolClient,
    leaderDiscordId: string,
    memberIds: readonly string[],
    now: Date,
  ): Promise<void> {
    await client.query(
      `INSERT INTO photo_check_left_out (leader_discord, member_id, left_out_at)
       SELECT $1, unnest($2::text[]), $3
       ON CONFLICT (leader_discord, member_id)
         DO UPDATE SET left_out_at = EXCLUDED.left_out_at`,
      [leaderDiscordId, [...memberIds], now],
    );
  }

  /** The saves, newest first. */
  async savedBatches(input: {
    offset: number;
    limit: number;
  }): Promise<SavedBatch[]> {
    return withoutDetails(async () => {
      const { rows } = await this.pool.query<BatchRow>(
        `${BATCHES_SQL} ORDER BY b.id DESC OFFSET $1 LIMIT $2`,
        [input.offset, input.limit],
      );
      return rows.map(toBatch);
    });
  }

  /**
   * One save with everyone it marked and what became of them, in the order
   * they were on the page. A banned person's name is held back.
   */
  async savedBatch(
    batchId: number,
  ): Promise<{ batch: SavedBatch; people: SavedPerson[] } | undefined> {
    if (!isBatchId(batchId)) {
      return undefined;
    }
    return withoutDetails(async () => {
      const batch = await this.pool.query<BatchRow>(
        `${BATCHES_SQL} WHERE b.id = $1`,
        [batchId],
      );
      if (batch.rows.length === 0) {
        return undefined;
      }
      const { rows } = await this.pool.query<SavedPersonRow>(
        `SELECT l.member_id, m.name, d.discord_user_id, c.source,
                COALESCE(c.source = 'backfill' AND c.batch_id = l.batch_id, false) AS this_save,
                u.at AS undone_at, u.by_discord AS undone_by
           FROM photo_check_log l
           LEFT JOIN photo_check_log u
                  ON u.batch_id = l.batch_id AND u.member_id = l.member_id
                 AND u.change = 'undone'
           LEFT JOIN member_photo_checks c ON c.meetup_member_id = l.member_id
           LEFT JOIN members d ON d.meetup_id = l.member_id
           LEFT JOIN meetup_identity m
                  ON m.scope_id = $2 AND m.meetup_member_id = l.member_id
          WHERE l.batch_id = $1 AND l.change = 'marked'
          ORDER BY l.id`,
        [batchId, Configuration.meetup.groupId],
      );
      const index = buildBanIndex(await readBanWatchList(this.pool));
      return {
        batch: toBatch(batch.rows[0]),
        people: rows.map((row): SavedPerson => {
          const nameHidden = isBanned(index, row);
          return {
            memberId: row.member_id,
            name: nameHidden ? null : row.name,
            nameHidden,
            state: stateOf(row),
            undone: undoneBy(row.undone_at, row.undone_by),
          };
        }),
      };
    });
  }

  /**
   * When only the answer to its COMMIT is missing, Postgres may have stored
   * the work or not. It is then asked, so that whoever called does what
   * belongs to a save that happened, and only then.
   */
  private async transaction<T>(
    label: string,
    run: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const atItsEnd: { work?: { result: T; id: string } } = {};
    try {
      return await withoutDetails(() =>
        this.turns.run(() =>
          inDashboardTransaction(
            this.pool,
            label,
            async (client) => {
              const result = await run(client);
              // Null when nothing was written.
              const { rows } = await client.query<{ id: string | null }>(
                'SELECT txid_current_if_assigned()::text AS id',
              );
              const { id } = rows[0];
              atItsEnd.work = id === null ? undefined : { result, id };
              return result;
            },
            { giveUpAfterMs: this.limits.workMs },
          ),
        ),
      );
    } catch (error) {
      const { work } = atItsEnd;
      if (work !== undefined && (await this.wasStored(work.id))) {
        return work.result;
      }
      throw error;
    }
  }

  /**
   * Whether this transaction was committed. While Postgres is not done with
   * it, it is asked again every second; false when it does not say in time.
   */
  private async wasStored(transactionId: string): Promise<boolean> {
    const until = performance.now() + this.limits.askMs;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const status = await limitedRead<{ status: string | null }>(
        this.pool,
        'photo check outcome read',
        { timeoutMs: 1_000 },
        'SELECT txid_status($1::bigint) AS status',
        [transactionId],
      ).then(
        ({ rows }) => rows[0].status,
        () => 'not known',
      );
      if (status === 'committed' || status === 'aborted') {
        return status === 'committed';
      }
      if (performance.now() + 1_000 > until) {
        return false;
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(1_000);
    }
  }

  private async facts(
    db: pg.Pool | pg.PoolClient,
    now: Date,
    memberIds: readonly string[] | null,
    missed: NotTherePairs,
  ): Promise<FactsRow[]> {
    const { rows } = await db.query<FactsRow>(FACTS_SQL, [
      now,
      this.rules.activeMonths,
      this.rules.activeMinEvents,
      memberIds,
      Configuration.meetup.groupId,
      pacificToday(now),
      missed.eventIds,
      missed.memberIds,
    ]);
    return rows;
  }

  /**
   * Marks these people as photo-checked, in one save. All or nobody: when
   * anyone no longer belongs on the list, nothing is written and the answer
   * says who and why. The exception is someone photo-checked meanwhile, who
   * is skipped, and whose first record stands.
   *
   * `leaderDiscordId` is how staff sign in. The Meetup id stored as
   * checked_by is looked up here and never taken from the caller. `inGroup`
   * is Meetup's answer, read before this is called (saveKnownPeople).
   * `seenPhotos` is what the server sent this leader (SeenPhotos): nobody
   * is marked whose photo they were not shown, or who has another one now.
   * `leftOut` is remembered with the save, for this leader (leftOutBy).
   * Our no-show marks are read just before, like `inGroup`: one made while
   * this save waits its turn is not seen by it. Every other fact is.
   */
  async save(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    leftOut: readonly string[];
    inGroup: ReadonlySet<string>;
    seenPhotos: ReadonlyMap<string, string>;
    now: Date;
  }): Promise<SaveOutcome> {
    const { leaderDiscordId, inGroup, seenPhotos, now } = input;
    const memberIds = [...new Set(input.memberIds)];
    if (!DISCORD_ID.test(leaderDiscordId) || memberIds.length === 0) {
      throw new RangeError('not a photo check save');
    }
    const missed = await this.missed();
    return this.transaction(
      'photo check save transaction',
      async (client): Promise<SaveOutcome> => {
        const withinLimit = await lockOutOthers(client, this.limits);
        await withinLimit();
        const leader = await leaderMeetupId(client, leaderDiscordId);
        if (leader === null) {
          return { kind: 'not-linked' };
        }
        await withinLimit();
        const rows = await this.facts(
          client,
          now,
          memberIds.filter((id) => CHECKIN_ID.test(id)),
          missed,
        );
        await withinLimit();
        const prints = await this.prints(client, memberIds);
        await holdBans(client, withinLimit);
        await withinLimit();
        const facts = new Map(
          (await withBans(client, rows)).map((p) => [p.memberId, p]),
        );
        const marked: string[] = [];
        const alreadyChecked: string[] = [];
        const dropped: RefusedPerson[] = [];
        for (const memberId of memberIds) {
          const person = facts.get(memberId) ?? nobody(memberId);
          const reasons = leftOutReasons(
            person,
            inGroup.has(memberId),
            this.rules,
          );
          const seen = seenPhotos.get(memberId);
          if (reasons.length === 0 && seen === undefined) {
            dropped.push({
              memberId,
              reasons: ['photo-not-seen'],
              notSureAt: null,
            });
          } else if (reasons.length === 0 && seen !== prints.get(memberId)) {
            dropped.push({
              memberId,
              reasons: ['photo-changed'],
              notSureAt: null,
            });
          } else if (reasons.length === 0) {
            marked.push(memberId);
          } else if (reasons[0] === 'already-checked') {
            alreadyChecked.push(memberId);
          } else {
            dropped.push({ memberId, reasons, notSureAt: person.notSureAt });
          }
        }
        if (dropped.length > 0) {
          return { kind: 'dropped-off', people: dropped };
        }
        if (marked.length === 0) {
          return { kind: 'nothing-new', alreadyChecked };
        }
        await withinLimit();
        const batch = await client.query<{ id: number }>(
          `INSERT INTO photo_check_batches (saved_by_discord, saved_by_meetup, saved_at, people)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [leaderDiscordId, leader, now, marked.length],
        );
        const batchId = batch.rows[0].id;
        await withinLimit();
        // No ON CONFLICT: with the locks held nobody else can have added
        // one, and if somebody did, the whole save must fail.
        await client.query(
          `INSERT INTO member_photo_checks
             (meetup_member_id, checked_at, source, checked_by, batch_id)
           SELECT unnest($1::text[]), $2, 'backfill', $3, $4`,
          [marked, now, leader, batchId],
        );
        await withinLimit();
        await this.log(client, {
          batchId,
          memberIds: marked,
          change: 'marked',
          byDiscord: leaderDiscordId,
          byMeetup: leader,
          at: now,
        });
        await withinLimit();
        await client.query(
          `DELETE FROM photo_check_left_out
            WHERE leader_discord = $1 AND member_id = ANY($2::text[])`,
          [leaderDiscordId, memberIds],
        );
        const leftOut = [...new Set(input.leftOut)].filter(
          (id) => CHECKIN_ID.test(id) && !memberIds.includes(id),
        );
        await withinLimit();
        await this.leaveOut(client, leaderDiscordId, leftOut, now);
        return { kind: 'saved', batchId, marked, alreadyChecked };
      },
    );
  }

  /**
   * Takes back a whole save: everyone in it who is still marked by it. That
   * says nothing about any one of them, so they start ticked again.
   */
  async undoSave(input: {
    batchId: number;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome> {
    return this.undo({ ...input, memberId: null });
  }

  /**
   * Takes back one person of a save and leaves the others. The next time
   * they start unticked for the leader who did.
   */
  async undoPerson(input: {
    batchId: number;
    memberId: string;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome> {
    return this.undo(input);
  }

  /**
   * Removes this save's rows and nobody else's. When a host matched the
   * person at the door while the save's row was there, check-in recorded no
   * check of its own (it keeps the first one), so the row becomes the check
   * of the first host whose match still stands: they did compare the photo.
   * Someone a host was not sure about since has no row of the save left
   * (check-in removed it), so there is nothing to undo or give back.
   */
  private async undo(input: {
    batchId: number;
    memberId: string | null;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome> {
    const { batchId, memberId, leaderDiscordId, now } = input;
    if (
      !isBatchId(batchId) ||
      !DISCORD_ID.test(leaderDiscordId) ||
      (memberId !== null && !CHECKIN_ID.test(memberId))
    ) {
      throw new RangeError('not a photo check undo');
    }
    return this.transaction(
      'photo check undo transaction',
      async (client): Promise<UndoOutcome> => {
        const withinLimit = await lockOutOthers(client, this.limits);
        await withinLimit();
        const batch = await client.query<{ undone: boolean }>(
          `SELECT undone_at IS NOT NULL AS undone FROM photo_check_batches b
            WHERE id = $1
              AND ($2::text IS NULL OR EXISTS (
                    SELECT 1 FROM photo_check_log l
                     WHERE l.batch_id = b.id AND l.member_id = $2))`,
          [batchId, memberId],
        );
        if (batch.rows.length === 0) {
          return { kind: 'not-found' };
        }
        if (batch.rows[0].undone) {
          return { kind: 'already-undone' };
        }
        await withinLimit();
        const leader = await leaderMeetupId(client, leaderDiscordId);
        await withinLimit();
        const kept = await client.query<{ member_id: string }>(
          `UPDATE member_photo_checks c
              SET source = 'host', checked_at = h.marked_at,
                  checked_by = h.marked_by, event_id = h.event_id, batch_id = NULL
             FROM (SELECT DISTINCT ON (member_id)
                          member_id, event_id, marked_by,
                          ${hostSaidAtSql('m')} AS marked_at
                     FROM event_checkin_marks m WHERE answer = 'matched'
                    ORDER BY member_id, 4, event_id) h
            WHERE h.member_id = c.meetup_member_id
              AND c.source = 'backfill' AND c.batch_id = $1
              AND ($2::text IS NULL OR c.meetup_member_id = $2)
           RETURNING c.meetup_member_id AS member_id`,
          [batchId, memberId],
        );
        await withinLimit();
        const removed = await client.query<{ member_id: string }>(
          `DELETE FROM member_photo_checks
            WHERE source = 'backfill' AND batch_id = $1
              AND ($2::text IS NULL OR meetup_member_id = $2)
           RETURNING meetup_member_id AS member_id`,
          [batchId, memberId],
        );
        const ids = (rows: { member_id: string }[]) =>
          rows.map((row) => row.member_id).sort();
        const outcome = {
          kind: 'undone' as const,
          removed: ids(removed.rows),
          keptAsHostCheck: ids(kept.rows),
        };
        const changed = [...outcome.removed, ...outcome.keptAsHostCheck];
        if (memberId !== null && changed.length === 0) {
          return { kind: 'already-undone' };
        }
        await withinLimit();
        await this.log(client, {
          batchId,
          memberIds: changed,
          change: 'undone',
          byDiscord: leaderDiscordId,
          byMeetup: leader,
          at: now,
        });
        await withinLimit();
        if (memberId !== null) {
          await this.leaveOut(client, leaderDiscordId, outcome.removed, now);
        } else {
          await client.query(
            `UPDATE photo_check_batches
                SET undone_at = $2, undone_by_discord = $3, undone_by_meetup = $4
              WHERE id = $1`,
            [batchId, now, leaderDiscordId, leader],
          );
        }
        return outcome;
      },
    );
  }

  private async log(
    client: pg.PoolClient,
    entry: {
      batchId: number;
      memberIds: readonly string[];
      change: 'marked' | 'undone';
      byDiscord: string;
      byMeetup: string | null;
      at: Date;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO photo_check_log (batch_id, member_id, change, by_discord, by_meetup, at)
       SELECT $1, member_id, $3, $4, $5, $6
         FROM unnest($2::text[]) WITH ORDINALITY AS m (member_id, n) ORDER BY n`,
      [
        entry.batchId,
        [...entry.memberIds],
        entry.change,
        entry.byDiscord,
        entry.byMeetup,
        entry.at,
      ],
    );
  }
}
