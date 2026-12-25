import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureCohostSchema } from './postgresCohostRepository.js';
import { ensureEventRequestSchema } from './postgresEventRequestRepository.js';

/** An event request that ended, and whose person was not told yet. */
export interface DecidedEvent {
  id: string;
  meetupMemberId: string;
  /** The Discord account it was asked with, if any. */
  discordUserId: string | null;
  title: string;
  outcome: 'published' | 'denied';
  denyReason: string | null;
  meetupEventId: string | null;
  eventUrl: string | null;
  /** The leader who approved, denied or resolved it: a Discord id. */
  decidedBy: string;
}

/**
 * A co-host request nobody has finished, or one that closed on its own
 * ('lapsed'), with when its event was last seen on Meetup.
 */
export interface OpenCohostRequest {
  id: string;
  eventId: string;
  meetupMemberId: string;
  status: 'pending' | 'accepting' | 'needs_hand' | 'lapsed';
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** Null until a check has seen the event coming up. */
  seen: { at: Date; title: string; startsAt: Date } | null;
}

export interface SeenEvent {
  requestId: string;
  title: string;
  startsAt: Date;
}

const TELLABLE_SQL = `('pending', 'accepting', 'needs_hand', 'lapsed')`;

/**
 * Idempotent; runs under the dashboard schema lock. `host_outcome_start` is
 * when this first ran: nothing that ended before it is ever told.
 * `host_outcomes_told` has one row per outcome someone was told of, taken
 * before the message goes out; a co-host request gets one in all, whatever
 * the outcome. `cohost_events_seen` is when each open
 * co-host request's event was last seen coming up, so an event that went
 * long ago is not news. No names and nothing anybody wrote but the title.
 */
export const HOST_OUTCOME_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS host_outcome_start (
  only_row   BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO host_outcome_start DEFAULT VALUES ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS host_outcomes_told (
  kind       TEXT NOT NULL CHECK (kind IN ('event', 'cohost')),
  request_id BIGINT NOT NULL,
  outcome    TEXT NOT NULL CHECK (outcome IN ('published', 'denied', 'lapsed', 'cancelled')),
  told_at    TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (kind, request_id, outcome)
);
CREATE UNIQUE INDEX IF NOT EXISTS host_outcomes_told_cohost_idx
  ON host_outcomes_told (request_id) WHERE kind = 'cohost';
CREATE TABLE IF NOT EXISTS cohost_events_seen (
  request_id BIGINT PRIMARY KEY REFERENCES cohost_requests (id),
  seen_at    TIMESTAMPTZ NOT NULL,
  title      TEXT NOT NULL,
  starts_at  TIMESTAMPTZ NOT NULL
);
`;

/** HOST_OUTCOME_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureHostOutcomeSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'host outcome schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(HOST_OUTCOME_SCHEMA_SQL);
    },
    options,
  );
}

/** What people were told about their requests to host, on the dashboard pool. */
export class PostgresHostOutcomeRepository {
  private static singleton: Promise<PostgresHostOutcomeRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresHostOutcomeRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        // It reads both kinds of request.
        await ensureEventRequestSchema(pool);
        await ensureCohostSchema(pool);
        await ensureHostOutcomeSchema(pool);
        return new PostgresHostOutcomeRepository(pool);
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

  async startedAt(): Promise<Date> {
    const { rows } = await this.pool.query<{ started_at: Date }>(
      'SELECT started_at FROM host_outcome_start',
    );
    return rows[0].started_at;
  }

  /**
   * Requests approved or denied after `after` (and after startedAt) that
   * nobody was told of, oldest first. By what the request is now, so one
   * approved, failed and then denied is only denied. Not one its own host
   * published: they saw it happen.
   */
  async decided(after: Date): Promise<DecidedEvent[]> {
    const { rows } = await this.pool.query<{
      id: string;
      meetup_member_id: string;
      discord_user_id: string | null;
      title: string;
      status: 'published' | 'denied';
      deny_reason: string | null;
      meetup_event_id: string | null;
      event_url: string | null;
      actor: string;
    }>(
      `SELECT r.id, r.meetup_member_id, r.discord_user_id, r.title, r.status,
              r.deny_reason, r.meetup_event_id, r.event_url, decision.actor
         FROM event_requests r
         JOIN LATERAL (
           SELECT at FROM event_request_events
            WHERE request_id = r.id AND action IN ('published', 'resolve', 'deny')
            ORDER BY id DESC LIMIT 1) ended ON true
         JOIN LATERAL (
           SELECT actor FROM event_request_events
            WHERE request_id = r.id AND action IN ('start_publishing', 'resolve', 'deny')
            ORDER BY id DESC LIMIT 1) decision ON true
        WHERE r.status IN ('published', 'denied')
          AND r.updated_at > $1
          AND ended.at > $1
          AND ended.at > (SELECT started_at FROM host_outcome_start)
          AND decision.actor <> r.meetup_member_id
          AND NOT EXISTS (
            SELECT 1 FROM host_outcomes_told t
             WHERE t.kind = 'event' AND t.request_id = r.id AND t.outcome = r.status)
        ORDER BY ended.at, r.id`,
      [after],
    );
    return rows.map((r) => ({
      id: String(r.id),
      meetupMemberId: r.meetup_member_id,
      discordUserId: r.discord_user_id,
      title: r.title,
      outcome: r.status,
      denyReason: r.deny_reason,
      meetupEventId: r.meetup_event_id,
      eventUrl: r.event_url,
      decidedBy: r.actor,
    }));
  }

  /** Takes the one message about this outcome; false when it was taken, or the request changed. */
  async claimEvent(
    id: string,
    outcome: DecidedEvent['outcome'],
    at: Date,
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO host_outcomes_told (kind, request_id, outcome, told_at)
       SELECT 'event', id, status, $3 FROM event_requests
        WHERE id = $1 AND status = $2
       ON CONFLICT DO NOTHING`,
      [id, outcome, at],
    );
    return rowCount === 1;
  }

  /**
   * Co-host requests whose person may still have something to hear, oldest
   * first: open ones, and those that closed on their own after `after` (and
   * after startedAt). The site also closes one when its person volunteers
   * for another event, before any check has seen it. Not those on their way
   * out, told already, or asked again for the same event.
   */
  async open(after: Date): Promise<OpenCohostRequest[]> {
    const { rows } = await this.pool.query<{
      id: string;
      meetup_event_id: string;
      meetup_member_id: string;
      status: OpenCohostRequest['status'];
      version: number;
      created_at: Date;
      updated_at: Date;
      seen_at: Date | null;
      title: string | null;
      starts_at: Date | null;
    }>(
      `SELECT r.id, r.meetup_event_id, r.meetup_member_id, r.status, r.version,
              r.created_at, r.updated_at, s.seen_at, s.title, s.starts_at
         FROM cohost_requests r
         LEFT JOIN cohost_events_seen s ON s.request_id = r.id
        WHERE r.status IN ${TELLABLE_SQL} AND r.leaving IS NULL
          AND (r.status <> 'lapsed' OR (
            r.updated_at > $1
            AND r.updated_at > (SELECT started_at FROM host_outcome_start)
            AND NOT EXISTS (
              SELECT 1 FROM cohost_requests o
               WHERE o.meetup_member_id = r.meetup_member_id
                 AND o.meetup_event_id = r.meetup_event_id AND o.id > r.id)))
          AND NOT EXISTS (
            SELECT 1 FROM host_outcomes_told t
             WHERE t.kind = 'cohost' AND t.request_id = r.id)
        ORDER BY r.id`,
      [after],
    );
    return rows.map((r) => ({
      id: String(r.id),
      eventId: r.meetup_event_id,
      meetupMemberId: r.meetup_member_id,
      status: r.status,
      version: r.version,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      seen:
        r.seen_at === null
          ? null
          : { at: r.seen_at, title: r.title, startsAt: r.starts_at },
    }));
  }

  /** These requests' events are coming up, as of `at`. */
  async markSeen(events: SeenEvent[], at: Date): Promise<void> {
    if (events.length === 0) {
      return;
    }
    await this.pool.query(
      `INSERT INTO cohost_events_seen (request_id, title, starts_at, seen_at)
       SELECT e.id, e.title, e.starts_at, $4
         FROM unnest($1::bigint[], $2::text[], $3::timestamptz[]) AS e (id, title, starts_at)
       ON CONFLICT (request_id) DO UPDATE
         SET title = EXCLUDED.title, starts_at = EXCLUDED.starts_at,
             seen_at = GREATEST(cohost_events_seen.seen_at, EXCLUDED.seen_at)`,
      [
        events.map((e) => e.requestId),
        events.map((e) => e.title),
        events.map((e) => e.startsAt),
        at,
      ],
    );
  }

  /**
   * Takes the one message about a co-host request; the request itself stays
   * as it is. False when one was taken, whatever it said, or the request
   * moved on.
   */
  async claimCohost(
    id: string,
    seenVersion: number,
    outcome: 'lapsed' | 'cancelled',
    at: Date,
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO host_outcomes_told (kind, request_id, outcome, told_at)
       SELECT 'cohost', id, $3, $4 FROM cohost_requests
        WHERE id = $1 AND version = $2 AND status IN ${TELLABLE_SQL} AND leaving IS NULL
       ON CONFLICT DO NOTHING`,
      [id, seenVersion, outcome, at],
    );
    return rowCount === 1;
  }
}
