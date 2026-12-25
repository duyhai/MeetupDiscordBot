import pg from 'pg';

import {
  CHECKIN_ANSWERS,
  CHECKIN_ID,
  CheckinAnswer,
  CheckinEventState,
  CheckinMark,
  CheckinNoteClaim,
  CheckinNoteKind,
  CheckinNoteRecord,
  NOTE_KINDS,
  NOTE_ADDITIONS_MAX,
  NOT_ON_LIST_NOTES_MAX,
} from '../checkin/types.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

const MEETUP_ID = CHECKIN_ID;
const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
// An event id has one spelling too: digits, no leading zero.
const EVENT_ID = CHECKIN_ID;
const EVENT_ID_SQL = MEETUP_ID_SQL;
const sqlList = (values: readonly string[]) =>
  values.map((v) => `'${v}'`).join(', ');

/**
 * Advisory lock class for one event's check-in writes (the second key is a
 * hash of the event, or of the event and member). Its own class, so it never
 * waits on the dashboard schema lock or a member lock.
 */
const CHECKIN_LOCK_CLASS = 52081;

/**
 * What changes a table that is there already, each behind a catalog read:
 * ALTER TABLE and CREATE INDEX take a lock even when there is nothing to do,
 * and hold up everyone who is marking.
 */
const unless = (found: string, change: string) => `DO $do$
BEGIN
  IF NOT EXISTS (${found}) THEN
    ${change};
  END IF;
END
$do$;`;
const addColumnSql = (table: string, column: string, type: string) =>
  unless(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = '${table}' AND column_name = '${column}'`,
    `ALTER TABLE ${table} ADD COLUMN ${column} ${type}`,
  );
const addIndexSql = (name: string, index: string) =>
  unless(
    `SELECT 1 WHERE to_regclass(quote_ident(current_schema()) || '.${name}') IS NOT NULL`,
    `CREATE ${index}`,
  );
/**
 * Re-makes a check that does not name every one of `values` yet. The CASE
 * keeps the server from reading a check of the same name in another schema:
 * it picks the order of conditions itself, and that read fails when the
 * other table is being dropped.
 */
const renewCheckSql = (
  table: string,
  name: string,
  values: readonly string[],
  check: string,
) =>
  unless(
    `SELECT 1 FROM pg_constraint
      WHERE conname = '${name}'
        AND conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
        AND CASE WHEN conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
          THEN pg_get_constraintdef(oid) LIKE ALL (ARRAY[${values.map((v) => `'%''${v}''%'`).join(', ')}])
          ELSE false END`,
    `ALTER TABLE ${table}
      DROP CONSTRAINT IF EXISTS ${name},
      ADD CONSTRAINT ${name} CHECK (${check})`,
  );

/** The notes about someone who is not on the list: they name nobody. */
const NAMELESS_KINDS = ['not-on-list', 'not-on-list-add'] as const;
const NAMELESS_CHECK = `(kind IN (${sqlList(NAMELESS_KINDS)})) = (member_id IS NULL)`;
const NOTES_ONCE_INDEX = `UNIQUE INDEX event_checkin_notes_once
  ON event_checkin_notes (event_id, kind, member_id) WHERE member_id IS NOT NULL`;

/**
 * Idempotent; runs under the dashboard schema lock. The staff no-show
 * numbers read the marks in one way only, src/lib/noShows/facts.ts, and only
 * while the switch `no-shows-both-sources` is on. Nothing here refers to
 * leadership's records about a member (tst/lib/checkin/isolation.test.ts).
 *
 * - member_photo_checks: who has been checked against their Meetup photo.
 *   `source` 'backfill' and `batch_id`: marked by leadership from their list
 *   of people they know, until a host is not sure about them.
 * - event_checkin_marks: the current answer for one person at one event.
 * - event_checkin_log: every change to a mark, and every answer given
 *   again (old and new the same), append-only. `refused`: a mark that was
 *   turned away; old and new are what stood.
 *   `automatic` on either: nobody pressed anything, a host was counted as
 *   here when they opened check-in. `client` and `client_seq` say which
 *   sign-in (a marker that names nobody) sent a change and in what order.
 * - event_checkin_doubts: which host was not sure about whose photo, and
 *   when. Kept apart from the marks, because the doubt outlives them: a
 *   later "here" or "no-show" does not answer it, and a "not sure" that was
 *   refused as a mark is still one. Whoever reads it counts a "not-sure" in
 *   the marks too, which an earlier version stored without a line here.
 * - event_checkin_state: whether the host pressed Finish.
 * - event_checkin_notes: which quiet notes were sent, so one is not sent
 *   twice. It never holds the host's words. Its two checks are re-made when
 *   they lack a note kind, so a table made before one was added accepts it.
 *
 * Tables that are up to date are only read (addColumnSql and the two after it).
 */
export const CHECKIN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS member_photo_checks (
  meetup_member_id TEXT PRIMARY KEY CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  checked_at       TIMESTAMPTZ NOT NULL,
  source           TEXT NOT NULL CHECK (source IN ('host', 'backfill', 'leadership')),
  checked_by       TEXT NOT NULL CHECK (checked_by ~ ${MEETUP_ID_SQL}),
  event_id         TEXT CHECK (event_id ~ ${EVENT_ID_SQL}),
  batch_id         INTEGER
);
CREATE TABLE IF NOT EXISTS event_checkin_marks (
  event_id   TEXT NOT NULL CHECK (event_id ~ ${EVENT_ID_SQL}),
  member_id  TEXT NOT NULL CHECK (member_id ~ ${MEETUP_ID_SQL}),
  answer     TEXT NOT NULL CHECK (answer IN (${sqlList(CHECKIN_ANSWERS)})),
  marked_by  TEXT NOT NULL CHECK (marked_by ~ ${MEETUP_ID_SQL}),
  marked_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, member_id)
);
${addColumnSql('event_checkin_marks', 'automatic', 'BOOLEAN NOT NULL DEFAULT false')}
CREATE TABLE IF NOT EXISTS event_checkin_log (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL,
  member_id  TEXT NOT NULL,
  old_answer TEXT,
  new_answer TEXT,
  actor      TEXT NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
${addColumnSql('event_checkin_log', 'automatic', 'BOOLEAN NOT NULL DEFAULT false')}
${addColumnSql('event_checkin_log', 'client', 'TEXT')}
${addColumnSql('event_checkin_log', 'client_seq', 'BIGINT')}
${addColumnSql('event_checkin_log', 'refused', 'BOOLEAN NOT NULL DEFAULT false')}
${addIndexSql('event_checkin_log_event', 'INDEX event_checkin_log_event ON event_checkin_log (event_id, id)')}
CREATE TABLE IF NOT EXISTS event_checkin_doubts (
  event_id   TEXT NOT NULL CHECK (event_id ~ ${EVENT_ID_SQL}),
  member_id  TEXT NOT NULL CHECK (member_id ~ ${MEETUP_ID_SQL}),
  host_id    TEXT NOT NULL CHECK (host_id ~ ${MEETUP_ID_SQL}),
  doubted_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, member_id, host_id)
);
CREATE TABLE IF NOT EXISTS event_checkin_state (
  event_id    TEXT PRIMARY KEY CHECK (event_id ~ ${EVENT_ID_SQL}),
  finished_at TIMESTAMPTZ,
  finished_by TEXT,
  CHECK ((finished_at IS NULL) = (finished_by IS NULL))
);
CREATE TABLE IF NOT EXISTS event_checkin_notes (
  id        BIGSERIAL PRIMARY KEY,
  event_id  TEXT NOT NULL CHECK (event_id ~ ${EVENT_ID_SQL}),
  kind      TEXT NOT NULL CHECK (kind IN (${sqlList(NOTE_KINDS)})),
  member_id TEXT CHECK (member_id ~ ${MEETUP_ID_SQL}),
  sent_by   TEXT NOT NULL CHECK (sent_by ~ ${MEETUP_ID_SQL}),
  sent_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (${NAMELESS_CHECK})
);
${renewCheckSql('event_checkin_notes', 'event_checkin_notes_kind_check', NOTE_KINDS, `kind IN (${sqlList(NOTE_KINDS)})`)}
${renewCheckSql('event_checkin_notes', 'event_checkin_notes_check', NAMELESS_KINDS, NAMELESS_CHECK)}
${addIndexSql('event_checkin_notes_once', NOTES_ONCE_INDEX)}
${addIndexSql('event_checkin_notes_event', 'INDEX event_checkin_notes_event ON event_checkin_notes (event_id, id)')}
`;

/** CHECKIN_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureCheckinSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'check-in schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(CHECKIN_SCHEMA_SQL);
    },
    options,
  );
}

interface MarkRow {
  event_id: string;
  member_id: string;
  answer: CheckinAnswer;
  marked_by: string;
  marked_at: Date;
  automatic: boolean;
}

const MARK_COLUMNS =
  'event_id, member_id, answer, marked_by, marked_at, automatic';

const toMark = (row: MarkRow): CheckinMark => ({
  eventId: row.event_id,
  memberId: row.member_id,
  answer: row.answer,
  markedBy: row.marked_by,
  markedAt: row.marked_at,
  ...(row.automatic ? { automatic: true as const } : {}),
});

export interface CheckinLogEntry {
  memberId: string;
  oldAnswer: CheckinAnswer | null;
  newAnswer: CheckinAnswer | null;
  actor: string;
  /** Counted as here when they opened check-in; absent when a person marked. */
  automatic?: true;
  /** Turned away: too old, or its page showed another answer. */
  refused?: true;
}

/** A mark was to be taken away at an event whose check-in is finished. */
export class CheckinFinishedError extends Error {
  constructor() {
    super('check-in is finished');
    this.name = 'CheckinFinishedError';
  }
}

/**
 * A mark that waited (on a phone with no signal) arrived after the same
 * person's row was changed again: the newer change stands.
 */
export class CheckinStaleError extends Error {
  constructor() {
    super('a newer mark is stored');
    this.name = 'CheckinStaleError';
  }
}

/**
 * A mark was sent from a page that showed another answer than the one
 * stored: it would replace an answer the host has not seen. `standing` is
 * the mark that stands.
 */
export class CheckinUnseenError extends Error {
  constructor(readonly standing: CheckinMark | null) {
    super('another answer is stored than the page showed');
    this.name = 'CheckinUnseenError';
  }
}

/** What a mark came to: the one that stands, or why it was refused. */
type MarkOutcome = CheckinMark | CheckinStaleError | CheckinUnseenError | null;

/**
 * When a host gave the answer of the mark `m`. A decision about a no-show
 * that is taken back puts the answer back with the time of that change, but
 * nobody looked at the photo then. Only `matched` and `not-sure` need it.
 */
export const hostSaidAtSql = (m: string) => `COALESCE((
  SELECT l.at FROM event_checkin_log l
   WHERE l.event_id = ${m}.event_id AND l.member_id = ${m}.member_id
     AND l.new_answer = ${m}.answer
     AND l.old_answer IS DISTINCT FROM l.new_answer
     AND l.actor NOT LIKE 'leadership:%'
   ORDER BY l.id DESC LIMIT 1), ${m}.marked_at)`;

/** Before a "not sure" is replaced: its host's doubt is kept, as old as it is. */
async function keepStandingDoubt(
  client: pg.PoolClient,
  eventId: string,
  memberId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO event_checkin_doubts (event_id, member_id, host_id, doubted_at)
     SELECT event_id, member_id, marked_by, ${hostSaidAtSql('m')}
       FROM event_checkin_marks m
      WHERE event_id = $1 AND member_id = $2 AND answer = 'not-sure'
     ON CONFLICT (event_id, member_id, host_id) DO UPDATE
       SET doubted_at = GREATEST(event_checkin_doubts.doubted_at, EXCLUDED.doubted_at)`,
    [eventId, memberId],
  );
}

/** A host's doubt about a photo: kept until a later match. */
async function keepDoubt(
  client: pg.PoolClient,
  doubt: { eventId: string; memberId: string; host: string; at: Date },
): Promise<void> {
  await client.query(
    `INSERT INTO event_checkin_doubts (event_id, member_id, host_id, doubted_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id, member_id, host_id) DO UPDATE
       SET doubted_at = GREATEST(event_checkin_doubts.doubted_at, EXCLUDED.doubted_at)`,
    [doubt.eventId, doubt.memberId, doubt.host, doubt.at],
  );
}

/**
 * A host was not sure. It overrules leadership's list ('backfill'), so the
 * next host is asked again, and keeps the person off that list. The lock
 * waits for a save under way, which holds this table, so its row is seen
 * here, and the next save sees the doubt.
 */
async function takeDoubt(
  client: pg.PoolClient,
  doubt: { eventId: string; memberId: string; host: string; at: Date },
): Promise<void> {
  await client.query('LOCK TABLE event_checkin_marks IN ROW EXCLUSIVE MODE');
  await client.query(
    `DELETE FROM member_photo_checks
      WHERE meetup_member_id = $1 AND source = 'backfill'`,
    [doubt.memberId],
  );
  await keepDoubt(client, doubt);
}

/** One writer per event and member at a time, until the transaction ends. */
export async function lockCheckinMark(
  client: pg.PoolClient,
  eventId: string,
  memberId: string,
): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
    CHECKIN_LOCK_CLASS,
    `${eventId}:${memberId}`,
  ]);
}

/**
 * The photo check that belongs to a mark: `matched` records one, and any
 * change away from it removes the one this event made (see `mark`).
 * `mark.at`: when the photo was checked.
 */
async function followPhotoCheck(
  client: pg.PoolClient,
  mark: {
    eventId: string;
    memberId: string;
    markedBy: string;
    at: Date | string;
  },
  old: CheckinAnswer | null,
  answer: CheckinAnswer | null,
): Promise<void> {
  if (answer === 'matched') {
    await client.query(
      `INSERT INTO member_photo_checks (meetup_member_id, checked_at, source, checked_by, event_id)
       VALUES ($1, $2, 'host', $3, $4)
       ON CONFLICT (meetup_member_id) DO NOTHING`,
      [mark.memberId, mark.at, mark.markedBy, mark.eventId],
    );
  } else if (old === 'matched') {
    await client.query(
      `DELETE FROM member_photo_checks
        WHERE meetup_member_id = $1 AND source = 'host' AND event_id = $2`,
      [mark.memberId, mark.eventId],
    );
  }
}

/**
 * Leadership corrects a mark that is there, in the caller's transaction and
 * under lockCheckinMark. The log keeps who (`leadership:` and their Discord
 * id), when, and both answers; `marked_by` stays the host who made the mark.
 * It is a change like any other: a page or a phone that still has the old
 * answer cannot put it back unseen (`mark`).
 *
 * It says nothing about a photo. A host's doubt stays when their "not sure"
 * is changed, and what comes back is as old as when the host said it: a
 * match brings its photo check back only if no host was not sure since.
 */
export async function correctCheckinMark(
  client: pg.PoolClient,
  change: {
    eventId: string;
    memberId: string;
    from: CheckinAnswer;
    to: CheckinAnswer;
    by: string;
    /** As the database wrote it, to the microsecond. */
    at: string;
  },
): Promise<void> {
  const { eventId, memberId, from, to, by, at } = change;
  if (from === 'not-sure') {
    await keepStandingDoubt(client, eventId, memberId);
  }
  const { rows } = await client.query<{ marked_by: string }>(
    `UPDATE event_checkin_marks
        SET answer = $3, marked_at = $4, automatic = false
      WHERE event_id = $1 AND member_id = $2
      RETURNING marked_by`,
    [eventId, memberId, to, at],
  );
  await client.query(
    `INSERT INTO event_checkin_log
       (event_id, member_id, old_answer, new_answer, actor, at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [eventId, memberId, from, to, `leadership:${by}`, at],
  );
  let checkedAt = at;
  if (to === 'matched') {
    const said = await client.query<{ at: string; doubted: boolean }>(
      `SELECT at::text AS at,
              EXISTS (SELECT 1 FROM event_checkin_doubts d
                       WHERE d.member_id = $2 AND d.doubted_at >= said.at)
              OR EXISTS (SELECT 1 FROM event_checkin_marks n
                          WHERE n.member_id = $2 AND n.answer = 'not-sure'
                            AND ${hostSaidAtSql('n')} >= said.at) AS doubted
         FROM (SELECT ${hostSaidAtSql('m')} AS at FROM event_checkin_marks m
                WHERE event_id = $1 AND member_id = $2) said`,
      [eventId, memberId],
    );
    if (said.rows[0].doubted) {
      return;
    }
    checkedAt = said.rows[0].at;
  }
  await followPhotoCheck(
    client,
    { eventId, memberId, markedBy: rows[0].marked_by, at: checkedAt },
    from,
    to,
  );
}

/** What hosts marked at their events, and who has been photo-checked. */
export class PostgresCheckinRepository {
  private static singleton: Promise<PostgresCheckinRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  /** The tables are made on the first call, never at boot. */
  static instance(): Promise<PostgresCheckinRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureCheckinSchema(pool);
        return new PostgresCheckinRepository(pool);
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

  /** Which of these members have been checked against their photo. */
  async photoChecked(memberIds: readonly string[]): Promise<Set<string>> {
    if (memberIds.length === 0) {
      return new Set();
    }
    const { rows } = await this.pool.query<{ meetup_member_id: string }>(
      `SELECT meetup_member_id FROM member_photo_checks
        WHERE meetup_member_id = ANY($1::text[])`,
      [[...memberIds]],
    );
    return new Set(rows.map((row) => row.meetup_member_id));
  }

  async marksOf(eventId: string): Promise<CheckinMark[]> {
    const { rows } = await this.pool.query<MarkRow>(
      `SELECT ${MARK_COLUMNS}
         FROM event_checkin_marks WHERE event_id = $1 ORDER BY member_id`,
      [eventId],
    );
    return rows.map(toMark);
  }

  async stateOf(eventId: string): Promise<CheckinEventState> {
    const { rows } = await this.pool.query<{
      finished_at: Date | null;
      finished_by: string | null;
    }>(
      'SELECT finished_at, finished_by FROM event_checkin_state WHERE event_id = $1',
      [eventId],
    );
    return {
      eventId,
      finishedAt: rows[0]?.finished_at ?? null,
      finishedBy: rows[0]?.finished_by ?? null,
    };
  }

  /**
   * Sets one person's answer, or takes it away (`answer: null`). One
   * transaction, one writer per event and member at a time: the later write
   * wins and the log keeps both, each with the answer it replaced.
   *
   * Two things are decided here, inside the transaction, because the
   * page's own check can be out of date by the time the write runs:
   * - a mark is never taken away once the event's check-in is finished
   *   (CheckinFinishedError). Finish holds the event's lock on its own and
   *   every mark shares it, so the two cannot pass each other;
   * - a `queued` mark, made at `at` and sent later, is refused when this
   *   row was changed after `at` (CheckinStaleError): the log's newest
   *   entry for the person is newer, whether it set, changed or removed
   *   the mark. An automatic entry is not somebody's answer, so it never
   *   turns one away.
   *
   * The answer that is stored already is taken and leaves the mark as it
   * is, however long it waited; only an automatic mark becomes the one who
   * gave it. It is still that host's latest answer, from the moment it was
   * made: it is logged, a mark made before it does not replace it, and the
   * same sign-in can correct it without having seen the list again. A mark
   * refused as too old or unseen is logged as refused: nobody's answer, and
   * another copy of it stays refused.
   *
   * Times are only as good as the network, so marks `sent` by one sign-in
   * are ordered by its own numbers instead. One that arrives after a later
   * one of its own, or a second time because its answer was lost, changes
   * nothing and is no error; one that is its newest is never refused
   * because of an earlier one of its own. Gives back the mark that stands.
   *
   * `seen` is the answer the page was showing (null: not marked). When the
   * stored one differs, the mark is refused (CheckinUnseenError), however
   * the page came to be old. Two differences do not count: this sign-in gave
   * the stored answer too, or nobody did (an automatic mark).
   *
   * A `not-sure` counts even when it is refused as a mark, or changes
   * nothing: leadership's mark of the person goes and the doubt is kept
   * (event_checkin_doubts). Only taking the mark away again ends it, and
   * only for the host who does so.
   *
   * `late`: leadership corrects a mark nobody else can any more
   * (src/lib/checkin/late.ts). There must be a mark to correct, and it can
   * be taken away after Finish: that is only asked for someone who has left
   * the list, whom Finish does not count. It is about who came, not about a
   * photo: every doubt stays, also the corrector's own from the door. A
   * match that is changed is taken back with its photo check, so an earlier
   * doubt counts again.
   *
   * Only `matched` records a photo check (source `host`, this event). Any
   * change away from `matched` removes that record again, but only the one
   * this event made: leadership's (`backfill`) or an earlier event's stays.
   */
  async mark(input: {
    eventId: string;
    memberId: string;
    answer: CheckinAnswer | null;
    markedBy: string;
    at?: Date;
    /** Made at `at` and sent later: refused when the row changed since. */
    queued?: boolean;
    /** Which sign-in sent it, and its place among that sign-in's marks. */
    sent?: { client: string; seq: number };
    /** The answer the page was showing; absent when it did not say. */
    seen?: CheckinAnswer | null;
    /** Leadership corrects a mark that is there. */
    late?: true;
  }): Promise<CheckinMark | null> {
    const { eventId, memberId, answer, markedBy, sent } = input;
    if (
      !EVENT_ID.test(eventId) ||
      !MEETUP_ID.test(memberId) ||
      !MEETUP_ID.test(markedBy) ||
      (answer !== null && !CHECKIN_ANSWERS.includes(answer))
    ) {
      throw new RangeError('not a check-in mark');
    }
    const at = input.at ?? new Date();
    // A refusal is given back, not thrown, so that its number is kept.
    const done = await inDashboardTransaction(
      this.pool,
      'check-in mark transaction',
      async (client): Promise<MarkOutcome> => {
        await lockCheckinMark(client, eventId, memberId);
        await client.query(
          'SELECT pg_advisory_xact_lock_shared($1, hashtext($2))',
          [CHECKIN_LOCK_CLASS, `finish:${eventId}`],
        );
        const current = await client.query<MarkRow>(
          `SELECT ${MARK_COLUMNS} FROM event_checkin_marks
            WHERE event_id = $1 AND member_id = $2`,
          [eventId, memberId],
        );
        const standing =
          current.rows.length > 0 ? toMark(current.rows[0]) : null;
        const old = standing?.answer ?? null;
        /** Called before every return once a "not sure" is known to count. */
        const hostIsNotSure = async (): Promise<void> => {
          if (answer === 'not-sure') {
            await takeDoubt(client, { eventId, memberId, host: markedBy, at });
          }
        };
        /** The log's line for this mark; `to` is what stands after it. */
        const log = (to: CheckinAnswer | null, refused = false) =>
          client.query(
            `INSERT INTO event_checkin_log
               (event_id, member_id, old_answer, new_answer, actor, at, client, client_seq, refused)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              eventId,
              memberId,
              old,
              to,
              markedBy,
              at,
              sent?.client ?? null,
              sent?.seq ?? null,
              refused,
            ],
          );
        /** Leaves everything as it is, and keeps the number. */
        const refuse = async <T>(why: T): Promise<T> => {
          if (sent) {
            await log(old, true);
          }
          return why;
        };
        if (sent) {
          const later = await client.query<{ refused: boolean }>(
            `SELECT client_seq = $4 AND refused AS refused
               FROM event_checkin_log
              WHERE event_id = $1 AND member_id = $2
                AND client = $3 AND client_seq >= $4
              ORDER BY client_seq DESC LIMIT 1`,
            [eventId, memberId, sent.client, sent.seq],
          );
          if (later.rows.length > 0) {
            if (old !== null && old !== 'matched') {
              // Not taken back or settled since: "here" does not answer it.
              await hostIsNotSure();
            }
            return later.rows[0].refused && old !== answer
              ? new CheckinUnseenError(standing)
              : standing;
          }
        }
        if (old === answer && standing?.automatic !== true) {
          await hostIsNotSure();
          if (sent || answer !== null) {
            await log(answer);
          }
          return standing;
        }
        if (input.late && old === null) {
          return refuse(new CheckinUnseenError(null));
        }
        if (answer === null && !input.late) {
          const state = await client.query(
            `SELECT 1 FROM event_checkin_state
              WHERE event_id = $1 AND finished_at IS NOT NULL`,
            [eventId],
          );
          if ((state.rowCount ?? 0) > 0) {
            throw new CheckinFinishedError();
          }
        }
        if (input.queued === true) {
          const newer = await client.query(
            `SELECT 1 FROM event_checkin_log
              WHERE event_id = $1 AND member_id = $2 AND at > $3
                AND NOT automatic AND NOT refused
                AND ($4::text IS NULL OR client IS DISTINCT FROM $4)
              LIMIT 1`,
            [eventId, memberId, at, sent?.client ?? null],
          );
          if ((newer.rowCount ?? 0) > 0) {
            await hostIsNotSure();
            return refuse(new CheckinStaleError());
          }
        }
        if (
          input.seen !== undefined &&
          old !== input.seen &&
          standing?.automatic !== true
        ) {
          const own = await client.query<{ own: boolean }>(
            // Made the last change, or gave the same answer since.
            `SELECT EXISTS (
               SELECT 1 FROM event_checkin_log
                WHERE event_id = $1 AND member_id = $2
                  AND client = $3 AND NOT refused
                  AND id >= (SELECT max(id) FROM event_checkin_log
                              WHERE event_id = $1 AND member_id = $2
                                AND old_answer IS DISTINCT FROM new_answer)
             ) AS own`,
            [eventId, memberId, sent?.client ?? null],
          );
          if (own.rows[0]?.own !== true) {
            await hostIsNotSure();
            return refuse(new CheckinUnseenError(standing));
          }
        }
        // The mark goes, the doubt stays, unless its own host takes it back.
        if (old === 'not-sure') {
          await keepStandingDoubt(client, eventId, memberId);
        }
        let made: CheckinMark | null = null;
        if (answer === null) {
          await client.query(
            'DELETE FROM event_checkin_marks WHERE event_id = $1 AND member_id = $2',
            [eventId, memberId],
          );
        } else {
          const { rows } = await client.query<MarkRow>(
            `INSERT INTO event_checkin_marks (event_id, member_id, answer, marked_by, marked_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (event_id, member_id) DO UPDATE
               SET answer = EXCLUDED.answer, marked_by = EXCLUDED.marked_by,
                   marked_at = EXCLUDED.marked_at, automatic = false
             RETURNING ${MARK_COLUMNS}`,
            [eventId, memberId, answer, markedBy, at],
          );
          made = toMark(rows[0]);
        }
        await log(answer);
        await followPhotoCheck(
          client,
          { eventId, memberId, markedBy, at },
          old,
          answer,
        );
        if (old === 'not-sure' && answer === null && !input.late) {
          await client.query(
            `DELETE FROM event_checkin_doubts
              WHERE event_id = $1 AND member_id = $2 AND host_id = $3`,
            [eventId, memberId, markedBy],
          );
        }
        await hostIsNotSure();
        return made;
      },
    );
    if (done instanceof Error) {
      throw done;
    }
    return done;
  }

  /**
   * A "not sure" that cannot be stored as a mark, because nobody can tell
   * when it was made: the doubt counts all the same.
   */
  async doubt(input: {
    eventId: string;
    memberId: string;
    host: string;
    at: Date;
  }): Promise<void> {
    if (
      !EVENT_ID.test(input.eventId) ||
      !MEETUP_ID.test(input.memberId) ||
      !MEETUP_ID.test(input.host)
    ) {
      throw new RangeError('not a check-in doubt');
    }
    await inDashboardTransaction(
      this.pool,
      'check-in doubt transaction',
      (client) => takeDoubt(client, input),
    );
  }

  /**
   * Counts a host as here because they opened check-in, and logs it as
   * automatic. Only when their row has no mark and never had one (a mark
   * someone took away stays away) and check-in is not finished; it takes
   * the same locks as a mark, so two tabs write it once and a co-host's
   * answer is never replaced. Gives back the mark that stands, if any.
   */
  async countHereOnOpening(input: {
    eventId: string;
    memberId: string;
    at: Date;
  }): Promise<CheckinMark | null> {
    const { eventId, memberId, at } = input;
    if (!EVENT_ID.test(eventId) || !MEETUP_ID.test(memberId)) {
      throw new RangeError('not a check-in mark');
    }
    return inDashboardTransaction(
      this.pool,
      'check-in opening transaction',
      async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          CHECKIN_LOCK_CLASS,
          `${eventId}:${memberId}`,
        ]);
        await client.query(
          'SELECT pg_advisory_xact_lock_shared($1, hashtext($2))',
          [CHECKIN_LOCK_CLASS, `finish:${eventId}`],
        );
        const made = await client.query<MarkRow>(
          `INSERT INTO event_checkin_marks
             (event_id, member_id, answer, marked_by, marked_at, automatic)
           SELECT $1, $2, 'here', $2, $3, true
            WHERE NOT EXISTS (SELECT 1 FROM event_checkin_log
                               WHERE event_id = $1 AND member_id = $2)
              AND NOT EXISTS (SELECT 1 FROM event_checkin_state
                               WHERE event_id = $1 AND finished_at IS NOT NULL)
           ON CONFLICT (event_id, member_id) DO NOTHING
           RETURNING ${MARK_COLUMNS}`,
          [eventId, memberId, at],
        );
        if (made.rows.length > 0) {
          await client.query(
            `INSERT INTO event_checkin_log
               (event_id, member_id, old_answer, new_answer, actor, at, automatic)
             VALUES ($1, $2, NULL, 'here', $2, $3, true)`,
            [eventId, memberId, at],
          );
          return toMark(made.rows[0]);
        }
        const standing = await client.query<MarkRow>(
          `SELECT ${MARK_COLUMNS} FROM event_checkin_marks
            WHERE event_id = $1 AND member_id = $2`,
          [eventId, memberId],
        );
        return standing.rows.length > 0 ? toMark(standing.rows[0]) : null;
      },
    );
  }

  /** Every line of this event's log, oldest first. */
  async logOf(eventId: string): Promise<CheckinLogEntry[]> {
    const { rows } = await this.pool.query<{
      member_id: string;
      old_answer: CheckinAnswer | null;
      new_answer: CheckinAnswer | null;
      actor: string;
      automatic: boolean;
      refused: boolean;
    }>(
      `SELECT member_id, old_answer, new_answer, actor, automatic, refused
         FROM event_checkin_log WHERE event_id = $1 ORDER BY id`,
      [eventId],
    );
    return rows.map((row) => ({
      memberId: row.member_id,
      oldAnswer: row.old_answer,
      newAnswer: row.new_answer,
      actor: row.actor,
      ...(row.automatic ? { automatic: true as const } : {}),
      ...(row.refused ? { refused: true as const } : {}),
    }));
  }

  /**
   * Finishes the event's check-in, when every one of `expected` (the people
   * the caller saw as needing a mark) has a mark at this moment: checked
   * here, alone under the event's lock, so an Undo sent at the same time
   * either lands first (and Finish answers false) or is refused. The first
   * Finish is kept; a later one changes nothing and answers true.
   */
  async finish(
    eventId: string,
    by: string,
    at: Date,
    expected: readonly string[],
  ): Promise<boolean> {
    if (
      !EVENT_ID.test(eventId) ||
      !MEETUP_ID.test(by) ||
      expected.some((memberId) => !MEETUP_ID.test(memberId))
    ) {
      throw new RangeError('not a check-in finish');
    }
    const wanted = [...new Set(expected)];
    return inDashboardTransaction(
      this.pool,
      'check-in finish transaction',
      async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          CHECKIN_LOCK_CLASS,
          `finish:${eventId}`,
        ]);
        const marked = await client.query<{ n: string }>(
          `SELECT count(*) AS n FROM event_checkin_marks
            WHERE event_id = $1 AND member_id = ANY($2::text[])`,
          [eventId, wanted],
        );
        if (Number(marked.rows[0]?.n ?? 0) !== wanted.length) {
          return false;
        }
        await client.query(
          `INSERT INTO event_checkin_state (event_id, finished_at, finished_by)
           VALUES ($1, $2, $3)
           ON CONFLICT (event_id) DO UPDATE
             SET finished_at = EXCLUDED.finished_at, finished_by = EXCLUDED.finished_by
             WHERE event_checkin_state.finished_at IS NULL`,
          [eventId, at, by],
        );
        return true;
      },
    );
  }

  /**
   * Whether a quiet note may be sent now, recorded before it is sent: a
   * note about a member once per event and kind (`already` after that), a
   * not-on-the-list note at most NOT_ON_LIST_NOTES_MAX times an event
   * (`limit` after that). Words are added to the note `noteId` only: when
   * that is not the event's newest note, whoever sent a newer one, they are
   * refused (`moved`), as leadership would read them as about that one.
   */
  async claimNote(input: {
    eventId: string;
    kind: CheckinNoteKind;
    memberId: string | null;
    sentBy: string;
    /** For added words: the note they were written for. */
    noteId?: string;
  }): Promise<CheckinNoteClaim> {
    const { eventId, kind, memberId, sentBy } = input;
    if (
      !EVENT_ID.test(eventId) ||
      !MEETUP_ID.test(sentBy) ||
      !NOTE_KINDS.includes(kind) ||
      (kind === 'not-on-list' || kind === 'not-on-list-add') !==
        (memberId === null) ||
      (memberId !== null && !MEETUP_ID.test(memberId))
    ) {
      throw new RangeError('not a check-in note');
    }
    if (memberId !== null) {
      const { rows } = await this.pool.query<{ id: string }>(
        `INSERT INTO event_checkin_notes (event_id, kind, member_id, sent_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id, kind, member_id) WHERE member_id IS NOT NULL DO NOTHING
         RETURNING id::text AS id`,
        [eventId, kind, memberId, sentBy],
      );
      return rows.length > 0
        ? { state: 'claimed', id: rows[0].id }
        : { state: 'already' };
    }
    return inDashboardTransaction(
      this.pool,
      'check-in note transaction',
      async (client): Promise<CheckinNoteClaim> => {
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          CHECKIN_LOCK_CLASS,
          `notes:${eventId}`,
        ]);
        if (kind === 'not-on-list-add') {
          const newest = await client.query<{ id: string | null }>(
            `SELECT max(id)::text AS id FROM event_checkin_notes
              WHERE event_id = $1 AND kind = 'not-on-list'`,
            [eventId],
          );
          const note = newest.rows[0]?.id ?? null;
          if (note === null || note !== input.noteId) {
            return { state: 'moved' };
          }
          const added = await client.query<{ id: string }>(
            `INSERT INTO event_checkin_notes (event_id, kind, sent_by)
             SELECT $1, 'not-on-list-add', $2
              WHERE (SELECT count(*) FROM event_checkin_notes
                      WHERE event_id = $1 AND kind = 'not-on-list-add'
                        AND id > $4::bigint) < $3
             RETURNING id::text AS id`,
            [eventId, sentBy, NOTE_ADDITIONS_MAX, note],
          );
          return added.rows.length > 0
            ? { state: 'claimed', id: added.rows[0].id }
            : { state: 'limit' };
        }
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO event_checkin_notes (event_id, kind, sent_by)
           SELECT $1, 'not-on-list', $2
            WHERE (SELECT count(*) FROM event_checkin_notes
                    WHERE event_id = $1 AND kind = 'not-on-list') < $3
           RETURNING id::text AS id`,
          [eventId, sentBy, NOT_ON_LIST_NOTES_MAX],
        );
        return rows.length > 0
          ? { state: 'claimed', id: rows[0].id }
          : { state: 'limit' };
      },
    );
  }

  /**
   * Gives a claim back, for a note that was claimed and then did not go:
   * the newest one of that kind this person made at this event (about that
   * member, for a note about one). Nobody else's is touched.
   */
  async releaseNote(input: {
    eventId: string;
    kind: CheckinNoteKind;
    memberId: string | null;
    sentBy: string;
  }): Promise<void> {
    const { eventId, kind, memberId, sentBy } = input;
    if (
      !EVENT_ID.test(eventId) ||
      !MEETUP_ID.test(sentBy) ||
      !NOTE_KINDS.includes(kind) ||
      (memberId !== null && !MEETUP_ID.test(memberId))
    ) {
      throw new RangeError('not a check-in note');
    }
    await this.pool.query(
      `DELETE FROM event_checkin_notes
        WHERE id = (SELECT max(id) FROM event_checkin_notes
                     WHERE event_id = $1 AND kind = $2 AND sent_by = $3
                       AND member_id IS NOT DISTINCT FROM $4)`,
      [eventId, kind, sentBy, memberId],
    );
  }

  /** The notes sent for this event, oldest first. */
  async notesOf(eventId: string): Promise<CheckinNoteRecord[]> {
    const { rows } = await this.pool.query<{
      id: string;
      kind: CheckinNoteKind;
      member_id: string | null;
    }>(
      `SELECT id::text AS id, kind, member_id
         FROM event_checkin_notes WHERE event_id = $1 ORDER BY event_checkin_notes.id`,
      [eventId],
    );
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      memberId: row.member_id,
    }));
  }
}
