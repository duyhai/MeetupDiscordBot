/**
 * What leadership's Co-hosting page reads, all of it from our own database:
 * nothing here writes, and nothing asks Meetup or Discord. Events come from
 * the event audit, which reads Meetup about once an hour, else from the
 * daily snapshot. What people wrote is read in details() alone, for the
 * requests the page shows; the lists and the counts never read it.
 */
import pg from 'pg';

import { EventStatus } from '../client/meetup/types.js';
import { CANCELLED_STATUSES, isCancelledStatus } from '../eventAudit/types.js';
import { countsAsHosted } from '../helpers/countedEvents.js';
import {
  OverviewEvent,
  OverviewRow,
  StepGroup,
  isMissing,
} from '../hostingPath/cohostOverview.js';
import { SpotRequest, isOpen } from '../hostingPath/cohostRules.js';
import { NEW_HOST_UNTIL_HOSTED } from '../hostingPath/newHost.js';
import { EVENTS_NEEDED, FeedbackStep } from '../hostingPath/progress.js';
import { classifyEventType } from '../hosts/eventTypes.js';
import { NO_PAIRS, NotTherePairs } from '../noShows/attendance.js';
import { dashboardPool } from './dashboardPool.js';
import {
  CohostAnswer,
  CohostComment,
  CohostRequest,
  CohostStatus,
  PostgresCohostRepository,
  answerSql,
} from './postgresCohostRepository.js';
import {
  PostgresEventAuditRepository,
  parseHosts,
} from './postgresEventAuditRepository.js';
import { PostgresFeedbackRepository } from './postgresFeedbackRepository.js';
import { PostgresHostingPathRepository } from './postgresHostingPathRepository.js';
import { PostgresPromotedHostRepository } from './postgresPromotedHostRepository.js';

/** The newest requests one page load looks at: years of them, in one read. */
export const MAX_REQUESTS_READ = 5_000;
/** The newest comments read per request; a longer thread is whole on the request's page. */
export const COMMENTS_SHOWN = 30;
/** The step counts are about people who came to an event this recently. */
export const STEPS_MONTHS = 12;

export interface CohostOverview {
  /** The database's clock: the page compares every time with it. */
  now: Date;
  /** When the event audit last read Meetup; undefined: never. */
  eventsReadAt: Date | undefined;
  rows: OverviewRow[];
  /** There are more requests than MAX_REQUESTS_READ: the oldest are not in `rows`. */
  more: boolean;
}

/** What one listed row adds: its conversation, and who can answer. */
export interface CohostDetails {
  request: Pick<
    CohostRequest,
    | 'meetupMemberId'
    | 'memberName'
    | 'note'
    | 'decisionNote'
    | 'status'
    | 'createdAt'
    | 'updatedAt'
  >;
  /** The newest COMMENTS_SHOWN, oldest first. */
  comments: CohostComment[];
  /** Comments before those. */
  olderComments: number;
  answer: CohostAnswer | undefined;
  /** The event's hosts as last read; empty when they are not stored. */
  hosts: { id: string; name: string }[];
}

export interface StepCounts {
  groups: StepGroup[];
  /** When the snapshot behind them last finished. */
  asOf: Date;
}

interface EventColumns {
  event_id: string;
  title: string | null;
  start_at: Date | null;
  event_status: string | null;
  event_deleted: boolean | null;
  off_at?: Date | null;
  hosts?: unknown;
}

function toEvent(r: EventColumns): OverviewEvent | undefined {
  if (r.title === null || r.start_at === null || r.event_status === null) {
    return undefined;
  }
  const counted = countsAsHosted({
    title: r.title,
    status: r.event_status as EventStatus,
  });
  const gone = r.event_deleted === true || isCancelledStatus(r.event_status);
  return {
    id: r.event_id,
    title: r.title,
    dateTime: r.start_at.toISOString(),
    eventUrl: '',
    type: classifyEventType(r.title),
    hosts: parseHosts(r.hosts),
    counted,
    gone,
    offAt: gone || !counted ? (r.off_at ?? undefined) : undefined,
  };
}

/** As PostgresRetentionRepository writes it, with our own no-shows in $1 and $2. */
const ATTENDED = `r.status IN ('YES', 'ATTENDED')
     AND e.status = 'PAST' AND e.deleted_at IS NULL
     AND e.title !~* 'cancell?ed'
     AND NOT EXISTS (SELECT 1 FROM unnest($1::text[], $2::text[]) AS n(event_id, member_id)
                      WHERE n.event_id = r.event_id AND n.member_id = r.member_id)`;
/** countsAsHosted, as PostgresRetentionRepository writes it. */
const HOSTED = `e.status = 'PAST' AND e.deleted_at IS NULL
     AND e.title !~* 'cancell?ed'
     AND e.title !~* '[\\[(]\\s*open\\s+house\\s*[\\])]'`;

/**
 * Members on the hosting path, grouped. No id leaves the database. Left
 * out: people with no event in STEPS_MONTHS, and hosts who are past the
 * path (isNewHost says no, or they were promoted). `feedback` is
 * feedbackStep, in SQL. Feedback is deleted after 12 months; what is left
 * then is cohost_steps_done: 'feedback' for someone a host answered about,
 * 'cohost' for someone who co-hosted and got no answer. Always one row, so "not ready" can be told apart
 * from "nobody".
 */
const STEPS_SQL = `
WITH att AS (
  SELECT r.member_id, count(*) AS events,
         bool_or(e.date_time >= now() - interval '${STEPS_MONTHS} months') AS recent
    FROM meetup_event_rsvps r JOIN meetup_events e USING (event_id)
   WHERE ${ATTENDED}
   GROUP BY r.member_id
),
hosted AS (
  SELECT h.member_id, count(*) AS events, bool_or(h.hosts = 1) AS alone
    FROM meetup_events e
   CROSS JOIN LATERAL (
     SELECT x.member_id, count(*) OVER () AS hosts
       FROM (SELECT DISTINCT unnest(e.host_ids) AS member_id) x
   ) h
   WHERE ${HOSTED}
   GROUP BY h.member_id
),
asked AS (
  SELECT about_member_id AS member_id,
         CASE WHEN bool_or(answered_at IS NOT NULL) THEN 'done'
              WHEN bool_or(closes_at > now()) THEN 'waiting'
              ELSE 'passed' END AS feedback,
         bool_or(event_at >= now() - interval '${STEPS_MONTHS} months') AS recent
    FROM cohost_feedback GROUP BY about_member_id
),
done AS (
  SELECT member_id, bool_or(step = 'feedback') AS answered
    FROM cohost_steps_done WHERE step IN ('feedback', 'cohost')
   GROUP BY member_id
),
people AS (
  SELECT LEAST(COALESCE(att.events, 0), ${EVENTS_NEEDED})::int AS attended,
         EXISTS (SELECT 1 FROM hosting_quiz_passes q
                  WHERE q.meetup_member_id = member_id) AS quiz_passed,
         hosted.member_id IS NOT NULL AS is_host,
         CASE WHEN done.answered THEN 'done'
              WHEN asked.feedback IS NOT NULL THEN asked.feedback
              WHEN done.member_id IS NOT NULL THEN 'passed'
              ELSE 'none' END AS feedback
    FROM att
    FULL JOIN asked USING (member_id)
    LEFT JOIN hosted USING (member_id)
    LEFT JOIN done USING (member_id)
   WHERE (att.recent OR asked.recent)
     AND COALESCE(hosted.events, 0) < ${NEW_HOST_UNTIL_HOSTED}
     AND hosted.alone IS NOT TRUE
     AND NOT EXISTS (SELECT 1 FROM promoted_hosts p
                      WHERE p.meetup_member_id = member_id AND p.active)
),
groups AS (
  SELECT attended, quiz_passed, is_host, feedback, count(*)::int AS people
    FROM people GROUP BY 1, 2, 3, 4
)
SELECT (SELECT max(finished_at) FROM meetup_snapshot_runs) AS as_of,
       EXISTS (SELECT 1 FROM meetup_snapshot_runs
                WHERE kind = 'full' AND finished_at IS NOT NULL) AS ready,
       COALESCE((SELECT json_agg(groups) FROM groups), '[]') AS groups`;

export class PostgresCohostOverviewRepository {
  private static singleton:
    Promise<PostgresCohostOverviewRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private readonly cohosts: Pick<
      PostgresCohostRepository,
      'openings'
    > = new PostgresCohostRepository(pool),
  ) {}

  static instance(): Promise<PostgresCohostOverviewRepository> {
    if (this.singleton === undefined) {
      // Each one makes the tables it owns; this page has none of its own.
      const pending = Promise.all([
        dashboardPool(),
        PostgresCohostRepository.instance(),
        PostgresEventAuditRepository.instance(),
        PostgresFeedbackRepository.instance(),
        PostgresHostingPathRepository.instance(),
        PostgresPromotedHostRepository.instance(),
      ]).then(
        ([pool, cohosts]) =>
          new PostgresCohostOverviewRepository(pool, cohosts),
      );
      this.singleton = pending;
      // A failed start is retried on the next call.
      pending.catch(() => {
        if (this.singleton === pending) {
          this.singleton = undefined;
        }
      });
    }
    return this.singleton;
  }

  /** Every request with its event, in one read, newest first. */
  async requests(limit = MAX_REQUESTS_READ): Promise<CohostOverview> {
    const { rows } = await this.pool.query<
      EventColumns & {
        now: Date;
        events_read_at: Date | null;
        id: string | null;
        status: CohostStatus;
        leaving: CohostRequest['leaving'];
        created_at: Date;
        updated_at: Date;
      }
    >(
      `SELECT c.now, c.events_read_at,
              r.id::text AS id, r.meetup_event_id AS event_id, r.status, r.leaving,
              r.created_at, r.updated_at,
              COALESCE(s.title, m.title) AS title,
              COALESCE(s.start_at, m.date_time) AS start_at,
              COALESCE(s.status, m.status) AS event_status,
              CASE WHEN st.meetup_event_id IS NULL THEN m.deleted_at
                   ELSE st.deleted_at END IS NOT NULL AS event_deleted,
              COALESCE(off.at, st.deleted_at, m.deleted_at) AS off_at
         FROM (SELECT now() AS now,
                      (SELECT max(started_at) FROM event_audit_runs
                        WHERE outcome = 'saved') AS events_read_at) c
         LEFT JOIN (SELECT id, meetup_event_id, status, leaving, created_at, updated_at
                      FROM cohost_requests ORDER BY id DESC LIMIT $1) r ON true
         LEFT JOIN event_audit_state st ON st.meetup_event_id = r.meetup_event_id
         LEFT JOIN event_snapshots s ON s.id = st.latest_snapshot_id
         LEFT JOIN meetup_events m ON m.event_id = r.meetup_event_id
         LEFT JOIN LATERAL (
           -- The last sign of closing since the event was last seen on. Only
           -- the reads say it came back: diff.ts records no change for that.
           SELECT max(ch.detected_at) AS at FROM event_changes ch
            WHERE ch.meetup_event_id = r.meetup_event_id
              AND ch.detected_at > COALESCE((
                    SELECT seen.taken_at FROM event_snapshots seen
                     WHERE seen.meetup_event_id = r.meetup_event_id
                       AND seen.status <> ALL ($2::text[])
                       AND seen.title !~* 'cancell?ed'
                     ORDER BY seen.taken_at DESC LIMIT 1), '-infinity')
              AND (ch.kind = 'cancelled' OR (ch.kind = 'title_changed'
                   AND ch.new_value->>'title' ~* 'cancell?ed'))) off ON true
        ORDER BY r.id DESC`,
      [limit + 1, [...CANCELLED_STATUSES]],
    );
    const eventsReadAt = rows[0].events_read_at ?? undefined;
    // With no request at all there is one row, with only the clock.
    const found = rows
      .filter((r) => r.id !== null)
      .map((r) => {
        const event = toEvent(r);
        return {
          id: String(r.id),
          status: r.status,
          leaving: r.leaving,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          event,
          missing: isMissing(event, r.updated_at, eventsReadAt),
        };
      });
    return {
      now: rows[0].now,
      eventsReadAt,
      rows: found.slice(0, limit),
      more: found.length > limit,
    };
  }

  /** The rest of these requests' rows, by request id, in one read. */
  async details(ids: string[]): Promise<Map<string, CohostDetails>> {
    if (ids.length === 0) {
      return new Map();
    }
    const { rows } = await this.pool.query<{
      id: string;
      meetup_member_id: string;
      member_name: string;
      note: string | null;
      decision_note: string | null;
      status: CohostStatus;
      created_at: Date;
      updated_at: Date;
      actor: string | null;
      at: Date | null;
      total: number;
      comments: {
        id: string;
        author_id: string;
        author_name: string;
        body: string;
        created_at: string;
      }[];
      hosts: unknown;
    }>(
      `SELECT r.id::text AS id, r.meetup_member_id, r.member_name, r.note,
              r.decision_note, r.status, r.created_at, r.updated_at,
              a.actor, a.at,
              (SELECT count(*)::int FROM cohost_comments c
                WHERE c.request_id = r.id) AS total,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', n.id::text, 'author_id', n.author_id,
                         'author_name', n.author_name, 'body', n.body,
                         'created_at', n.created_at) ORDER BY n.id)
                  FROM (SELECT * FROM cohost_comments c
                         WHERE c.request_id = r.id
                         ORDER BY c.id DESC LIMIT $2) n), '[]') AS comments,
              s.hosts
         FROM cohost_requests r
         LEFT JOIN LATERAL (${answerSql('r.id')}) a ON r.decision_note IS NOT NULL
         LEFT JOIN event_audit_state st ON st.meetup_event_id = r.meetup_event_id
         LEFT JOIN event_snapshots s ON s.id = st.latest_snapshot_id
        WHERE r.id = ANY($1::bigint[])`,
      [ids, COMMENTS_SHOWN],
    );
    return new Map(
      rows.map((r) => [
        r.id,
        {
          request: {
            meetupMemberId: r.meetup_member_id,
            memberName: r.member_name,
            note: r.note,
            decisionNote: r.decision_note,
            status: r.status,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          },
          comments: r.comments.map((c) => ({
            id: c.id,
            authorId: c.author_id,
            authorName: c.author_name,
            body: c.body,
            createdAt: new Date(c.created_at),
          })),
          olderComments: r.total - r.comments.length,
          answer:
            r.actor === null || r.at === null
              ? undefined
              : { by: r.actor, at: r.at },
          hosts: parseHosts(r.hosts),
        },
      ]),
    );
  }

  /** How many coming events are open to a co-host, by isOpen. Three reads. */
  async lookingForCohost(now: Date): Promise<number> {
    const { rows } = await this.pool.query<EventColumns>(
      `SELECT st.meetup_event_id AS event_id, s.title, s.start_at,
              s.status AS event_status, false AS event_deleted, s.hosts
         FROM event_audit_state st
         JOIN event_snapshots s ON s.id = st.latest_snapshot_id
        WHERE st.deleted_at IS NULL AND s.start_at > $1`,
      [now],
    );
    const events = rows.map(toEvent).filter((e) => e !== undefined);
    const ids = events.map((e) => e.id);
    const [openings, requests] = await Promise.all([
      this.cohosts.openings(ids),
      this.pool.query<SpotRequest>(
        `SELECT meetup_event_id AS "eventId", meetup_member_id AS "meetupMemberId",
                status
           FROM cohost_requests WHERE meetup_event_id = ANY($1::text[])`,
        [ids],
      ),
    ]);
    return events.filter((e) =>
      isOpen(e, openings.get(e.id), requests.rows, now),
    ).length;
  }

  /** Rejects before the snapshot's first full pull: everyone would read as new. */
  async steps({
    eventIds,
    memberIds,
  }: NotTherePairs = NO_PAIRS): Promise<StepCounts> {
    const { rows } = await this.pool.query<{
      as_of: Date | null;
      ready: boolean;
      groups: {
        attended: number;
        quiz_passed: boolean;
        is_host: boolean;
        feedback: FeedbackStep;
        people: number;
      }[];
    }>(STEPS_SQL, [eventIds, memberIds]);
    const [{ as_of: asOf, ready, groups }] = rows;
    if (!ready || asOf === null) {
      throw new Error('the event snapshot is not ready');
    }
    return {
      asOf,
      groups: groups.map((g) => ({
        attended: g.attended,
        quizPassed: g.quiz_passed,
        isHost: g.is_host,
        feedback: g.feedback,
        people: g.people,
      })),
    };
  }
}
