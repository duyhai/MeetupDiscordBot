import pg from 'pg';

import { NO_PAIRS, NotTherePairs } from '../noShows/attendance.js';
import type {
  ActivityMonth,
  CohortMonth,
  DormancyMonth,
  HostCohort,
  RetentionAggregates,
  YearCell,
} from '../retention/retention.js';
import { dashboardPool } from './dashboardPool.js';

/** What the retention loader reads. */
export interface RetentionStore {
  /** `notThere`: said yes, but a host marked them as a no-show on our site. */
  aggregates(notThere?: NotTherePairs): Promise<RetentionAggregates>;
}

/**
 * The attended rule, as Wrapped's (countsAsAttended in
 * src/lib/helpers/countedEvents.ts): a YES or ATTENDED RSVP at a live PAST
 * event whose title does not say "cancelled". Open Houses count; WAITLIST
 * never does. The regex is CANCELLED_TITLE's. $1 and $2 are the events and
 * members our own no-shows are about: they did not attend.
 */
const ATTENDED = `r.status IN ('YES', 'ATTENDED')
     AND e.status = 'PAST' AND e.deleted_at IS NULL
     AND e.title !~* 'cancell?ed'
     AND NOT EXISTS (SELECT 1 FROM unnest($1::text[], $2::text[]) AS n(event_id, member_id)
                      WHERE n.event_id = r.event_id AND n.member_id = r.member_id)`;

/**
 * The counted hosted event rule, as the host leaderboard's
 * (PostgresLeaderboardRepository.hostedEvents, then countsAsHosted in
 * src/lib/helpers/countedEvents.ts): a live PAST event that is not
 * cancelled (the title regex above) and not an Open House (OPEN_HOUSE_TAG's
 * regex, in Postgres's syntax). The integration test holds this to
 * countsAsHosted over a list of titles.
 */
const HOSTED = `e.status = 'PAST' AND e.deleted_at IS NULL
     AND e.title !~* 'cancell?ed'
     AND e.title !~* '[\\[(]\\s*open\\s+house\\s*[\\])]'`;

/** A member goes dormant after this many days with no attended event. */
const DORMANT_DAYS = 90;

/**
 * One statement. `att` is every attended (member, event) with the event's
 * Pacific day, its place in the member's own order (rn) and the member's
 * first day: one hash join of the two tables and one sort by member. It is
 * MATERIALIZED so it is built once. Everything after it is a hash
 * aggregate small enough for the default work_mem: `members` is one row per
 * member, `member_months` one per member and month they attended (with
 * how many events), `member_years` the same per calendar year. Rows
 * out: one per first-event month, one per month with attendance, one per
 * (first-event year, active year), one per month with a dormancy or a
 * return, one per first-event year with a host. `hosted` is one pass over
 * the events (a few thousand) for each member's counted hosted events. No
 * member id leaves the database, and the only parameters are ATTENDED's: what
 * counts as matured is decided from these rows by
 * src/lib/retention/retention.ts. That is why `dormancy` has rows for
 * months that are not over (a last event's 90th day may be in the future):
 * the maths drops them.
 */
const AGGREGATES = `
WITH att AS MATERIALIZED (
  SELECT r.member_id,
         d.day,
         row_number() OVER w AS rn,
         lag(d.day) OVER w AS prev_day,
         lead(d.day) OVER w AS next_day,
         first_value(d.day) OVER w AS first_day
    FROM meetup_event_rsvps r
    JOIN meetup_events e USING (event_id)
   CROSS JOIN LATERAL
         (SELECT (e.date_time AT TIME ZONE 'America/Los_Angeles')::date AS day) d
   WHERE ${ATTENDED}
  WINDOW w AS (PARTITION BY r.member_id ORDER BY e.date_time, e.event_id)
),
members AS (
  SELECT member_id,
         min(first_day) AS first_day,
         count(*) AS total,
         min(day) FILTER (WHERE rn = 2) AS second_day,
         min(day) FILTER (WHERE rn = 3) AS third_day,
         bool_or(day - first_day BETWEEN 271 AND 365) AS year_on,
         bool_or(day - first_day BETWEEN 91 AND 270) AS later
    FROM att
   GROUP BY member_id
),
cohorts AS (
  SELECT to_char(first_day, 'YYYY-MM') AS month,
         count(*)::int AS members,
         count(*) FILTER (WHERE second_day - first_day <= 90)::int AS "second90",
         count(*) FILTER (WHERE third_day - first_day <= 90)::int AS "third90",
         count(*) FILTER (WHERE year_on)::int AS "yearOn",
         count(*) FILTER (WHERE total >= 2)::int AS "reached2",
         count(*) FILTER (WHERE total >= 3)::int AS "reached3",
         count(*) FILTER (WHERE total >= 4)::int AS "reached4",
         count(*) FILTER (WHERE total >= 5)::int AS "reached5",
         count(*) FILTER (WHERE total >= 6)::int AS "reached6",
         count(*) FILTER (WHERE total >= 7)::int AS "reached7",
         count(*) FILTER (WHERE total >= 20)::int AS "reached20",
         -- Attended on days 91 to 270 after the first event, among members
         -- who came back within 90 days: those whose third event was within
         -- 90 days too, and those who stopped at two in that time (a NULL
         -- third_day is "no third").
         count(*) FILTER (WHERE later AND third_day - first_day <= 90)::int
           AS "laterThird90",
         count(*) FILTER (WHERE later AND second_day - first_day <= 90
                            AND (third_day - first_day <= 90) IS NOT TRUE)::int
           AS "laterTwo90"
    FROM members
   GROUP BY 1
),
member_months AS (
  SELECT member_id,
         date_trunc('month', day::timestamp)::date AS month,
         date_trunc('month', first_day::timestamp)::date AS first_month,
         count(*) AS events
    FROM att
   GROUP BY 1, 2, 3
),
months AS (
  SELECT to_char(month, 'YYYY-MM') AS month,
         count(*)::int AS active,
         count(*) FILTER (WHERE month = first_month)::int AS "firstTimers"
    FROM member_months
   GROUP BY member_months.month
),
member_years AS (
  SELECT member_id,
         extract(year FROM first_month)::int AS cohort,
         extract(year FROM month)::int AS year,
         sum(events) AS events
    FROM member_months
   GROUP BY 1, 2, 3
),
years AS (
  SELECT cohort, year,
         count(*)::int AS members,
         count(*) FILTER (WHERE events >= 5)::int AS five,
         count(*) FILTER (WHERE events >= 20)::int AS twenty
    FROM member_years
   GROUP BY 1, 2
),
-- A dormancy: an attended event with nothing attended in the ${DORMANT_DAYS} days
-- after it (the member's last event included), dated on the ${DORMANT_DAYS}th day.
-- A return: an attended event more than ${DORMANT_DAYS} days after the one before.
-- A member has at most one of each in a month (they are over ${DORMANT_DAYS} days
-- apart), so the rows count members.
dormancy AS (
  SELECT to_char(day, 'YYYY-MM') AS month,
         sum(dormant)::int AS dormant,
         sum(returned)::int AS returned
    FROM (SELECT day + ${DORMANT_DAYS} AS day, 1 AS dormant, 0 AS returned
            FROM att
           WHERE next_day IS NULL OR next_day - day > ${DORMANT_DAYS}
           UNION ALL
          SELECT day, 0, 1
            FROM att
           WHERE day - prev_day > ${DORMANT_DAYS}) changes
   GROUP BY 1
),
hosted AS (
  SELECT h.member_id,
         count(*) AS events,
         min((e.date_time AT TIME ZONE 'America/Los_Angeles')::date) AS first_day
    FROM meetup_events e
   CROSS JOIN LATERAL (SELECT DISTINCT unnest(e.host_ids) AS member_id) h
   WHERE ${HOSTED}
   GROUP BY h.member_id
),
-- Hosts by the year of their first ATTENDED event. A first hosted event
-- before the first attended one is 0 days.
hosts AS (
  SELECT extract(year FROM m.first_day)::int AS cohort,
         count(*)::int AS hosts,
         count(*) FILTER (WHERE h.events = 1)::int AS "hosted1",
         count(*) FILTER (WHERE h.events BETWEEN 2 AND 4)::int AS "hosted2to4",
         count(*) FILTER (WHERE h.events BETWEEN 5 AND 19)::int AS "hosted5to19",
         count(*) FILTER (WHERE h.events >= 20)::int AS "hosted20",
         percentile_cont(0.5) WITHIN GROUP
           (ORDER BY greatest(h.first_day - m.first_day, 0))::float8 AS "medianDays"
    FROM members m
    JOIN hosted h USING (member_id)
   GROUP BY 1
)
SELECT (SELECT coalesce(json_agg(c ORDER BY c.month), '[]'::json) FROM cohorts c) AS cohorts,
       (SELECT coalesce(json_agg(m ORDER BY m.month), '[]'::json) FROM months m) AS months,
       (SELECT coalesce(json_agg(y ORDER BY y.cohort, y.year), '[]'::json) FROM years y) AS years,
       (SELECT coalesce(json_agg(d ORDER BY d.month), '[]'::json) FROM dormancy d) AS dormancy,
       (SELECT coalesce(json_agg(h ORDER BY h.cohort), '[]'::json) FROM hosts h) AS hosts,
       (SELECT count(*)::int FROM hosted h
         WHERE NOT EXISTS (SELECT 1 FROM members m WHERE m.member_id = h.member_id))
         AS "hostsOutside"`;

export class PostgresRetentionRepository implements RetentionStore {
  private static singleton: Promise<PostgresRetentionRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresRetentionRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(
        (pool) => new PostgresRetentionRepository(pool),
      );
      this.singleton = pending;
      pending.catch(() => {
        if (this.singleton === pending) {
          this.singleton = undefined;
        }
      });
    }
    return this.singleton;
  }

  async aggregates({
    eventIds,
    memberIds,
  }: NotTherePairs = NO_PAIRS): Promise<RetentionAggregates> {
    const result = await this.pool.query<{
      cohorts: CohortMonth[];
      months: ActivityMonth[];
      years: YearCell[];
      dormancy: DormancyMonth[];
      hosts: HostCohort[];
      hostsOutside: number;
    }>(AGGREGATES, [eventIds, memberIds]);
    const row = result.rows[0];
    return {
      cohorts: row.cohorts,
      months: row.months,
      years: row.years,
      dormancy: row.dormancy,
      hosts: row.hosts,
      hostsOutside: row.hostsOutside,
    };
  }
}
