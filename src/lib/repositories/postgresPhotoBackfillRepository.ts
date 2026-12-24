import pg from 'pg';

import Configuration from '../../configuration.js';
import { CHECKIN_ID } from '../checkin/types.js';
import { pacificToday } from '../helpers/suspensionList.js';
import {
  KNOWN_PEOPLE_RULES,
  KnownPeopleRules,
  LeftOutPerson,
  PersonFacts,
  SaveOutcome,
  UndoOutcome,
  leftOutReasons,
} from '../photoBackfill/types.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureBanSchema } from './postgresBanRepository.js';
import { ensureCheckinSchema } from './postgresCheckinRepository.js';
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
 * count for both. WAITLIST never does.
 *
 * Banned includes another Meetup account listed on an active ban.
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
    FROM came WHERE member_id ~ '${CHECKIN_ID.source}'
   GROUP BY member_id
), asked AS (
  SELECT member_id FROM active WHERE $4::text[] IS NULL AND events >= $3::int
  UNION
  SELECT unnest($4::text[])
), answers AS (
  SELECT member_id,
         max(marked_at) FILTER (WHERE answer = 'not-sure') AS not_sure_at,
         max(marked_at) FILTER (WHERE answer = 'matched') AS matched_at
    FROM event_checkin_marks WHERE answer IN ('not-sure', 'matched')
   GROUP BY member_id
), banned AS (
  SELECT member_id FROM member_bans WHERE lifted_at IS NULL
  UNION
  SELECT i.value FROM member_ban_identities i
    JOIN member_bans b ON b.id = i.ban_id
   WHERE b.lifted_at IS NULL AND i.kind = 'meetup'
)
SELECT p.member_id, m.name,
       COALESCE(a.events, 0) AS events, a.last_event,
       m.meetup_member_id IS NOT NULL AS on_file,
       COALESCE(octet_length(m.photo_thumb) BETWEEN 1 AND ${MAX_THUMB_BYTES}, false) AS has_photo,
       EXISTS (SELECT 1 FROM member_photo_checks c
                WHERE c.meetup_member_id = p.member_id) AS photo_checked,
       EXISTS (SELECT 1 FROM banned b WHERE b.member_id = p.member_id) AS banned,
       EXISTS (SELECT 1 FROM suspension_records s
                WHERE s.member_id = p.member_id AND s.voided_at IS NULL
                  AND (s.suspended_at AT TIME ZONE 'UTC')::date + s.duration_days - 1
                      >= $6::date) AS suspended,
       CASE WHEN w.matched_at > w.not_sure_at THEN NULL
            ELSE w.not_sure_at END AS not_sure_at
  FROM asked p
  LEFT JOIN active a USING (member_id)
  LEFT JOIN answers w USING (member_id)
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
  photo_checked: boolean;
  banned: boolean;
  suspended: boolean;
  not_sure_at: Date | null;
}

const toFacts = (row: FactsRow): PersonFacts => ({
  memberId: row.member_id,
  name: row.name,
  events: row.events,
  lastEvent: row.last_event,
  onFile: row.on_file,
  hasPhoto: row.has_photo,
  photoChecked: row.photo_checked,
  banned: row.banned,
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
  photoChecked: false,
  banned: false,
  suspended: false,
  notSureAt: null,
});

/**
 * One save or undo at a time, and none while a host's mark is half
 * written. A mark holds event_checkin_marks for writing until it commits,
 * so this waits for the ones under way and new ones wait for this: their
 * photo check is then written, or seen, whole. Both locks are taken before
 * any row is touched, so this never waits while holding something a mark
 * needs.
 */
async function lockOutOthers(client: pg.PoolClient): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1, 0)', [
    PHOTO_BACKFILL_LOCK_CLASS,
  ]);
  await client.query('LOCK TABLE event_checkin_marks IN SHARE MODE');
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

/** People marked as photo-checked by the Leadership Team, save by save. */
export class PostgresPhotoBackfillRepository {
  private static singleton:
    Promise<PostgresPhotoBackfillRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    readonly rules: Readonly<KnownPeopleRules> = KNOWN_PEOPLE_RULES,
  ) {}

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
    return this.facts(this.pool, now, null);
  }

  private async facts(
    db: pg.Pool | pg.PoolClient,
    now: Date,
    memberIds: readonly string[] | null,
  ): Promise<PersonFacts[]> {
    const { rows } = await db.query<FactsRow>(FACTS_SQL, [
      now,
      this.rules.activeMonths,
      this.rules.activeMinEvents,
      memberIds,
      Configuration.meetup.groupId,
      pacificToday(now),
    ]);
    return rows.map(toFacts);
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
   */
  async save(input: {
    leaderDiscordId: string;
    memberIds: readonly string[];
    inGroup: ReadonlySet<string>;
    now: Date;
  }): Promise<SaveOutcome> {
    const { leaderDiscordId, inGroup, now } = input;
    const memberIds = [...new Set(input.memberIds)];
    if (!DISCORD_ID.test(leaderDiscordId) || memberIds.length === 0) {
      throw new RangeError('not a photo check save');
    }
    return inDashboardTransaction(
      this.pool,
      'photo check save transaction',
      async (client): Promise<SaveOutcome> => {
        await lockOutOthers(client);
        const leader = await leaderMeetupId(client, leaderDiscordId);
        if (leader === null) {
          return { kind: 'not-linked' };
        }
        const facts = new Map(
          (
            await this.facts(
              client,
              now,
              memberIds.filter((id) => CHECKIN_ID.test(id)),
            )
          ).map((person) => [person.memberId, person]),
        );
        const marked: string[] = [];
        const alreadyChecked: string[] = [];
        const dropped: LeftOutPerson[] = [];
        for (const memberId of memberIds) {
          const person = facts.get(memberId) ?? nobody(memberId);
          const reasons = leftOutReasons(
            person,
            inGroup.has(memberId),
            this.rules,
          );
          if (reasons.length === 0) {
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
        const batch = await client.query<{ id: number }>(
          `INSERT INTO photo_check_batches (saved_by_discord, saved_by_meetup, saved_at, people)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [leaderDiscordId, leader, now, marked.length],
        );
        const batchId = batch.rows[0].id;
        // No ON CONFLICT: with the locks held nobody else can have added
        // one, and if somebody did, the whole save must fail.
        await client.query(
          `INSERT INTO member_photo_checks
             (meetup_member_id, checked_at, source, checked_by, batch_id)
           SELECT unnest($1::text[]), $2, 'backfill', $3, $4`,
          [marked, now, leader, batchId],
        );
        await this.log(client, {
          batchId,
          memberIds: marked,
          change: 'marked',
          byDiscord: leaderDiscordId,
          byMeetup: leader,
          at: now,
        });
        return { kind: 'saved', batchId, marked, alreadyChecked };
      },
    );
  }

  /** Takes back a whole save: everyone in it who is still marked by it. */
  async undoSave(input: {
    batchId: number;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome> {
    return this.undo({ ...input, memberId: null });
  }

  /** Takes back one person of a save and leaves the others. */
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
   * check of its own (it keeps the first one), so the row becomes that
   * host's check, as if the save had never been: the host did compare the
   * photo.
   */
  private async undo(input: {
    batchId: number;
    memberId: string | null;
    leaderDiscordId: string;
    now: Date;
  }): Promise<UndoOutcome> {
    const { batchId, memberId, leaderDiscordId, now } = input;
    if (
      !Number.isInteger(batchId) ||
      batchId < 1 ||
      batchId > MAX_SERIAL ||
      !DISCORD_ID.test(leaderDiscordId) ||
      (memberId !== null && !CHECKIN_ID.test(memberId))
    ) {
      throw new RangeError('not a photo check undo');
    }
    return inDashboardTransaction(
      this.pool,
      'photo check undo transaction',
      async (client): Promise<UndoOutcome> => {
        await lockOutOthers(client);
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
        const leader = await leaderMeetupId(client, leaderDiscordId);
        const kept = await client.query<{ member_id: string }>(
          `UPDATE member_photo_checks c
              SET source = 'host', checked_at = h.marked_at,
                  checked_by = h.marked_by, event_id = h.event_id, batch_id = NULL
             FROM (SELECT DISTINCT ON (member_id)
                          member_id, event_id, marked_by, marked_at
                     FROM event_checkin_marks WHERE answer = 'matched'
                    ORDER BY member_id, marked_at, event_id) h
            WHERE h.member_id = c.meetup_member_id
              AND c.source = 'backfill' AND c.batch_id = $1
              AND ($2::text IS NULL OR c.meetup_member_id = $2)
           RETURNING c.meetup_member_id AS member_id`,
          [batchId, memberId],
        );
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
        await this.log(client, {
          batchId,
          memberIds: changed,
          change: 'undone',
          byDiscord: leaderDiscordId,
          byMeetup: leader,
          at: now,
        });
        if (memberId === null) {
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
