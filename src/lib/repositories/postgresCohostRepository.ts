import pg from 'pg';

import { COHOST_TEXT_MAX, MAX_WAITING } from '../hostingPath/cohostRules.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  MEMBER_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureEventRequestSchema } from './postgresEventRequestRepository.js';

const REQUEST_ID = /^[1-9][0-9]{0,17}$/;
const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
// Meetup ids are numeric, but older recurring events have letters too.
const EVENT_ID_SQL = `'^[A-Za-z0-9]{1,40}$'`;

const NAME_MAX = 100;
const FAILURE_MAX = 1000;

export type CohostStatus =
  | 'pending'
  | 'accepting'
  | 'accepted'
  | 'needs_hand'
  | 'declined'
  | 'withdrawn'
  | 'lapsed'
  | 'removing'
  | 'stepped_down'
  | 'removed';

/** How many co-hosts an event is open to. `version` 0: no host has changed it here yet. */
export interface Opening {
  eventId: string;
  spots: number;
  version: number;
}

/** An event right before the site first tried to change its hosts. */
export interface HostBaseline {
  hostIds: string[];
  title: string;
  /** LiveEvent.rsvp, to compare. */
  rsvp: string;
  /** The site's last host change on the event before this, set by the store. */
  lastChange?: string;
}

export interface CohostRequest {
  id: string;
  eventId: string;
  meetupMemberId: string;
  memberName: string;
  note: string | null;
  status: CohostStatus;
  decisionNote: string | null;
  /** Meetup id of the host who answered. */
  decidedBy: string | null;
  failure: string | null;
  /** Saved before the first write, kept until the change is known to be right. */
  baseline: HostBaseline | null;
  /**
   * Set once a step-down or removal starts, and never cleared: whatever
   * happens next, nobody may put them back with this request.
   */
  leaving: 'stepped_down' | 'removed' | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CohostComment {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: Date;
}

/** A host's yes or no to a request: who and when. */
export interface CohostAnswer {
  by: string;
  at: Date;
}

/** A change to an event's hosts on Meetup that this site made. */
export interface SiteHostChange {
  eventId: string;
  memberId: string;
  action: 'add' | 'remove';
  at: Date;
}

const STATUSES_SQL = `('pending', 'accepting', 'accepted', 'needs_hand', 'declined',
                'withdrawn', 'lapsed', 'removing', 'stepped_down', 'removed')`;
/** A member's request for an event is live in these: at most one at a time. */
const LIVE_SQL = `('pending', 'accepting', 'accepted', 'needs_hand', 'removing')`;
const WRITE_SLOT_INDEX = 'cohost_requests_write_slot_idx';

/**
 * Idempotent; runs under the dashboard schema lock. `cohost_requests` is one
 * row per request, its current state; `cohost_request_events` is the
 * append-only history of every change. The two partial unique indexes carry
 * rules: one live request per member and event, and one request per event
 * being written to Meetup. `cohost_openings.opened_at` is when the event
 * last went from closed to open. The daily post claims its day in
 * `cohost_posts` and its events in `cohost_posted_events`;
 * `cohost_posts.settled_at` is when that post was confirmed, or leadership
 * was told that it was not.
 */
export const COHOST_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cohost_openings (
  meetup_event_id TEXT PRIMARY KEY CHECK (meetup_event_id ~ ${EVENT_ID_SQL}),
  spots           INTEGER NOT NULL CHECK (spots BETWEEN 0 AND 4),
  version         INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by      TEXT NOT NULL CHECK (updated_by ~ ${MEETUP_ID_SQL}),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at       TIMESTAMPTZ
);
DO $do$
BEGIN
  -- Openings made before this column: the last change is the best date there
  -- is. Checked first, so later starts take no lock.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('cohost_openings') AND attname = 'opened_at'
       AND NOT attisdropped
  ) THEN
    ALTER TABLE cohost_openings ADD COLUMN opened_at TIMESTAMPTZ;
    UPDATE cohost_openings SET opened_at = updated_at WHERE spots > 0;
  END IF;
END
$do$;
CREATE TABLE IF NOT EXISTS cohost_posts (
  day        DATE PRIMARY KEY,
  seen_until TIMESTAMPTZ NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ
);
DO $do$
BEGIN
  -- Days from before this column are over: nobody is alerted about them.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('cohost_posts') AND attname = 'settled_at'
       AND NOT attisdropped
  ) THEN
    ALTER TABLE cohost_posts ADD COLUMN settled_at TIMESTAMPTZ;
    UPDATE cohost_posts SET settled_at = at;
  END IF;
END
$do$;
CREATE TABLE IF NOT EXISTS cohost_posted_events (
  meetup_event_id TEXT PRIMARY KEY CHECK (meetup_event_id ~ ${EVENT_ID_SQL}),
  at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cohost_requests (
  id               BIGSERIAL PRIMARY KEY,
  meetup_event_id  TEXT NOT NULL CHECK (meetup_event_id ~ ${EVENT_ID_SQL}),
  meetup_member_id TEXT NOT NULL CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  member_name      TEXT NOT NULL CHECK (length(member_name) BETWEEN 1 AND ${NAME_MAX}),
  note             TEXT CHECK (length(note) BETWEEN 1 AND ${COHOST_TEXT_MAX}),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ${STATUSES_SQL}),
  decision_note    TEXT CHECK (length(decision_note) BETWEEN 1 AND ${COHOST_TEXT_MAX}),
  decided_by       TEXT CHECK (decided_by ~ ${MEETUP_ID_SQL}),
  failure          TEXT CHECK (length(failure) BETWEEN 1 AND ${FAILURE_MAX}),
  baseline         JSONB,
  leaving          TEXT CHECK (leaving IN ('stepped_down', 'removed')),
  reminded_at      TIMESTAMPTZ,
  version          INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ${WRITE_SLOT_INDEX}
  ON cohost_requests (meetup_event_id) WHERE status IN ('accepting', 'removing');
CREATE UNIQUE INDEX IF NOT EXISTS cohost_requests_live_idx
  ON cohost_requests (meetup_event_id, meetup_member_id) WHERE status IN ${LIVE_SQL};
CREATE INDEX IF NOT EXISTS cohost_requests_member_idx
  ON cohost_requests (meetup_member_id, id DESC);
CREATE TABLE IF NOT EXISTS cohost_comments (
  id          BIGSERIAL PRIMARY KEY,
  request_id  BIGINT NOT NULL REFERENCES cohost_requests (id),
  author_id   TEXT NOT NULL CHECK (author_id ~ ${MEETUP_ID_SQL}),
  author_name TEXT NOT NULL CHECK (length(author_name) BETWEEN 1 AND ${NAME_MAX}),
  body        TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND ${COHOST_TEXT_MAX}),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cohost_comments_request_idx
  ON cohost_comments (request_id, id);
CREATE TABLE IF NOT EXISTS cohost_request_events (
  id         BIGSERIAL PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES cohost_requests (id),
  status     TEXT NOT NULL CHECK (status IN ${STATUSES_SQL}),
  actor      TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 40),
  detail     TEXT CHECK (length(detail) <= ${FAILURE_MAX}),
  version    INTEGER NOT NULL CHECK (version >= 1),
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cohost_host_changes (
  id               BIGSERIAL PRIMARY KEY,
  meetup_event_id  TEXT NOT NULL CHECK (meetup_event_id ~ ${EVENT_ID_SQL}),
  meetup_member_id TEXT NOT NULL CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  action           TEXT NOT NULL CHECK (action IN ('add', 'remove')),
  at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cohost_host_changes_event_idx
  ON cohost_host_changes (meetup_event_id, at);
CREATE OR REPLACE FUNCTION cohost_request_events_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'cohost_request_events is append-only'; END $fn$;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = 'cohost_request_events_append_only'
       AND c.relname = 'cohost_request_events'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER cohost_request_events_append_only
      BEFORE UPDATE OR DELETE ON cohost_request_events
      FOR EACH ROW EXECUTE FUNCTION cohost_request_events_append_only();
  END IF;
END
$do$;
DO $do$
DECLARE t TEXT;
BEGIN
  -- Tables made before 'lapsed' existed; checked first, so later starts take no lock.
  -- The CASE keeps the server from reading checks of tables in other schemas.
  FOREACH t IN ARRAY ARRAY['cohost_requests', 'cohost_request_events'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conrelid = to_regclass(t) AND conname = t || '_status_check'
         AND CASE WHEN conrelid = to_regclass(t)
           THEN pg_get_constraintdef(oid) LIKE '%lapsed%' ELSE false END
    ) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', t, t || '_status_check');
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (status IN ${STATUSES_SQL.replaceAll("'", "''")})',
                     t, t || '_status_check');
    END IF;
  END LOOP;
  -- Tables made before these columns existed; checked first for the same reason.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('cohost_requests') AND attname = 'baseline'
       AND NOT attisdropped
  ) THEN
    ALTER TABLE cohost_requests ADD COLUMN baseline JSONB;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('cohost_requests') AND attname = 'leaving'
       AND NOT attisdropped
  ) THEN
    ALTER TABLE cohost_requests
      ADD COLUMN leaving TEXT CHECK (leaving IN ('stepped_down', 'removed'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('cohost_requests') AND attname = 'reminded_at'
       AND NOT attisdropped
  ) THEN
    ALTER TABLE cohost_requests ADD COLUMN reminded_at TIMESTAMPTZ;
  END IF;
END
$do$;
`;

/** When the create form's request opened this event: once published. NULL when it did not. */
const formOpenedAt = (eventId: string) => `(
  SELECT e.at FROM event_requests r
    JOIN event_request_events e
      ON e.request_id = r.id AND e.action IN ('published', 'resolve')
   WHERE r.meetup_event_id = ${eventId} AND r.status = 'published'
     AND r.cohost_spots > 0
   ORDER BY r.id DESC, e.id DESC LIMIT 1)`;

/** COHOST_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureCohostSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'co-host schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(COHOST_SCHEMA_SQL);
    },
    options,
  );
}

interface Row {
  id: string;
  meetup_event_id: string;
  meetup_member_id: string;
  member_name: string;
  note: string | null;
  status: CohostStatus;
  decision_note: string | null;
  decided_by: string | null;
  failure: string | null;
  baseline: HostBaseline | null;
  leaving: CohostRequest['leaving'];
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toRequest = (r: Row): CohostRequest => ({
  id: String(r.id),
  eventId: r.meetup_event_id,
  meetupMemberId: r.meetup_member_id,
  memberName: r.member_name,
  note: r.note,
  status: r.status,
  decisionNote: r.decision_note,
  decidedBy: r.decided_by,
  failure: r.failure,
  baseline: r.baseline,
  leaving: r.leaving,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * The answer a request's decision note belongs to, from the history: the
 * "no", or the first try to accept since the request last waited. A Retry by
 * someone else keeps the note, so it is not the answer. `id` is SQL.
 */
export const answerSql = (id: '$1' | 'r.id') =>
  `SELECT actor, at FROM cohost_request_events
    WHERE request_id = ${id}
      AND (status = 'declined' OR (status = 'accepting' AND id > (
        SELECT COALESCE(max(id), 0) FROM cohost_request_events
         WHERE request_id = ${id} AND status = 'pending')))
    ORDER BY status = 'declined' DESC, id LIMIT 1`;

const nameOf = (name: string) =>
  Array.from(name.trim() || 'Member')
    .slice(0, NAME_MAX)
    .join('');

async function history(
  client: pg.PoolClient,
  row: Row,
  actor: string,
): Promise<void> {
  await client.query(
    `INSERT INTO cohost_request_events (request_id, status, actor, detail, version)
     VALUES ($1, $2, $3, $4, $5)`,
    [row.id, row.status, actor, row.failure, row.version],
  );
}

export type VolunteerOutcome =
  | { code: 'created'; request: CohostRequest }
  | { code: 'already' | 'too-many' | 'declined-before' };

/** Shown to the hosts of the copy. */
const MOVED_UNFINISHED =
  'The event was recreated on Meetup while its hosts were changing, so the new event may not have the right ones.';

/** This server's clock and the database's may differ this much. */
const CLOCK_SLACK_MS = 60 * 1000;

/** Which state each end of a write may follow. */
const FINISH_FROM: Record<
  'accepted' | 'needs_hand' | 'stepped_down' | 'removed' | 'pending',
  CohostStatus[]
> = {
  // From 'removing': the removal failed, and they are still a co-host.
  accepted: ['accepting', 'removing'],
  // From 'removing': it failed for one that needed a hand already.
  needs_hand: ['accepting', 'removing'],
  pending: ['accepting'],
  stepped_down: ['removing'],
  removed: ['removing'],
};

/**
 * Co-host openings, requests, comments and the host changes the site made,
 * on the dashboard pool. Every state change is one transaction: the row's
 * compare-and-set update and its history row.
 */
export class PostgresCohostRepository {
  private static singleton: Promise<PostgresCohostRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresCohostRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        // openings() reads event_requests.
        await ensureEventRequestSchema(pool);
        await ensureCohostSchema(pool);
        return new PostgresCohostRepository(pool);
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

  private change(
    label: string,
    actor: string,
    sql: string,
    values: unknown[],
  ): Promise<CohostRequest | undefined> {
    return inDashboardTransaction(this.pool, label, async (client) => {
      const { rows } = await client.query<Row>(sql, values);
      if (rows[0] === undefined) {
        return undefined;
      }
      await history(client, rows[0], actor);
      return toRequest(rows[0]);
    });
  }

  /**
   * Each event's opening: what a host last chose here, else what the create
   * form asked for once that request is published (version 0). An event with
   * neither is absent. Nothing has to run at publish time.
   */
  async openings(eventIds: string[]): Promise<Map<string, Opening>> {
    if (eventIds.length === 0) {
      return new Map();
    }
    const { rows } = await this.pool.query<{
      event_id: string;
      spots: number;
      version: number;
    }>(
      `SELECT e.event_id, COALESCE(o.spots, r.cohost_spots) AS spots,
              COALESCE(o.version, 0) AS version
         FROM unnest($1::text[]) AS e (event_id)
         LEFT JOIN cohost_openings o ON o.meetup_event_id = e.event_id
         LEFT JOIN LATERAL (
           SELECT cohost_spots FROM event_requests
            WHERE meetup_event_id = e.event_id AND status = 'published'
            ORDER BY id DESC LIMIT 1
         ) r ON true
        WHERE COALESCE(o.spots, r.cohost_spots) IS NOT NULL`,
      [eventIds],
    );
    return new Map(
      rows.map((r) => [
        r.event_id,
        { eventId: r.event_id, spots: r.spots, version: r.version },
      ]),
    );
  }

  /** 'stale' when someone changed it since `seenVersion` (0: never set here). */
  async setOpening(
    eventId: string,
    spots: number,
    seenVersion: number,
    actor: string,
  ): Promise<'saved' | 'stale'> {
    const { rowCount } =
      seenVersion === 0
        ? await this.pool.query(
            `INSERT INTO cohost_openings
               (meetup_event_id, spots, updated_by, opened_at)
             VALUES ($1, $2::int, $3, CASE WHEN $2::int > 0
                     THEN COALESCE(${formOpenedAt('$1')}, now()) END)
             ON CONFLICT (meetup_event_id) DO NOTHING`,
            [eventId, spots, actor],
          )
        : await this.pool.query(
            `UPDATE cohost_openings
                SET spots = $2::int, updated_by = $3, version = version + 1,
                    updated_at = now(),
                    opened_at = CASE WHEN spots = 0 AND $2::int > 0
                                     THEN now() ELSE opened_at END
              WHERE meetup_event_id = $1 AND version = $4`,
            [eventId, spots, actor, seenVersion],
          );
    return rowCount === 1 ? 'saved' : 'stale';
  }

  /** Events opened after `after`, up to `until`, still open and never in a daily post. */
  async openedBetween(after: Date, until: Date): Promise<string[]> {
    const { rows } = await this.pool.query<{ event_id: string }>(
      `SELECT event_id FROM (
         SELECT meetup_event_id AS event_id, opened_at
           FROM cohost_openings WHERE spots > 0
         UNION ALL
         SELECT ids.event_id, ${formOpenedAt('ids.event_id')}
           FROM (SELECT DISTINCT meetup_event_id AS event_id
                   FROM event_requests
                  WHERE status = 'published' AND cohost_spots > 0
                    AND meetup_event_id IS NOT NULL
                    AND updated_at > $1) ids
          WHERE NOT EXISTS (SELECT 1 FROM cohost_openings o
                             WHERE o.meetup_event_id = ids.event_id)
       ) opened
        WHERE opened_at > $1 AND opened_at <= $2
          AND NOT EXISTS (SELECT 1 FROM cohost_posted_events p
                           WHERE p.meetup_event_id = opened.event_id)
        ORDER BY opened_at, event_id`,
      [after, until],
    );
    return rows.map((r) => r.event_id);
  }

  /** The last day claimPost took (or startLooking kept), and up to when it looked. */
  async lastPost(): Promise<{ day: string; seenUntil: Date } | undefined> {
    const { rows } = await this.pool.query<{ day: string; seen_until: Date }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, seen_until
         FROM cohost_posts ORDER BY cohost_posts.day DESC LIMIT 1`,
    );
    return rows[0] === undefined
      ? undefined
      : { day: rows[0].day, seenUntil: rows[0].seen_until };
  }

  /**
   * Keeps where the first post ever starts looking, as a settled day before
   * it, so that failing ticks do not move that point. Only while there is no
   * day at all.
   */
  async startLooking(day: string, seenUntil: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO cohost_posts (day, seen_until, settled_at)
       SELECT $1::date, $2::timestamptz, now()
        WHERE NOT EXISTS (SELECT 1 FROM cohost_posts)
       ON CONFLICT DO NOTHING`,
      [day, seenUntil],
    );
  }

  /** Days claimed by `before`, with events, whose post nobody has settled; oldest first. */
  async unsettledPosts(before: Date): Promise<string[]> {
    const { rows } = await this.pool.query<{ day: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day FROM cohost_posts
        WHERE settled_at IS NULL AND at <= $1 ORDER BY cohost_posts.day`,
      [before],
    );
    return rows.map((r) => r.day);
  }

  /** The day's post was confirmed, or leadership was told that it was not. */
  async settlePost(day: string): Promise<void> {
    await this.pool.query(
      `UPDATE cohost_posts SET settled_at = now()
        WHERE day = $1 AND settled_at IS NULL`,
      [day],
    );
  }

  /**
   * Takes a day (YYYY-MM-DD) and these events for its post, before it is
   * sent. Resolves to the events to post: none when the day was taken, and
   * never one that was in an earlier post. With events, the day stays
   * unsettled until settlePost.
   */
  async claimPost(
    day: string,
    seenUntil: Date,
    eventIds: string[],
  ): Promise<string[]> {
    return inDashboardTransaction(
      this.pool,
      'co-host daily post claim',
      async (client) => {
        const { rowCount } = await client.query(
          `INSERT INTO cohost_posts (day, seen_until) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [day, seenUntil],
        );
        if (rowCount !== 1) {
          return [];
        }
        const { rows } = await client.query<{ meetup_event_id: string }>(
          `INSERT INTO cohost_posted_events (meetup_event_id)
           SELECT DISTINCT unnest($1::text[])
           ON CONFLICT DO NOTHING RETURNING meetup_event_id`,
          [eventIds],
        );
        if (rows.length === 0) {
          await client.query(
            'UPDATE cohost_posts SET settled_at = now() WHERE day = $1',
            [day],
          );
        }
        return rows.map((r) => r.meetup_event_id);
      },
    );
  }

  /**
   * A new request, under a per-member lock so the count of MAX_WAITING
   * holds. `lapsedIds` are the member's requests that closed on their own
   * (closedForGood): still 'pending' here, so they are closed first. They
   * stay closed even if their event moves to a later day.
   */
  async volunteer(input: {
    eventId: string;
    memberId: string;
    memberName: string;
    note: string | null;
    lapsedIds?: string[];
  }): Promise<VolunteerOutcome> {
    return inDashboardTransaction(
      this.pool,
      'co-host volunteer',
      async (client): Promise<VolunteerOutcome> => {
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
          MEMBER_LOCK_CLASS,
          `cohost:${input.memberId}`,
        ]);
        const closed = await client.query<Row>(
          `UPDATE cohost_requests
              SET status = 'lapsed', version = version + 1, updated_at = now()
            WHERE meetup_member_id = $1 AND id = ANY($2::bigint[])
              AND status = 'pending'
            RETURNING *`,
          [
            input.memberId,
            (input.lapsedIds ?? []).filter((id) => REQUEST_ID.test(id)),
          ],
        );
        for (const row of closed.rows) {
          // eslint-disable-next-line no-await-in-loop -- one connection, at most a few
          await history(client, row, 'system');
        }
        const { rows } = await client.query<{
          live: boolean;
          declined: boolean;
          waiting: number;
        }>(
          `SELECT COALESCE(bool_or(meetup_event_id = $2 AND status IN ${LIVE_SQL}), false) AS live,
                  COALESCE(bool_or(meetup_event_id = $2 AND status = 'declined'), false) AS declined,
                  count(*) FILTER (WHERE status = 'pending')::int AS waiting
             FROM cohost_requests WHERE meetup_member_id = $1`,
          [input.memberId, input.eventId],
        );
        const [now] = rows;
        if (now.live) {
          return { code: 'already' };
        }
        if (now.declined) {
          return { code: 'declined-before' };
        }
        if (now.waiting >= MAX_WAITING) {
          return { code: 'too-many' };
        }
        const made = await client.query<Row>(
          `INSERT INTO cohost_requests
             (meetup_event_id, meetup_member_id, member_name, note)
           VALUES ($1, $2, $3, $4) RETURNING *`,
          [input.eventId, input.memberId, nameOf(input.memberName), input.note],
        );
        await history(client, made.rows[0], input.memberId);
        return { code: 'created', request: toRequest(made.rows[0]) };
      },
    );
  }

  /** undefined for an unknown id or one that cannot be a request id. */
  async get(id: string): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    const { rows } = await this.pool.query<Row>(
      'SELECT * FROM cohost_requests WHERE id = $1',
      [id],
    );
    return rows[0] === undefined ? undefined : toRequest(rows[0]);
  }

  /** A member's own requests, newest first. */
  async forMember(memberId: string): Promise<CohostRequest[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM cohost_requests WHERE meetup_member_id = $1
        ORDER BY id DESC`,
      [memberId],
    );
    return rows.map(toRequest);
  }

  /** Every request for these events, oldest first. */
  async forEvents(eventIds: string[]): Promise<CohostRequest[]> {
    if (eventIds.length === 0) {
      return [];
    }
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM cohost_requests WHERE meetup_event_id = ANY($1::text[])
        ORDER BY id`,
      [eventIds],
    );
    return rows.map(toRequest);
  }

  /** Waiting requests made after `after`, up to `until`, with no reminder yet, oldest first. */
  async unanswered(after: Date, until: Date): Promise<CohostRequest[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM cohost_requests
        WHERE status = 'pending' AND reminded_at IS NULL
          AND created_at > $1 AND created_at <= $2
        ORDER BY id`,
      [after, until],
    );
    return rows.map(toRequest);
  }

  /**
   * Takes a request's one reminder, before it is sent. False when it was
   * taken, answered, or moved to another event. Not a new version: a page
   * someone has open still works.
   */
  async claimReminder(id: string, eventId: string, at: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE cohost_requests SET reminded_at = $3
        WHERE id = $1 AND meetup_event_id = $2
          AND status = 'pending' AND reminded_at IS NULL`,
      [id, eventId, at],
    );
    return rowCount === 1;
  }

  /**
   * A waiting request that closed on its own -> lapsed, so it stays closed:
   * undefined when it was answered, closed, or moved to another event
   * meanwhile.
   */
  async closeUnanswered(
    id: string,
    seenVersion: number,
  ): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    return this.change(
      'co-host request close unanswered',
      'system',
      `UPDATE cohost_requests
          SET status = 'lapsed', version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $2 AND status = 'pending'
        RETURNING *`,
      [id, seenVersion],
    );
  }

  /**
   * To declined or withdrawn; undefined when it moved on. From `needs_hand`
   * only once Meetup is known not to list them (closeUnfinished), and never
   * for someone on their way out: that ends with finish.
   */
  async close(
    id: string,
    seenVersion: number,
    to: 'declined' | 'withdrawn',
    actor: string,
    note: string | null,
    from: 'pending' | 'needs_hand' = 'pending',
  ): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    return this.change(
      'co-host request close',
      actor,
      `UPDATE cohost_requests
          SET status = $3, decision_note = $4, failure = NULL, baseline = NULL,
              decided_by = CASE WHEN $3 = 'declined' THEN $5 END,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $2 AND status = $6
          AND (status = 'pending' OR leaving IS NULL)
        RETURNING *`,
      [id, seenVersion, to, note, actor, from],
    );
  }

  /** needs_hand -> accepted, because a host says the event is right as it is. Not for someone on their way out. */
  async acceptAsIs(
    id: string,
    seenVersion: number,
    actor: string,
  ): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    return this.change(
      'co-host request accept as is',
      actor,
      `UPDATE cohost_requests
          SET status = 'accepted', failure = NULL, baseline = NULL,
              decided_by = $3, version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $2 AND status = 'needs_hand'
          AND leaving IS NULL
        RETURNING *`,
      [id, seenVersion, actor],
    );
  }

  /**
   * Requests someone said yes to that are not finished: they need a hand, or
   * their process died (last changed before `stuckBefore`). Not those on
   * their way out. Newest first.
   */
  async unfinished(stuckBefore: Date): Promise<CohostRequest[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM cohost_requests
        WHERE leaving IS NULL
          AND (status = 'needs_hand' OR (status = 'accepting' AND updated_at < $1))
        ORDER BY id DESC`,
      [stuckBefore],
    );
    return rows.map(toRequest);
  }

  /**
   * An unfinished request -> accepted, because Meetup lists them now. The
   * host who said yes stays the one who decided. undefined when it moved on,
   * or while another change to the event's hosts is running.
   */
  async acceptListed(
    id: string,
    seenVersion: number,
    stuckBefore: Date,
  ): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    return this.change(
      'co-host request accept listed',
      'system',
      `UPDATE cohost_requests r
          SET status = 'accepted', failure = NULL, baseline = NULL,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $2 AND leaving IS NULL
          AND (status = 'needs_hand' OR (status = 'accepting' AND updated_at < $3))
          AND NOT EXISTS (
            SELECT 1 FROM cohost_requests o
             WHERE o.meetup_event_id = r.meetup_event_id AND o.id <> r.id
               AND o.status IN ('accepting', 'removing') AND o.updated_at >= $3)
        RETURNING *`,
      [id, seenVersion, stuckBefore],
    );
  }

  /**
   * Keeps what the event was, for a claim that still owns the row. False when
   * it does not (the event was recreated, say): then nothing may be sent.
   * A new one also notes the last host change the site made before it.
   */
  async saveBaseline(
    id: string,
    version: number,
    baseline: HostBaseline,
  ): Promise<boolean> {
    if (!REQUEST_ID.test(id)) {
      return false;
    }
    const { rowCount } = await this.pool.query(
      `UPDATE cohost_requests r
          SET baseline = jsonb_build_object('lastChange', (
                SELECT COALESCE(max(c.id), 0)::text FROM cohost_host_changes c
                 WHERE c.meetup_event_id = r.meetup_event_id)) || $3::jsonb
        WHERE id = $1 AND version = $2 AND status IN ('accepting', 'removing')`,
      [id, version, JSON.stringify(baseline)],
    );
    return rowCount === 1;
  }

  /**
   * Takes the event's one write slot; 'busy' when another request of the
   * event holds it, 'stale' when this one moved on. A claim last changed
   * before `stuckBefore` (its process died) may be taken again; removing may
   * also take over an accept that died. Removing notes how they are `leaving`,
   * and after that they can't be accepted; stepping down themselves stays.
   */
  async claim(
    id: string,
    seenVersion: number,
    to: 'accepting' | 'removing',
    actor: string,
    stuckBefore: Date,
    leaving: CohostRequest['leaving'] = null,
  ): Promise<CohostRequest | 'busy' | 'stale'> {
    if (!REQUEST_ID.test(id)) {
      return 'stale';
    }
    try {
      return (
        (await this.change(
          'co-host request claim',
          actor,
          `UPDATE cohost_requests
              SET status = $3, failure = NULL,
                  decided_by = CASE WHEN $3 = 'accepting' THEN $4 ELSE decided_by END,
                  leaving = CASE WHEN leaving = 'stepped_down' THEN leaving ELSE $8 END,
                  version = version + 1, updated_at = now()
            WHERE id = $1 AND version = $2
              AND ($3 = 'removing' OR leaving IS NULL)
              AND (status = ANY($5::text[]) OR (status = ANY($7::text[]) AND updated_at < $6))
            RETURNING *`,
          [
            id,
            seenVersion,
            to,
            actor,
            to === 'accepting'
              ? ['pending', 'needs_hand']
              : ['accepted', 'needs_hand'],
            stuckBefore,
            to === 'accepting' ? ['accepting'] : ['accepting', 'removing'],
            leaving,
          ],
        )) ?? 'stale'
      );
    } catch (error: unknown) {
      const { code, constraint } = (error ?? {}) as {
        code?: string;
        constraint?: string;
      };
      if (code === '23505' && constraint === WRITE_SLOT_INDEX) {
        return 'busy';
      }
      throw error;
    }
  }

  /**
   * Ends a claim, only by the one that still owns the row (`version`);
   * undefined when it moved on. Without a `note` the decision note stays.
   * The baseline stays only with a `failure`: then it is still needed.
   */
  async finish(
    id: string,
    version: number,
    to: 'accepted' | 'needs_hand' | 'stepped_down' | 'removed' | 'pending',
    extra: { failure?: string; note?: string | null },
  ): Promise<CohostRequest | undefined> {
    if (!REQUEST_ID.test(id)) {
      return undefined;
    }
    const failure =
      extra.failure === undefined
        ? null
        : Array.from(extra.failure).slice(0, FAILURE_MAX).join('') || null;
    return this.change(
      'co-host request finish',
      'system',
      `UPDATE cohost_requests
          SET status = $3, failure = $4,
              baseline = CASE WHEN $4::text IS NULL THEN NULL ELSE baseline END,
              decision_note = CASE WHEN $5 THEN $6 ELSE decision_note END,
              decided_by = CASE WHEN $3 = 'pending' THEN NULL ELSE decided_by END,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $2 AND status = ANY($7::text[])
        RETURNING *`,
      [
        id,
        version,
        to,
        failure,
        extra.note !== undefined,
        extra.note ?? null,
        FINISH_FROM[to],
      ],
    );
  }

  /**
   * For an event that was recreated on Meetup under a new id: its opening,
   * every live request and every "no" move to the copy, and the old event
   * closes. One transaction; running it again changes nothing.
   *
   * Each request gets a new version, so a change in progress on the old event
   * cannot finish on the copy. That one needs a hand on the copy, and so does
   * a co-host who is not among the copy's `hostIds`: nobody is accepted
   * without being a host of the new event.
   *
   * Resolves to the names of co-hosts whose removal finished after the copy
   * read its hosts (`hostsReadAt`): it still lists them, with no request.
   */
  async moveEvent(
    fromEventId: string,
    toEventId: string,
    actor: string,
    hostIds: string[],
    hostsReadAt: Date,
  ): Promise<string[]> {
    return inDashboardTransaction(
      this.pool,
      'co-host event move',
      async (client) => {
        const { rows } = await client.query<{ spots: number }>(
          `SELECT COALESCE(
                    (SELECT spots FROM cohost_openings WHERE meetup_event_id = $1),
                    (SELECT cohost_spots FROM event_requests
                      WHERE meetup_event_id = $1 AND status = 'published'
                      ORDER BY id DESC LIMIT 1),
                    0) AS spots`,
          [fromEventId],
        );
        if (rows[0].spots > 0) {
          await client.query(
            `INSERT INTO cohost_openings
               (meetup_event_id, spots, updated_by, opened_at)
             VALUES ($1, $2, $3, COALESCE(
               (SELECT opened_at FROM cohost_openings WHERE meetup_event_id = $4),
               ${formOpenedAt('$4')}))
             ON CONFLICT (meetup_event_id) DO NOTHING`,
            [toEventId, rows[0].spots, actor, fromEventId],
          );
          await client.query(
            `INSERT INTO cohost_openings (meetup_event_id, spots, updated_by)
             VALUES ($1, 0, $2)
             ON CONFLICT (meetup_event_id) DO UPDATE
               SET spots = 0, updated_by = $2, updated_at = now(),
                   version = cohost_openings.version + 1`,
            [fromEventId, actor],
          );
        }
        // To its readers it is the same event: posted once, not twice.
        await client.query(
          `INSERT INTO cohost_posted_events (meetup_event_id)
           SELECT $1::text WHERE EXISTS (
             SELECT 1 FROM cohost_posted_events WHERE meetup_event_id = $2)
           ON CONFLICT DO NOTHING`,
          [toEventId, fromEventId],
        );
        const unfinished = `(status IN ('accepting', 'removing')
                  OR (status = 'accepted' AND NOT meetup_member_id = ANY($3::text[])))`;
        const moved = await client.query<Row>(
          `UPDATE cohost_requests r
              SET meetup_event_id = $2, version = version + 1, updated_at = now(),
                  baseline = NULL,
                  status = CASE WHEN ${unfinished} THEN 'needs_hand' ELSE status END,
                  failure = CASE WHEN ${unfinished} THEN $4 ELSE failure END
            WHERE meetup_event_id = $1
              AND (status = 'declined' OR status IN ${LIVE_SQL})
              AND NOT EXISTS (
                SELECT 1 FROM cohost_requests o
                 WHERE o.meetup_event_id = $2 AND o.status IN ${LIVE_SQL}
                   AND o.meetup_member_id = r.meetup_member_id)
            RETURNING *`,
          [fromEventId, toEventId, hostIds, MOVED_UNFINISHED],
        );
        for (const row of moved.rows) {
          // eslint-disable-next-line no-await-in-loop -- one connection, a few rows
          await history(client, row, 'system');
        }
        // After the move: a removal that ended while it waited is seen too.
        const left = await client.query<{ member_name: string }>(
          `SELECT DISTINCT member_name FROM cohost_requests
            WHERE meetup_event_id = $1 AND status IN ('stepped_down', 'removed')
              AND meetup_member_id = ANY($2::text[]) AND updated_at >= $3
            ORDER BY member_name`,
          [
            fromEventId,
            hostIds,
            new Date(hostsReadAt.getTime() - CLOCK_SLACK_MS),
          ],
        );
        return left.rows.map((r) => r.member_name);
      },
    );
  }

  async addComment(
    requestId: string,
    authorId: string,
    authorName: string,
    body: string,
  ): Promise<CohostComment> {
    const { rows } = await this.pool.query<CommentRow>(
      `INSERT INTO cohost_comments (request_id, author_id, author_name, body)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [requestId, authorId, nameOf(authorName), body],
    );
    return toComment(rows[0]);
  }

  /** A request's thread, oldest first. */
  async comments(requestId: string): Promise<CohostComment[]> {
    const { rows } = await this.pool.query<CommentRow>(
      'SELECT * FROM cohost_comments WHERE request_id = $1 ORDER BY id',
      [requestId],
    );
    return rows.map(toComment);
  }

  /** See answerSql. undefined without an answer. */
  async answer(requestId: string): Promise<CohostAnswer | undefined> {
    const { rows } = await this.pool.query<{ actor: string; at: Date }>(
      answerSql('$1'),
      [requestId],
    );
    return rows[0] === undefined
      ? undefined
      : { by: rows[0].actor, at: rows[0].at };
  }

  /** Written before the site changes an event's hosts on Meetup; its id. */
  async recordHostChange(change: Omit<SiteHostChange, 'at'>): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO cohost_host_changes (meetup_event_id, meetup_member_id, action)
       VALUES ($1, $2, $3) RETURNING id`,
      [change.eventId, change.memberId, change.action],
    );
    return String(rows[0].id);
  }

  /** For one that was not sent after all: that record and no other. */
  async takeBackHostChange(id: string): Promise<void> {
    await this.pool.query('DELETE FROM cohost_host_changes WHERE id = $1', [
      id,
    ]);
  }

  /** The site's changes to an event's hosts after that one, oldest first. */
  async hostChangesAfter(
    eventId: string,
    changeId: string,
  ): Promise<SiteHostChange[]> {
    const { rows } = await this.pool.query<HostChangeRow>(
      `SELECT meetup_event_id, meetup_member_id, action, at
         FROM cohost_host_changes
        WHERE meetup_event_id = $1 AND id > $2 ORDER BY id`,
      [eventId, changeId],
    );
    return rows.map(toHostChange);
  }

  async hostChangesSince(
    eventIds: string[],
    since: Date,
  ): Promise<SiteHostChange[]> {
    const { rows } = await this.pool.query<HostChangeRow>(
      `SELECT meetup_event_id, meetup_member_id, action, at
         FROM cohost_host_changes
        WHERE meetup_event_id = ANY($1::text[]) AND at >= $2
        ORDER BY id`,
      [eventIds, since],
    );
    return rows.map(toHostChange);
  }
}

interface HostChangeRow {
  meetup_event_id: string;
  meetup_member_id: string;
  action: 'add' | 'remove';
  at: Date;
}

const toHostChange = (r: HostChangeRow): SiteHostChange => ({
  eventId: r.meetup_event_id,
  memberId: r.meetup_member_id,
  action: r.action,
  at: r.at,
});

interface CommentRow {
  id: string;
  author_id: string;
  author_name: string;
  body: string;
  created_at: Date;
}

const toComment = (r: CommentRow): CohostComment => ({
  id: String(r.id),
  authorId: r.author_id,
  authorName: r.author_name,
  body: r.body,
  createdAt: r.created_at,
});
