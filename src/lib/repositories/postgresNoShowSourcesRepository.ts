import pg from 'pg';

import {
  MeetupSaid,
  NoShowDecision,
  SiteAnswer,
  SiteSays,
  canBeDecided,
} from '../noShows/merge.js';
import { Period, parsePeriodKey, periodDate } from '../reports/period.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureCheckinSchema } from './postgresCheckinRepository.js';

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

/**
 * Re-makes the check on what Meetup said when it does not have every value
 * yet. Behind a catalog read (as in dashboardPool.ts): ALTER TABLE takes a
 * lock that waits for every reader and holds up the ones after it, so a
 * table that is up to date must only be read. The CASE keeps the server from
 * reading a check of the same name in another schema: it picks the order of
 * conditions itself, and that read fails when the other table is being
 * dropped.
 */
const widenMeetupSaidSql = (table: string) => `
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = '${table}_meetup_said_check'
       AND conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
       AND CASE WHEN conrelid = to_regclass(quote_ident(current_schema()) || '.${table}')
         THEN pg_get_constraintdef(oid) LIKE ALL (ARRAY[${MEETUP_SAID.map((v) => `'%''${v}''%'`).join(', ')}])
         ELSE false END
  ) THEN
    ALTER TABLE ${table}
      DROP CONSTRAINT IF EXISTS ${table}_meetup_said_check,
      ADD CONSTRAINT ${table}_meetup_said_check
        CHECK (meetup_said IN (${sqlList(MEETUP_SAID)}));
  END IF;
END
$do$;`;

/**
 * Idempotent; runs under the dashboard schema lock, on the first use.
 *
 * - no_show_decisions: leadership's current answer where our site and
 *   Meetup say different things about one person at one event, or only our
 *   site has a no-show, with what each side said at the time. When a side
 *   changes, the answer no longer applies (src/lib/noShows/merge.ts).
 * - no_show_decision_log: every answer, append-only. A report keeps how many
 *   entries there were when it was built, so a later one makes it due.
 *
 * A table made before `unmarked` was added gets a check that accepts it; one
 * that has it is only read.
 */
export const NO_SHOW_DECISION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS no_show_decisions (${DECISION_COLUMNS},
  PRIMARY KEY (event_id, member_id)
);
CREATE TABLE IF NOT EXISTS no_show_decision_log (
  id          BIGSERIAL PRIMARY KEY,${DECISION_COLUMNS}
);
${['no_show_decisions', 'no_show_decision_log'].map(widenMeetupSaidSql).join('')}
DO $do$
BEGIN
  IF to_regclass(quote_ident(current_schema()) || '.no_show_decision_log_event') IS NULL THEN
    CREATE INDEX no_show_decision_log_event ON no_show_decision_log (event_id, id);
  END IF;
END
$do$;
CREATE OR REPLACE FUNCTION no_show_decision_log_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'no_show_decision_log is append-only'; END $fn$;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = 'no_show_decision_log_append_only'
       AND c.relname = 'no_show_decision_log'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER no_show_decision_log_append_only
      BEFORE UPDATE OR DELETE ON no_show_decision_log
      FOR EACH ROW EXECUTE FUNCTION no_show_decision_log_append_only();
  END IF;
END
$do$;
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
  /** Entries in the log of decisions about the events asked for. */
  decisions: number;
  /** The same about any event. */
  allDecisions: number;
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
  marks_print: string;
  decision_log: number;
  all_decisions: number;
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

const toFacts = (row: Pick<FactsRow, 'marks' | 'decisions'>) => ({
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
});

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
    seen: SeenSide;
  }> {
    const { rows } = await this.pool.query<FactsRow>(
      `SELECT ${marksSql('event_id = ANY($1::text[])')},
              ${decisionsSql('event_id = ANY($1::text[])')},
              ${marksPrintSql('event_id = ANY($1::text[])')} AS marks_print,
              (SELECT count(*)::int FROM no_show_decision_log
                WHERE event_id = ANY($1::text[])) AS decision_log,
              (SELECT count(*)::int FROM no_show_decision_log) AS all_decisions`,
      [[...eventIds]],
    );
    return {
      ...toFacts(rows[0]),
      seen: {
        marks: rows[0].marks_print,
        decisions: rows[0].decision_log,
        allDecisions: rows[0].all_decisions,
      },
    };
  }

  /** Everything about these members, at any event. */
  async forMembers(memberIds: readonly string[]): Promise<{
    marks: StoredSiteMark[];
    decisions: NoShowDecision[];
  }> {
    const { rows } = await this.pool.query<FactsRow>(
      `SELECT ${marksSql('member_id = ANY($1::text[])')},
              ${decisionsSql('member_id = ANY($1::text[])')}`,
      [[...memberIds]],
    );
    return toFacts(rows[0]);
  }

  /**
   * Leadership's answer to one difference, or to a no-show only our site
   * has (`unmarked` on Meetup); a second one replaces it. Both are kept in
   * the log, in the same transaction. Two marks that no answer could ever
   * apply to (canBeDecided) are refused.
   */
  async decide(
    decision: NoShowDecision & { decidedBy: string },
  ): Promise<void> {
    const { eventId, memberId, counts, meetupSaid, siteSaid, decidedBy } =
      decision;
    if (
      !MEETUP_ID.test(eventId) ||
      !MEETUP_ID.test(memberId) ||
      !DISCORD_ID.test(decidedBy) ||
      !canBeDecided(meetupSaid, siteSaid)
    ) {
      throw new RangeError('not a no-show decision');
    }
    const values = [eventId, memberId, counts, meetupSaid, siteSaid, decidedBy];
    await inDashboardTransaction(
      this.pool,
      'no-show decision transaction',
      async (client) => {
        // The row's own lock puts two answers at once in one order, and the
        // log in the same one.
        // Never before the mark it is about: that one's time is the web
        // server's, which can run a little ahead of the database's.
        await client.query(
          `INSERT INTO no_show_decisions
             (event_id, member_id, counts, meetup_said, site_said, decided_by,
              decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, GREATEST(clock_timestamp(),
             (SELECT marked_at FROM event_checkin_marks
               WHERE event_id = $1 AND member_id = $2)))
           ON CONFLICT (event_id, member_id) DO UPDATE
             SET counts = EXCLUDED.counts, meetup_said = EXCLUDED.meetup_said,
                 site_said = EXCLUDED.site_said,
                 decided_by = EXCLUDED.decided_by,
                 decided_at = EXCLUDED.decided_at`,
          values,
        );
        await client.query(
          `INSERT INTO no_show_decision_log
             (event_id, member_id, counts, meetup_said, site_said, decided_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          values,
        );
      },
    );
  }

  /**
   * The stored months from `first` to `current` that a decision has changed
   * since they were built: `previous` and `current` by any decision (their
   * cards count 12 months), an older month by one about its own events.
   * A report without the counts was built from Meetup alone: only the last
   * two months are looked at then, as if they had seen no decision.
   */
  async monthsDecidedSince(input: {
    first: Period;
    previous: Period;
    current: Period;
  }): Promise<Period[]> {
    const { rows } = await this.pool.query<{ period_key: string }>(
      `SELECT to_char(r.period, 'YYYY-MM') AS period_key
         FROM report_snapshots r
        WHERE r.report_type = 'no_show' AND r.superseded_by IS NULL
          AND r.period BETWEEN $1::date AND $3::date
          AND CASE WHEN r.period >= $2::date
            THEN (SELECT count(*) FROM no_show_decision_log)
                 > COALESCE((r.payload->'siteRead'->>'allDecisions')::int, 0)
            ELSE (SELECT count(*) FROM no_show_decision_log d
                   WHERE d.event_id IN (SELECT jsonb_array_elements_text(
                           r.payload->'siteRead'->'eventIds')))
                 > (r.payload->'siteRead'->>'decisions')::int
            END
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
   * the ones the report was built from. `previous`: whether last month's
   * cards, which count 12 months, were built before such a change; a minute
   * of doubt counts as before.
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
         SELECT period, built_at, payload->'siteRead' AS read
           FROM report_snapshots
          WHERE report_type = 'no_show' AND superseded_by IS NULL
            AND period BETWEEN $1::date AND $2::date)
       SELECT to_char(r.period, 'YYYY-MM') AS period_key,
              r.period = $2::date AS is_previous
         FROM reports r
        WHERE r.read IS NOT NULL
          AND CASE WHEN r.period < $2::date
            THEN ${marksPrintSql(`event_id IN (SELECT jsonb_array_elements_text(
                        r.read->'eventIds'))`)} <> r.read->>'marks'
            ELSE EXISTS (SELECT 1 FROM event_checkin_log l
                 JOIN reports o ON o.period < r.period
                  AND o.read->'eventIds' ? l.event_id
                WHERE l.at > r.built_at - interval '1 minute'
                  AND NOT l.refused
                  AND l.old_answer IS DISTINCT FROM l.new_answer)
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
