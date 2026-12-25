import pg from 'pg';

import type { AttendanceFact } from '../noShows/attendance.js';
import type { LiveSide } from '../noShows/marks.js';
import { isReason } from '../noShows/reason.js';
import {
  ForgivenessRole,
  MeetupSaid,
  NoShowDecision,
  NoShowForgiveness,
  SiteAnswer,
  SiteSays,
  canBeDecided,
  decisionHolds,
  isTakenBack,
  leadershipSpoke,
  recordAfter,
  withoutForgiveness,
} from '../noShows/merge.js';
import { Period, parsePeriodKey, periodDate } from '../reports/period.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  limitedRead,
  ReadLimit,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import {
  lockNoShowAnswers,
  takeBackHostForgiveness,
} from './hostForgiveness.js';
import {
  correctCheckinMark,
  ensureCheckinSchema,
  lockCheckinMark,
} from './postgresCheckinRepository.js';

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
const DISCORD_ID = /^[0-9]{17,20}$/;
const DISCORD_ID_SQL = `'^[0-9]{17,20}$'`;
const MEETUP_SAID: readonly MeetupSaid[] = [
  'no-show',
  'attended',
  'yes',
  'excused',
  'unmarked',
];
const SITE_SAID: readonly SiteSays[] = [
  'matched',
  'not-sure',
  'here',
  'no-show',
  'forgiven',
  'came-anyway',
  'late-drop',
  'unmarked',
];
const sqlList = (values: readonly string[]) =>
  values.map((v) => `'${v}'`).join(', ');

const DECISION_COLUMNS = `
  event_id    TEXT NOT NULL CHECK (event_id ~ ${MEETUP_ID_SQL}),
  member_id   TEXT NOT NULL CHECK (member_id ~ ${MEETUP_ID_SQL}),
  counts      BOOLEAN NOT NULL,
  meetup_said TEXT NOT NULL CHECK (meetup_said IN (${sqlList(MEETUP_SAID)})),
  site_said   TEXT NOT NULL CHECK (site_said IN (${sqlList(SITE_SAID)})),
  decided_by  TEXT NOT NULL CHECK (decided_by ~ ${DISCORD_ID_SQL}),
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT now()`;

/** Who changed a forgiveness: a host by Meetup member id, leadership by Discord id. */
const FORGIVENESS_COLUMNS = `
  event_id   TEXT NOT NULL CHECK (event_id ~ ${MEETUP_ID_SQL}),
  member_id  TEXT NOT NULL CHECK (member_id ~ ${MEETUP_ID_SQL}),
  forgiven   BOOLEAN NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('host', 'leadership')),
  changed_by TEXT NOT NULL CHECK (changed_by ~ ${MEETUP_ID_SQL}),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()`;

/** A reason is a host's, and is there only while their forgiveness stands. */
const REASON_STANDS = `(forgiven AND role = 'host')`;

/**
 * Re-makes a column's check when it does not have every value yet. Behind a
 * catalog read (as in dashboardPool.ts): ALTER TABLE takes a lock that waits
 * for every reader and holds up the ones after it, so a table that is up to
 * date must only be read. The CASE keeps the server from reading a check of
 * the same name in another schema: it picks the order of conditions itself,
 * and that read fails when the other table is being dropped.
 */
const widenCheckSql = (
  table: string,
  column: string,
  values: readonly string[],
) => `
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = '${table}_${column}_check'
       AND conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
       AND CASE WHEN conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
         THEN pg_get_constraintdef(oid) LIKE ALL (ARRAY[${values.map((v) => `'%''${v}''%'`).join(', ')}])
         ELSE false END
  ) THEN
    ALTER TABLE ${table}
      DROP CONSTRAINT IF EXISTS ${table}_${column}_check,
      ADD CONSTRAINT ${table}_${column}_check
        CHECK (${column} IN (${sqlList(values)}));
  END IF;
END
$do$;`;

/** A log's index by event, and the trigger that keeps it append-only. */
const logSql = (table: string) => `
DO $do$
BEGIN
  IF to_regclass(quote_ident(current_schema()) || '.${table}_event') IS NULL THEN
    CREATE INDEX ${table}_event ON ${table} (event_id, id);
  END IF;
END
$do$;
CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION '${table} is append-only'; END $fn$;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = '${table}_append_only'
       AND c.relname = '${table}'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER ${table}_append_only
      BEFORE UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION ${table}_append_only();
  END IF;
END
$do$;`;

/**
 * A version from before check-in took a host's forgiveness back changed the
 * mark and left it standing, so a later no-show would be forgiven by itself.
 * Under the lock every answer takes, and only when there is one: else this
 * only reads. Check-in's table may not be there yet.
 */
const TAKE_BACK_OUTLIVED_SQL = `
DO $do$
DECLARE outlived CONSTANT TEXT := $q$
  SELECT f.event_id, f.member_id FROM no_show_forgiveness f
    JOIN event_checkin_marks m USING (event_id, member_id)
   WHERE f.forgiven AND f.role = 'host'
     AND m.answer NOT IN ('no-show', 'forgiven')$q$;
  found_one BOOLEAN;
BEGIN
  IF to_regclass(quote_ident(current_schema()) || '.event_checkin_marks') IS NULL THEN
    RETURN;
  END IF;
  EXECUTE 'SELECT EXISTS (' || outlived || ')' INTO found_one;
  IF found_one THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('no_show_answers', 0));
    EXECUTE 'WITH now AS (
        UPDATE no_show_forgiveness
           SET forgiven = false, reason = NULL, changed_at = clock_timestamp()
         WHERE (event_id, member_id) IN (' || outlived || ')
        RETURNING event_id, member_id, forgiven, role, changed_by, changed_at)
      INSERT INTO no_show_forgiveness_log
        (event_id, member_id, forgiven, role, changed_by, changed_at)
      SELECT * FROM now';
  END IF;
END
$do$;`;

/**
 * Idempotent; runs under the dashboard schema lock, on the first use.
 *
 * - no_show_decisions: leadership's current answer where our site and
 *   Meetup say different things about one person at one event, with what
 *   each side said before it (src/lib/noShows/merge.ts).
 * - no_show_forgiveness: whether that person's no-show at that event is
 *   forgiven, by a host or by leadership, or that it was taken back.
 *   `reason`: a host's own words for why, only while their forgiveness
 *   stands. The log never has it, because a log cannot be erased. An earlier
 *   version that still runs leaves one behind when an answer replaces it: it
 *   is not read, and erased at the next start.
 * - Each has a log of every change, append-only. A report keeps how many
 *   entries there were when it was built, so a later one makes it due.
 *
 * A table made before a value was added to a check gets one that accepts
 * it; tables that are up to date are only read.
 */
export const NO_SHOW_DECISION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS no_show_decisions (${DECISION_COLUMNS},
  PRIMARY KEY (event_id, member_id)
);
CREATE TABLE IF NOT EXISTS no_show_decision_log (
  id          BIGSERIAL PRIMARY KEY,${DECISION_COLUMNS}
);
CREATE TABLE IF NOT EXISTS no_show_forgiveness (${FORGIVENESS_COLUMNS},
  reason     TEXT,
  PRIMARY KEY (event_id, member_id)
);
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'no_show_forgiveness' AND column_name = 'reason'
  ) THEN
    ALTER TABLE no_show_forgiveness ADD COLUMN reason TEXT;
  END IF;
END
$do$;
UPDATE no_show_forgiveness SET reason = NULL
 WHERE reason IS NOT NULL AND NOT ${REASON_STANDS};
CREATE TABLE IF NOT EXISTS no_show_forgiveness_log (
  id         BIGSERIAL PRIMARY KEY,${FORGIVENESS_COLUMNS}
);
${['no_show_decisions', 'no_show_decision_log']
  .flatMap((table) => [
    widenCheckSql(table, 'meetup_said', MEETUP_SAID),
    widenCheckSql(table, 'site_said', SITE_SAID),
  ])
  .join('')}
${['no_show_decision_log', 'no_show_forgiveness_log'].map(logSql).join('')}
${TAKE_BACK_OUTLIVED_SQL}
`;

/** NO_SHOW_DECISION_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureNoShowDecisionSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'no-show decision schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(NO_SHOW_DECISION_SCHEMA_SQL);
    },
    options,
  );
}

/** One check-in mark, with when the host made it. */
export interface StoredSiteMark {
  eventId: string;
  memberId: string;
  answer: SiteAnswer;
  markedAt: Date;
}

/** What a read saw, small enough to keep and compare later. */
export interface SeenSide {
  /** Changes when any mark of the events asked for does (marksPrintSql). */
  marks: string;
  /** Entries in the log of decisions, about any event. */
  allDecisions: number;
  /** Entries in the log of no-shows forgiven or taken back, about any event. */
  allForgiveness: number;
}

interface FactsRow {
  marks: {
    event_id: string;
    member_id: string;
    answer: SiteAnswer;
    marked_at: string;
  }[];
  decisions: {
    event_id: string;
    member_id: string;
    counts: boolean;
    meetup_said: MeetupSaid;
    site_said: SiteSays;
    before_mark: boolean;
  }[];
  forgiveness: {
    event_id: string;
    member_id: string;
    forgiven: boolean;
    role: ForgivenessRole;
  }[];
  marks_print: string;
  all_decisions: number;
  all_forgiveness: number;
}

/** Whether our mark is newer than the decision `d` about the same person and event. */
const BEFORE_MARK_SQL = `EXISTS (SELECT 1 FROM event_checkin_marks k
    WHERE k.event_id = d.event_id AND k.member_id = d.member_id
      AND k.marked_at > d.decided_at)`;
const marksSql = (where: string) => `
  COALESCE((SELECT json_agg(json_build_object(
      'event_id', event_id, 'member_id', member_id, 'answer', answer,
      'marked_at', marked_at) ORDER BY event_id, member_id)
    FROM event_checkin_marks WHERE ${where}), '[]') AS marks`;
const decisionsSql = (where: string) => `
  COALESCE((SELECT json_agg(json_build_object(
      'event_id', event_id, 'member_id', member_id, 'counts', counts,
      'meetup_said', meetup_said, 'site_said', site_said,
      'before_mark', ${BEFORE_MARK_SQL}) ORDER BY event_id, member_id)
    FROM no_show_decisions d WHERE ${where}), '[]') AS decisions`;
const forgivenessSql = (where: string) => `
  COALESCE((SELECT json_agg(json_build_object(
      'event_id', event_id, 'member_id', member_id, 'forgiven', forgiven,
      'role', role) ORDER BY event_id, member_id)
    FROM no_show_forgiveness WHERE ${where}), '[]') AS forgiveness`;

/**
 * One value for the marks as they stand: who has which answer at which
 * event. It is taken from the marks and not from their log, so an undo or a
 * mark that waited on a phone changes it, and a log line that changed
 * nothing (a refused mark, say) does not. A mark newer than leadership's
 * answer about it is another one, though it says the same: the answer no
 * longer holds.
 */
const marksPrintSql = (where: string) => `
  (SELECT md5(COALESCE(string_agg(event_id || ':' || member_id || ':' || answer
        || CASE WHEN EXISTS (SELECT 1 FROM no_show_decisions n
             WHERE n.event_id = m.event_id AND n.member_id = m.member_id
               AND n.decided_at < m.marked_at) THEN ':again' ELSE '' END,
      ',' ORDER BY event_id COLLATE "C", member_id COLLATE "C"), ''))
    FROM event_checkin_marks m WHERE ${where})`;

/** Whether the stored report `r` names the person of `a` at that event. */
const namesSql = (a: string) => {
  const event = `jsonb_build_object('id', ${a}.event_id)`;
  const member = `jsonb_build_object('id', ${a}.member_id)`;
  const entry = `jsonb_build_array(jsonb_build_object('event', ${event}, 'member', ${member}))`;
  return `(r.payload->'differences' @> ${entry}
    OR r.payload->'forgiven' @> ${entry}
    OR r.payload->'cases' @> jsonb_build_array(jsonb_build_object(
      'member', ${member}, 'counted', jsonb_build_array(${event}))))`;
};

const toFacts = (
  row: Pick<FactsRow, 'marks' | 'decisions' | 'forgiveness'>,
) => ({
  marks: row.marks.map((m): StoredSiteMark => ({
    eventId: m.event_id,
    memberId: m.member_id,
    answer: m.answer,
    markedAt: new Date(m.marked_at),
  })),
  decisions: row.decisions.map((d): NoShowDecision => ({
    eventId: d.event_id,
    memberId: d.member_id,
    counts: d.counts,
    meetupSaid: d.meetup_said,
    siteSaid: d.site_said,
    ...(d.before_mark && { beforeMark: true as const }),
  })),
  forgiveness: row.forgiveness.map((f): NoShowForgiveness => ({
    eventId: f.event_id,
    memberId: f.member_id,
    forgiven: f.forgiven,
    role: f.role,
  })),
});

/** An answer's log entries so far: 0 before the first. */
const lastEntrySql = (log: string, eventId: string, memberId: string) =>
  `COALESCE((SELECT max(id) FROM ${log} l
     WHERE l.event_id = ${eventId} AND l.member_id = ${memberId}), 0)::int`;

/** Everything stored about one person at one event, read under its lock. */
interface Standing {
  /** Our mark now, with its exact time. */
  answer: SiteAnswer | null;
  marked_at: string | null;
  decision:
    | (Pick<FactsRow['decisions'][number], 'counts' | 'before_mark'> & {
        meetup_said: MeetupSaid;
        site_said: SiteSays;
      })
    | null;
  forgiveness: {
    forgiven: boolean;
    role: ForgivenessRole;
    reason: string | null;
  } | null;
  version: number;
}

/**
 * Every answer waits for the one before it, whoever it is about: the logs'
 * numbers are then in the order the answers became visible, which a report
 * counts on to tell which ones it has seen. Check-in's own lock for the
 * person is taken second, so a host's mark cannot land in between.
 */
async function lockedStanding(
  client: pg.PoolClient,
  eventId: string,
  memberId: string,
): Promise<Standing & { before: NoShowDecision | undefined }> {
  await lockNoShowAnswers(client);
  await lockCheckinMark(client, eventId, memberId);
  const { rows } = await client.query<Standing>(
    `SELECT m.answer, m.marked_at::text AS marked_at,
            (SELECT json_build_object('counts', counts,
                'meetup_said', meetup_said, 'site_said', site_said,
                'before_mark', ${BEFORE_MARK_SQL})
               FROM no_show_decisions d
              WHERE event_id = $1 AND member_id = $2) AS decision,
            (SELECT json_build_object('forgiven', forgiven, 'role', role,
                'reason', reason)
               FROM no_show_forgiveness
              WHERE event_id = $1 AND member_id = $2) AS forgiveness,
            ${lastEntrySql('no_show_decision_log', '$1', '$2')}
              + ${lastEntrySql('no_show_forgiveness_log', '$1', '$2')} AS version
       FROM (SELECT 1) one
       LEFT JOIN event_checkin_marks m
         ON m.event_id = $1 AND m.member_id = $2`,
    [eventId, memberId],
  );
  const { decision } = rows[0];
  return {
    ...rows[0],
    before: decision
      ? {
          eventId,
          memberId,
          counts: decision.counts,
          meetupSaid: decision.meetup_said,
          siteSaid: decision.site_said,
          ...(decision.before_mark && { beforeMark: true as const }),
        }
      : undefined,
  };
}

/** Whether our side is still what the person saw; a late drop has no mark. */
function stillSays(answer: SiteAnswer | null, seen: SiteSays): boolean {
  return answer === null
    ? seen === 'unmarked' || seen === 'late-drop'
    : answer === seen;
}

/** How far the web server's clock and the database's may be apart. */
const CLOCKS_APART_MS = 60_000;

/** `same`: it already was so, and nothing is written. `stale`: not what was seen. */
export type AnswerOutcome = 'saved' | 'same' | 'stale';

interface Seen {
  eventId: string;
  memberId: string;
  /** What our site said on the page. */
  siteSaid: SiteSays;
  /** LiveSide's versions, added up. */
  version: number;
}

const isSeen = (seen: Seen): boolean =>
  MEETUP_ID.test(seen.eventId) &&
  MEETUP_ID.test(seen.memberId) &&
  SITE_SAID.includes(seen.siteSaid) &&
  Number.isSafeInteger(seen.version) &&
  seen.version >= 0;

/**
 * What the staff no-show numbers read from our own side: check-in's marks in
 * bulk, and leadership's decisions. Only src/lib/noShows/facts.ts uses it.
 */
export class PostgresNoShowSourcesRepository {
  private static singleton:
    Promise<PostgresNoShowSourcesRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  /** The tables (check-in's too, which this reads) are made on the first call, never at boot. */
  static instance(): Promise<PostgresNoShowSourcesRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureCheckinSchema(pool);
        await ensureNoShowDecisionSchema(pool);
        return new PostgresNoShowSourcesRepository(pool);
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

  /**
   * Everything about these events, and what to compare later, in one
   * statement: a mark or decision is either in both or in neither.
   */
  async forEvents(eventIds: readonly string[]): Promise<{
    marks: StoredSiteMark[];
    decisions: NoShowDecision[];
    forgiveness: NoShowForgiveness[];
    seen: SeenSide;
  }> {
    const { rows } = await this.pool.query<FactsRow>(
      `SELECT ${marksSql('event_id = ANY($1::text[])')},
              ${decisionsSql('event_id = ANY($1::text[])')},
              ${forgivenessSql('event_id = ANY($1::text[])')},
              ${marksPrintSql('event_id = ANY($1::text[])')} AS marks_print,
              (SELECT count(*)::int FROM no_show_decision_log) AS all_decisions,
              (SELECT count(*)::int FROM no_show_forgiveness_log) AS all_forgiveness`,
      [[...eventIds]],
    );
    return {
      ...toFacts(rows[0]),
      seen: {
        marks: rows[0].marks_print,
        allDecisions: rows[0].all_decisions,
        allForgiveness: rows[0].all_forgiveness,
      },
    };
  }

  /** Everything about these members, at any event. */
  async forMembers(memberIds: readonly string[]): Promise<{
    marks: StoredSiteMark[];
    decisions: NoShowDecision[];
    forgiveness: NoShowForgiveness[];
  }> {
    const { rows } = await this.pool.query<FactsRow>(
      `SELECT ${marksSql('member_id = ANY($1::text[])')},
              ${decisionsSql('member_id = ANY($1::text[])')},
              ${forgivenessSql('member_id = ANY($1::text[])')}`,
      [[...memberIds]],
    );
    return toFacts(rows[0]);
  }

  /**
   * Everyone our side may say was not at an event: marked a no-show here
   * (forgiven or not), or counted as one by leadership. With what the
   * snapshot has about them and the event; an event it does not have, or
   * that was deleted, is left out. One read for everybody: these are few.
   */
  async forAttendance(limit?: ReadLimit): Promise<AttendanceFact[]> {
    const { rows } = await limitedRead<{
      event_id: string;
      member_id: string;
      title: string;
      status: string;
      date_time: Date;
      stored: number;
      rsvp: string | null;
      answer: SiteAnswer | null;
      counts: boolean | null;
      meetup_said: MeetupSaid | null;
      site_said: SiteSays | null;
      before_mark: boolean;
      forgiven: boolean | null;
      role: ForgivenessRole | null;
    }>(
      this.pool,
      'no-shows for attendance',
      limit,
      `WITH about AS (
         SELECT event_id, member_id FROM event_checkin_marks
          WHERE answer IN ('no-show', 'forgiven')
         UNION
         SELECT event_id, member_id FROM no_show_decisions WHERE counts
       ), stored AS (
         SELECT event_id, count(*)::int AS n FROM meetup_event_rsvps
          WHERE event_id IN (SELECT event_id FROM about)
            AND status IN ('YES', 'ATTENDED')
          GROUP BY event_id
       )
       SELECT a.event_id, a.member_id, e.title, e.status, e.date_time,
              COALESCE(s.n, 0) AS stored, r.status AS rsvp,
              m.answer, d.counts, d.meetup_said, d.site_said,
              COALESCE(m.marked_at > d.decided_at, false) AS before_mark,
              f.forgiven, f.role
         FROM about a
         JOIN meetup_events e ON e.event_id = a.event_id AND e.deleted_at IS NULL
         LEFT JOIN stored s ON s.event_id = a.event_id
         LEFT JOIN meetup_event_rsvps r
           ON r.event_id = a.event_id AND r.member_id = a.member_id
         LEFT JOIN event_checkin_marks m
           ON m.event_id = a.event_id AND m.member_id = a.member_id
         LEFT JOIN no_show_decisions d
           ON d.event_id = a.event_id AND d.member_id = a.member_id
         LEFT JOIN no_show_forgiveness f
           ON f.event_id = a.event_id AND f.member_id = a.member_id`,
    );
    return rows.map((row): AttendanceFact => {
      const at = { eventId: row.event_id, memberId: row.member_id };
      const fact: AttendanceFact = {
        ...at,
        title: row.title,
        status: row.status,
        dateTime: row.date_time,
        storedCount: row.stored,
      };
      if (row.rsvp === 'YES' || row.rsvp === 'ATTENDED') {
        fact.meetup = row.rsvp === 'YES' ? 'yes' : 'attended';
      }
      if (row.answer !== null) {
        fact.site = row.answer;
      }
      if (row.counts !== null) {
        fact.decision = {
          ...at,
          counts: row.counts,
          meetupSaid: row.meetup_said,
          siteSaid: row.site_said,
          ...(row.before_mark && { beforeMark: true as const }),
        };
      }
      if (row.forgiven !== null) {
        fact.forgiveness = { ...at, forgiven: row.forgiven, role: row.role };
      }
      return fact;
    });
  }

  /** For the staff pages: our side as it is now, with who answered and when. */
  async liveSide(
    eventIds: readonly string[],
    limit?: ReadLimit,
  ): Promise<Omit<LiveSide, 'since'>> {
    const about = 'event_id = ANY($1::text[])';
    const { rows } = await limitedRead<
      Pick<FactsRow, 'marks'> & {
        decisions: (FactsRow['decisions'][number] & {
          decided_by: string;
          decided_at: string;
          version: number;
        })[];
        forgiveness: (FactsRow['forgiveness'][number] & {
          changed_by: string;
          changed_at: string;
          reason?: string | null;
          version: number;
        })[];
      }
    >(
      this.pool,
      'live no-show side read',
      limit,
      `SELECT ${marksSql(about)},
              COALESCE((SELECT json_agg(to_jsonb(d) || jsonb_build_object(
                  'before_mark', ${BEFORE_MARK_SQL},
                  'version', ${lastEntrySql('no_show_decision_log', 'd.event_id', 'd.member_id')}))
                FROM no_show_decisions d WHERE ${about}), '[]') AS decisions,
              COALESCE((SELECT json_agg(to_jsonb(f) || jsonb_build_object(
                  'version', ${lastEntrySql('no_show_forgiveness_log', 'f.event_id', 'f.member_id')}))
                FROM no_show_forgiveness f WHERE ${about}), '[]') AS forgiveness`,
      [[...eventIds]],
    );
    const { marks, decisions, forgiveness } = toFacts(rows[0]);
    return {
      marks: marks.map(({ eventId, memberId, answer }) => ({
        eventId,
        memberId,
        answer,
      })),
      decisions: decisions.map((decision, i) => ({
        ...decision,
        by: rows[0].decisions[i].decided_by,
        at: new Date(rows[0].decisions[i].decided_at),
        version: rows[0].decisions[i].version,
      })),
      forgiveness: forgiveness.map((entry, i) => ({
        ...entry,
        by: rows[0].forgiveness[i].changed_by,
        at: new Date(rows[0].forgiveness[i].changed_at),
        version: rows[0].forgiveness[i].version,
        ...(entry.forgiven &&
          entry.role === 'host' &&
          rows[0].forgiveness[i].reason && {
            reason: rows[0].forgiveness[i].reason,
          }),
      })),
    };
  }

  /**
   * Leadership's answer to one difference; a second one replaces it, and the
   * log keeps both. Counting it also corrects our own check-in mark to a
   * no-show, and answering that they were there puts back what that had
   * replaced, whatever Meetup says by then, unless a host marked it again
   * since; all in one transaction. The decision keeps what our mark said
   * before, and check-in's log who changed it, when, and both answers.
   *
   * Nothing is saved when our mark or the last answer is not the one the
   * person saw. A first answer is only about two marks that contradict each
   * other (canBeDecided).
   */
  async decide(
    input: Seen & {
      counts: boolean;
      meetupSaid: MeetupSaid;
      decidedBy: string;
    },
  ): Promise<AnswerOutcome> {
    const { eventId, memberId, counts, meetupSaid, decidedBy } = input;
    if (
      !isSeen(input) ||
      !DISCORD_ID.test(decidedBy) ||
      !MEETUP_SAID.includes(meetupSaid)
    ) {
      throw new RangeError('not a no-show decision');
    }
    return inDashboardTransaction(
      this.pool,
      'no-show decision transaction',
      async (client): Promise<AnswerOutcome> => {
        const now = await lockedStanding(client, eventId, memberId);
        const { before } = now;
        const siteNow = now.answer ?? 'unmarked';
        const stands =
          before !== undefined &&
          (decisionHolds(before, meetupSaid, siteNow) ||
            // A late drop has no mark of its own.
            (now.answer === null &&
              decisionHolds(before, meetupSaid, 'late-drop')));
        if (stands && before.counts === counts) {
          return 'same';
        }
        if (
          now.version !== input.version ||
          !stillSays(now.answer, input.siteSaid)
        ) {
          return 'stale';
        }
        const said = isTakenBack(now.forgiveness)
          ? withoutForgiveness(meetupSaid, input.siteSaid)
          : { meetupSays: meetupSaid, siteSays: input.siteSaid };
        if (!before && !canBeDecided(said.meetupSays, said.siteSays)) {
          throw new RangeError('not a no-show decision');
        }
        // Our mark is the one the last answer left, whatever Meetup says now.
        const isOurs =
          before !== undefined &&
          now.answer !== null &&
          decisionHolds(before, before.meetupSaid, now.answer);
        /** What our mark said before leadership changed it, if it did. */
        const siteSaid = stands || isOurs ? before.siteSaid : input.siteSaid;
        const values = [
          eventId,
          memberId,
          counts,
          meetupSaid,
          siteSaid,
          decidedBy,
        ];
        // Never before the mark it is about: that one's time is the web
        // server's, which can run a little ahead of the database's.
        const saved = await client.query<{ at: string }>(
          `INSERT INTO no_show_decisions
             (event_id, member_id, counts, meetup_said, site_said, decided_by,
              decided_at)
           VALUES ($1, $2, $3, $4, $5, $6,
             GREATEST(clock_timestamp(), $7::timestamptz))
           ON CONFLICT (event_id, member_id) DO UPDATE
             SET counts = EXCLUDED.counts, meetup_said = EXCLUDED.meetup_said,
                 site_said = EXCLUDED.site_said,
                 decided_by = EXCLUDED.decided_by,
                 decided_at = EXCLUDED.decided_at
           RETURNING decided_at::text AS at`,
          [...values, now.marked_at],
        );
        const { at } = saved.rows[0];
        await client.query(
          `INSERT INTO no_show_decision_log
             (event_id, member_id, counts, meetup_said, site_said, decided_by,
              decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [...values, at],
        );
        if (counts) {
          // A host's forgiveness is over then, and nobody is shown why.
          await client.query(
            `UPDATE no_show_forgiveness SET reason = NULL
              WHERE event_id = $1 AND member_id = $2 AND reason IS NOT NULL`,
            [eventId, memberId],
          );
        }
        const record = recordAfter({ counts, siteSaid });
        if (
          now.answer !== null &&
          record !== now.answer &&
          record !== 'late-drop' &&
          record !== 'unmarked'
        ) {
          await correctCheckinMark(client, {
            eventId,
            memberId,
            from: now.answer,
            to: record,
            by: decidedBy,
            at,
          });
        }
        return 'saved';
      },
    );
  }

  /**
   * Forgives one no-show, or takes that back. Leadership has the last word:
   * once it counted this one, forgave it or took a forgiveness back, a host
   * gets `leadership` and nothing is saved. Whether a host may speak for
   * this event is the caller's to check.
   *
   * `reason`: why a host forgave it, saved in the same statement. Whatever
   * replaces that forgiveness erases it. The same press twice is `same`, but
   * another reason for one that is forgiven already is `stale`: it is not
   * saved, and the host is told.
   */
  async forgive(
    input: Seen & {
      forgiven: boolean;
      role: ForgivenessRole;
      by: string;
      reason?: string;
    },
  ): Promise<AnswerOutcome | 'leadership'> {
    const { eventId, memberId, forgiven, role, by, reason } = input;
    if (
      !isSeen(input) ||
      !(role === 'host' ? MEETUP_ID : DISCORD_ID).test(by) ||
      (reason !== undefined &&
        !(role === 'host' && forgiven && isReason(reason)))
    ) {
      throw new RangeError('not a no-show to forgive');
    }
    return inDashboardTransaction(
      this.pool,
      'no-show forgiveness transaction',
      async (client): Promise<AnswerOutcome | 'leadership'> => {
        const now = await lockedStanding(client, eventId, memberId);
        const last = now.forgiveness;
        if (
          role === 'host' &&
          leadershipSpoke({
            decision: now.before,
            ...(last && { forgiveness: { eventId, memberId, ...last } }),
          })
        ) {
          return 'leadership';
        }
        if (last?.forgiven === forgiven && last.role === role) {
          return reason === undefined || reason === last.reason
            ? 'same'
            : 'stale';
        }
        if (
          now.version !== input.version ||
          !stillSays(now.answer, input.siteSaid) ||
          // Nothing of a host's to take back.
          (role === 'host' && !forgiven && !last)
        ) {
          return 'stale';
        }
        const values = [eventId, memberId, forgiven, role, by, reason ?? null];
        await client.query(
          `WITH now AS (
             INSERT INTO no_show_forgiveness
               (event_id, member_id, forgiven, role, changed_by, reason,
                changed_at)
             VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
             ON CONFLICT (event_id, member_id) DO UPDATE
               SET forgiven = EXCLUDED.forgiven, role = EXCLUDED.role,
                   changed_by = EXCLUDED.changed_by,
                   reason = EXCLUDED.reason,
                   changed_at = EXCLUDED.changed_at
             RETURNING *)
           INSERT INTO no_show_forgiveness_log
             (event_id, member_id, forgiven, role, changed_by, changed_at)
           SELECT event_id, member_id, forgiven, role, changed_by, changed_at
             FROM now`,
          values,
        );
        return 'saved';
      },
    );
  }

  /**
   * Ends a host's forgiveness of a no-show that only Meetup had and that was
   * gone from it at `readAt`; the reason is erased with it. Else a later
   * no-show would be forgiven without anyone pressing it. Nothing happens
   * while we have a mark of our own, to leadership's answer, or to a
   * forgiveness that may be newer than the read. Says whether one ended.
   */
  async hostForgivenessOutlived(input: {
    eventId: string;
    memberId: string;
    readAt: Date;
  }): Promise<boolean> {
    const { eventId, memberId, readAt } = input;
    return inDashboardTransaction(
      this.pool,
      'outlived no-show forgiveness transaction',
      async (client) => {
        const { answer } = await lockedStanding(client, eventId, memberId);
        return (
          answer === null &&
          takeBackHostForgiveness(client, eventId, memberId, {
            before: new Date(readAt.getTime() - CLOCKS_APART_MS),
          })
        );
      },
    );
  }

  /** The differences in these months' stored reports, as stored. */
  async storedDifferences(
    periods: readonly Period[],
    limit?: ReadLimit,
  ): Promise<{ period: Period; differences: unknown }[]> {
    const { rows } = await limitedRead<{
      period_key: string;
      differences: unknown;
    }>(
      this.pool,
      'stored no-show differences read',
      limit,
      `SELECT to_char(period, 'YYYY-MM') AS period_key,
              payload->'differences' AS differences
         FROM report_snapshots
        WHERE report_type = 'no_show' AND superseded_by IS NULL
          AND period = ANY($1::date[])
          AND jsonb_array_length(payload->'differences') > 0
        ORDER BY period`,
      [periods.map(periodDate)],
    );
    return rows.map((row) => ({
      period: parsePeriodKey(row.period_key),
      differences: row.differences,
    }));
  }

  /**
   * The stored months from `first` to `current` that an answer has changed
   * since they were built, a decision or a forgiveness: `previous` and
   * `current` by any (their cards count 12 months), an older month by one
   * about its own events or about someone it names at that event. A report
   * built from Meetup alone had seen no answer.
   */
  async monthsDecidedSince(input: {
    first: Period;
    previous: Period;
    current: Period;
  }): Promise<Period[]> {
    const { rows } = await this.pool.query<{ period_key: string }>(
      `WITH answers AS (
         SELECT 'allDecisions' AS log, event_id, member_id,
                row_number() OVER (ORDER BY id) AS nth
           FROM no_show_decision_log
         UNION ALL
         SELECT 'allForgiveness', event_id, member_id,
                row_number() OVER (ORDER BY id)
           FROM no_show_forgiveness_log)
       SELECT to_char(r.period, 'YYYY-MM') AS period_key
         FROM report_snapshots r
        WHERE r.report_type = 'no_show' AND r.superseded_by IS NULL
          AND r.period BETWEEN $1::date AND $3::date
          AND EXISTS (SELECT 1 FROM answers a
            WHERE a.nth > COALESCE((r.payload->'siteRead'->>a.log)::int, 0)
              AND (r.period >= $2::date
                OR r.payload->'siteRead'->'eventIds' ? a.event_id
                OR ${namesSql('a')}))
        ORDER BY r.period DESC`,
      [
        periodDate(input.first),
        periodDate(input.previous),
        periodDate(input.current),
      ],
    );
    return rows.map((row) => parsePeriodKey(row.period_key));
  }

  /**
   * Whether the marks of the month's events are not the ones its report was
   * built from. False without a report, or for one built from Meetup alone.
   */
  async marksChangedSince(period: Period): Promise<boolean> {
    const { rows } = await this.pool.query<{ changed: boolean | null }>(
      `SELECT ${marksPrintSql(`event_id IN (SELECT jsonb_array_elements_text(
                        r.payload->'siteRead'->'eventIds'))`)}
              <> r.payload->'siteRead'->>'marks' AS changed
         FROM report_snapshots r
        WHERE r.report_type = 'no_show' AND r.superseded_by IS NULL
          AND r.period = $1::date`,
      [periodDate(period)],
    );
    return rows[0]?.changed === true;
  }

  /**
   * What marks corrected after their check-in had closed have changed since
   * the reports were built (only leadership can, src/lib/checkin/late.ts).
   * `months`: from `first`, older than `previous`, whose own marks are not
   * the ones the report was built from, or that name someone at an event
   * where their mark has changed since (as monthsDecidedSince does for an
   * answer). `previous`: whether last month's cards, which count 12 months,
   * were built before such a change. A minute of doubt counts as before.
   */
  async lateCorrections(input: {
    first: Period;
    previous: Period;
  }): Promise<{ months: Period[]; previous: boolean }> {
    const { rows } = await this.pool.query<{
      period_key: string;
      is_previous: boolean;
    }>(
      `WITH reports AS (
         SELECT period, built_at, payload, payload->'siteRead' AS read
           FROM report_snapshots
          WHERE report_type = 'no_show' AND superseded_by IS NULL
            AND period BETWEEN $1::date AND $2::date),
       changes AS (
         SELECT event_id, member_id, at FROM event_checkin_log
          WHERE NOT refused AND old_answer IS DISTINCT FROM new_answer)
       SELECT to_char(r.period, 'YYYY-MM') AS period_key,
              r.period = $2::date AS is_previous
         FROM reports r
        WHERE r.read IS NOT NULL
          AND CASE WHEN r.period < $2::date
            THEN ${marksPrintSql(`event_id IN (SELECT jsonb_array_elements_text(
                        r.read->'eventIds'))`)} <> r.read->>'marks'
              OR EXISTS (SELECT 1 FROM changes l
                WHERE l.at > r.built_at - interval '1 minute'
                  AND ${namesSql('l')})
            ELSE EXISTS (SELECT 1 FROM changes l
                 JOIN reports o ON o.period < r.period
                  AND o.read->'eventIds' ? l.event_id
                WHERE l.at > r.built_at - interval '1 minute')
            END
        ORDER BY r.period DESC`,
      [periodDate(input.first), periodDate(input.previous)],
    );
    return {
      months: rows
        .filter((row) => !row.is_previous)
        .map((row) => parsePeriodKey(row.period_key)),
      previous: rows.some((row) => row.is_previous),
    };
  }
}
