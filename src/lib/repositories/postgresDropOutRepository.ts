import pg from 'pg';

import {
  DropOut,
  EventDropOuts,
  GoingMember,
  GoingRead,
  WATCH_BEFORE_START_MS,
  WatchState,
  compareGoing,
  lateDropOuts,
} from '../eventAudit/dropOuts.js';
import { CANCELLED_STATUSES } from '../eventAudit/types.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';
import { ensureEventAuditSchema } from './postgresEventAuditRepository.js';

const DAY_MS = 86_400_000;
/** Everything about an event is deleted this long after its start. */
export const DROP_OUT_RETENTION_DAYS = 365;
/** A going list still stored this long after the start (its last read never came) is deleted. */
export const GOING_LIST_RETENTION_DAYS = 1;

const EVENT_ID = /^[0-9]{1,20}$/;

/**
 * Idempotent; runs under the dashboard schema lock. Ids and times only.
 *
 * - event_rsvp_watch: one row per watched event; deleting it deletes the
 *   rest. `last_read_at` is the end of the last good read, longest_gap_s
 *   the longest time between two of them (rounded up).
 * - event_rsvp_going: the going list at that read. Deleted at the read
 *   after the start.
 * - event_drop_outs: who left it, between last_going_at and gone_by.
 */
export const DROP_OUT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS event_rsvp_watch (
  event_id      TEXT PRIMARY KEY CHECK (event_id ~ '^[0-9]{1,20}$'),
  start_at      TIMESTAMPTZ NOT NULL,
  first_read_at TIMESTAMPTZ NOT NULL,
  last_read_at  TIMESTAMPTZ NOT NULL,
  finished      BOOLEAN NOT NULL DEFAULT false,
  longest_gap_s INTEGER NOT NULL DEFAULT 0 CHECK (longest_gap_s >= 0)
);
CREATE INDEX IF NOT EXISTS event_rsvp_watch_start_idx ON event_rsvp_watch (start_at);
CREATE TABLE IF NOT EXISTS event_rsvp_going (
  event_id      TEXT NOT NULL REFERENCES event_rsvp_watch(event_id) ON DELETE CASCADE,
  member_id     TEXT NOT NULL CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  joined_after  TIMESTAMPTZ,
  last_going_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, member_id)
);
CREATE TABLE IF NOT EXISTS event_drop_outs (
  event_id      TEXT NOT NULL REFERENCES event_rsvp_watch(event_id) ON DELETE CASCADE,
  member_id     TEXT NOT NULL CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  joined_after  TIMESTAMPTZ,
  last_going_at TIMESTAMPTZ NOT NULL,
  gone_by       TIMESTAMPTZ NOT NULL,
  start_at      TIMESTAMPTZ NOT NULL,
  moved_at      TIMESTAMPTZ,
  is_host       BOOLEAN NOT NULL,
  PRIMARY KEY (event_id, member_id),
  CHECK (last_going_at <= gone_by)
);
`;

export async function ensureDropOutSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'drop-out schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(DROP_OUT_SCHEMA_SQL);
    },
    options,
  );
}

interface WatchRow {
  event_id: string;
  start_at: Date;
  first_read_at: Date;
  last_read_at: Date;
  finished: boolean;
  longest_gap_s: number;
}

interface GoingRow {
  member_id: string;
  joined_after: Date | null;
  last_going_at: Date;
}

interface DropOutRow extends GoingRow {
  gone_by: Date;
  start_at: Date;
  moved_at: Date | null;
  is_host: boolean;
}

const toGoing = (r: GoingRow): GoingMember => ({
  memberId: r.member_id,
  joinedAfter: r.joined_after,
  lastGoingAt: r.last_going_at,
});

const toDropOut = (r: DropOutRow): DropOut => ({
  ...toGoing(r),
  goneBy: r.gone_by,
  startAt: r.start_at,
  movedAt: r.moved_at,
  isHost: r.is_host,
});

/**
 * True for a watch `w` of an event that is not happening: cancelled or
 * deleted now, or at any time since the watch began (restored since, its
 * going list started again, and nobody left the old one of their own will).
 */
const CALLED_OFF_SQL = `(EXISTS (
    SELECT 1 FROM event_audit_state st JOIN event_snapshots s ON s.id = st.latest_snapshot_id
     WHERE st.meetup_event_id = w.event_id
       AND (st.deleted_at IS NOT NULL
            OR s.status IN (${[...CANCELLED_STATUSES].map((v) => `'${v}'`).join(', ')}))
  ) OR EXISTS (
    SELECT 1 FROM event_changes c
     WHERE c.meetup_event_id = w.event_id AND c.kind IN ('cancelled', 'deleted')
       AND c.detected_at > w.first_read_at
  ))`;

/**
 * Who left which going list late (src/lib/eventAudit/dropOuts.ts). Reads the
 * event audit's own tables for moves, hosts, cancellations and deletions.
 */
export class PostgresDropOutRepository {
  private static singleton: Promise<PostgresDropOutRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresDropOutRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureEventAuditSchema(pool);
        await ensureDropOutSchema(pool);
        return new PostgresDropOutRepository(pool);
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
   * For the check-in page: who was on this event's going list and then was
   * not, inside the 2-day window or possibly so. Read `state` first, and
   * LateDropOut on what an entry does not say. Pass the start time and the
   * going list the page has just read, which are fresher than what is
   * stored. A cancelled or deleted event is `not-watched`.
   */
  async dropOutsOf(
    eventId: string,
    options: { startsAt: Date; goingNow?: ReadonlySet<string> },
  ): Promise<EventDropOuts> {
    const watch = await this.pool.query<WatchRow>(
      `SELECT * FROM event_rsvp_watch w WHERE event_id = $1 AND NOT ${CALLED_OFF_SQL}`,
      [eventId],
    );
    const row = watch.rows[0];
    if (row === undefined) {
      return lateDropOuts({ watch: null, dropOuts: [] }, options);
    }
    const dropOuts = await this.pool.query<DropOutRow>(
      'SELECT * FROM event_drop_outs WHERE event_id = $1',
      [eventId],
    );
    return lateDropOuts(
      {
        watch: {
          watchedSince: row.first_read_at,
          lastReadAt: row.last_read_at,
          finished: row.finished,
          longestGapMs: row.longest_gap_s * 1000,
        },
        dropOuts: dropOuts.rows.map(toDropOut),
      },
      options,
    );
  }

  async watched(eventIds: readonly string[]): Promise<Map<string, WatchState>> {
    const { rows } = await this.pool.query<WatchRow & { going: string[] }>(
      `SELECT w.*, ARRAY(SELECT member_id FROM event_rsvp_going g
                          WHERE g.event_id = w.event_id) AS going
         FROM event_rsvp_watch w WHERE event_id = ANY($1::text[])`,
      [[...eventIds]],
    );
    return new Map(
      rows.map((r) => [
        r.event_id,
        {
          lastReadAt: r.last_read_at,
          finished: r.finished,
          going: new Set(r.going),
        },
      ]),
    );
  }

  /**
   * One good read, in one transaction: compared with the going
   * list before it, which it replaces. Someone back on the list is no
   * longer a drop-out. Undefined, and nothing changed, when the read is not
   * believed (compareGoing) or is not newer than the stored one.
   */
  async save(read: GoingRead): Promise<{ dropOuts: number } | undefined> {
    if (!EVENT_ID.test(read.eventId)) {
      throw new RangeError('not a Meetup event id');
    }
    return inDashboardTransaction(
      this.pool,
      'drop-out read',
      async (client) => {
        const { eventId } = read;
        const made = await client.query(
          `INSERT INTO event_rsvp_watch (event_id, start_at, first_read_at, last_read_at)
           VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING`,
          [eventId, read.startAt, read.from, read.to],
        );
        const first = made.rowCount === 1;
        // The row lock makes two savers of one event take turns.
        const watch = await client.query<WatchRow>(
          'SELECT * FROM event_rsvp_watch WHERE event_id = $1 FOR UPDATE',
          [eventId],
        );
        const known = watch.rows[0];
        if (
          !first &&
          (known === undefined ||
            known.last_read_at.getTime() > read.from.getTime())
        ) {
          return undefined;
        }
        const previous = await client.query<GoingRow>(
          'SELECT member_id, joined_after, last_going_at FROM event_rsvp_going WHERE event_id = $1',
          [eventId],
        );
        // What the audit's snapshots (180 days of them) say: the last time
        // the start or the venue was not what it was the run before, and
        // who hosted. An hour's slack, as the run's snapshot is taken just
        // before its first read of the list.
        const seen = await client.query<{
          changed_at: Date | null;
          hosts: string[];
        }>(
          `WITH shots AS (
             SELECT taken_at, hosts,
                    row_number() OVER o AS n,
                    (start_at, venue_id) IS DISTINCT FROM
                      (lag(start_at) OVER o, lag(venue_id) OVER o) AS changed
               FROM event_snapshots
              WHERE meetup_event_id = $1 AND taken_at <= $2
             WINDOW o AS (ORDER BY taken_at, id))
           SELECT (SELECT max(taken_at) FROM shots WHERE n > 1 AND changed) AS changed_at,
                  ARRAY(SELECT DISTINCT host->>'id'
                          FROM shots, jsonb_array_elements(hosts) AS host
                         WHERE taken_at >= $3::timestamptz - interval '1 hour') AS hosts`,
          [eventId, read.to, known?.first_read_at ?? read.from],
        );
        const change = compareGoing({
          previous: previous.rows.map(toGoing),
          lastReadAt: first ? null : known.last_read_at,
          knownStartAt: first ? null : known.start_at,
          changedAt: seen.rows[0].changed_at,
          hosts: new Set(seen.rows[0].hosts),
          read,
        });
        if (change === undefined) {
          return undefined;
        }
        const finished = read.from.getTime() >= read.startAt.getTime();
        await client.query('DELETE FROM event_rsvp_going WHERE event_id = $1', [
          eventId,
        ]);
        if (!finished) {
          await client.query(
            `INSERT INTO event_rsvp_going (event_id, member_id, joined_after, last_going_at)
             SELECT $1, * FROM unnest($2::text[], $3::timestamptz[], $4::timestamptz[])`,
            [
              eventId,
              change.going.map((g) => g.memberId),
              change.going.map((g) => g.joinedAfter),
              change.going.map((g) => g.lastGoingAt),
            ],
          );
        }
        await client.query(
          'DELETE FROM event_drop_outs WHERE event_id = $1 AND member_id = ANY($2::text[])',
          [eventId, [...read.going]],
        );
        for (const d of change.dropOuts) {
          // eslint-disable-next-line no-await-in-loop -- one transaction, a handful of rows
          await client.query(
            `INSERT INTO event_drop_outs
               (event_id, member_id, joined_after, last_going_at, gone_by, start_at,
                moved_at, is_host)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (event_id, member_id) DO UPDATE
               SET joined_after = EXCLUDED.joined_after, last_going_at = EXCLUDED.last_going_at,
                   gone_by = EXCLUDED.gone_by, start_at = EXCLUDED.start_at,
                   moved_at = EXCLUDED.moved_at, is_host = EXCLUDED.is_host`,
            [
              eventId,
              d.memberId,
              d.joinedAfter,
              d.lastGoingAt,
              d.goneBy,
              d.startAt,
              d.movedAt,
              d.isHost,
            ],
          );
        }
        await client.query(
          `UPDATE event_rsvp_watch
              SET start_at = $2, last_read_at = $3, finished = $4,
                  longest_gap_s = greatest(longest_gap_s, $5)
            WHERE event_id = $1`,
          [
            eventId,
            read.startAt,
            read.to,
            finished,
            first
              ? 0
              : Math.ceil(
                  (read.from.getTime() - known.last_read_at.getTime()) / 1000,
                ),
          ],
        );
        return { dropOuts: change.dropOuts.length };
      },
    );
  }

  /** Everything kept about one event. */
  async forget(eventId: string): Promise<void> {
    await this.pool.query('DELETE FROM event_rsvp_watch WHERE event_id = $1', [
      eventId,
    ]);
  }

  /**
   * Forgets events called off (CALLED_OFF_SQL: nobody dropped out of an
   * event that is not happening), and events moved so far ahead that the
   * 2-day window has not begun again.
   */
  async forgetGone(now: Date): Promise<number> {
    const gone = await this.pool.query(
      `DELETE FROM event_rsvp_watch w
        WHERE ${CALLED_OFF_SQL} OR EXISTS (
          SELECT 1 FROM event_audit_state st JOIN event_snapshots s ON s.id = st.latest_snapshot_id
           WHERE st.meetup_event_id = w.event_id AND s.start_at > $1)`,
      [new Date(now.getTime() + WATCH_BEFORE_START_MS)],
    );
    return gone.rowCount ?? 0;
  }

  /** Retention, by the event's start. */
  async prune(now: Date): Promise<void> {
    const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
    await this.pool.query('DELETE FROM event_rsvp_watch WHERE start_at < $1', [
      ago(DROP_OUT_RETENTION_DAYS),
    ]);
    await this.pool.query(
      `DELETE FROM event_rsvp_going g USING event_rsvp_watch w
        WHERE w.event_id = g.event_id AND w.start_at < $1`,
      [ago(GOING_LIST_RETENTION_DAYS)],
    );
  }
}
