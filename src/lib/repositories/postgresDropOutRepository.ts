import pg from 'pg';

import {
  DropOut,
  EventDropOuts,
  GoingMember,
  GoingRead,
  SHORT_NOTICE_MS,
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
 *   rest. `last_read_at` is the end of the last good read.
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
  finished      BOOLEAN NOT NULL DEFAULT false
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
  event_moved   BOOLEAN NOT NULL,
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
}

interface GoingRow {
  member_id: string;
  joined_after: Date | null;
  last_going_at: Date;
}

interface DropOutRow extends GoingRow {
  gone_by: Date;
  start_at: Date;
  event_moved: boolean;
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
  eventMoved: r.event_moved,
});

/**
 * Who left which going list late (src/lib/eventAudit/dropOuts.ts). Reads the
 * event audit's own tables for moves, cancellations and deletions, which
 * exist by the time its run calls this.
 */
export class PostgresDropOutRepository {
  private static singleton: Promise<PostgresDropOutRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresDropOutRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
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
   * For the check-in page: who left this event's going list inside the
   * 2-day window, or may have. Pass the start time and the going list the
   * page has just read, which are fresher than what is stored.
   */
  async dropOutsOf(
    eventId: string,
    options: { startsAt: Date; goingNow?: ReadonlySet<string> },
  ): Promise<EventDropOuts> {
    const [watch, dropOuts] = await Promise.all([
      this.pool.query<WatchRow>(
        'SELECT * FROM event_rsvp_watch WHERE event_id = $1',
        [eventId],
      ),
      this.pool.query<DropOutRow>(
        'SELECT * FROM event_drop_outs WHERE event_id = $1',
        [eventId],
      ),
    ]);
    return lateDropOuts(
      {
        watchedSince: watch.rows[0]?.first_read_at ?? null,
        lastReadAt: watch.rows[0]?.last_read_at ?? null,
        dropOuts: dropOuts.rows.map(toDropOut),
      },
      options,
    );
  }

  async watched(eventIds: readonly string[]): Promise<Map<string, WatchState>> {
    const { rows } = await this.pool.query<WatchRow>(
      'SELECT * FROM event_rsvp_watch WHERE event_id = ANY($1::text[])',
      [[...eventIds]],
    );
    return new Map(
      rows.map((r) => [
        r.event_id,
        { lastReadAt: r.last_read_at, finished: r.finished },
      ]),
    );
  }

  /**
   * One good, complete read, in one transaction: compared with the going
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
        const moved = await client.query<{ at: Date | null }>(
          `SELECT max(detected_at) AS at FROM event_changes
            WHERE meetup_event_id = $1 AND kind = 'start_moved'
              AND detected_at >= $2 AND detected_at <= $3`,
          [
            eventId,
            new Date(read.startAt.getTime() - SHORT_NOTICE_MS),
            read.to,
          ],
        );
        const change = compareGoing({
          previous: previous.rows.map(toGoing),
          lastReadAt: first ? null : known.last_read_at,
          knownStartAt: first ? null : known.start_at,
          movedAt: moved.rows[0]?.at ?? null,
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
               (event_id, member_id, joined_after, last_going_at, gone_by, start_at, event_moved)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (event_id, member_id) DO UPDATE
               SET joined_after = EXCLUDED.joined_after, last_going_at = EXCLUDED.last_going_at,
                   gone_by = EXCLUDED.gone_by, start_at = EXCLUDED.start_at,
                   event_moved = EXCLUDED.event_moved`,
            [
              eventId,
              d.memberId,
              d.joinedAfter,
              d.lastGoingAt,
              d.goneBy,
              d.startAt,
              d.eventMoved,
            ],
          );
        }
        await client.query(
          `UPDATE event_rsvp_watch SET start_at = $2, last_read_at = $3, finished = $4
            WHERE event_id = $1`,
          [eventId, read.startAt, read.to, finished],
        );
        return { dropOuts: change.dropOuts.length };
      },
    );
  }

  /**
   * Forgets events the audit now has as cancelled or deleted (nobody
   * dropped out of an event that is not happening), and events moved so far
   * ahead that the 2-day window has not begun again.
   */
  async forgetGone(now: Date): Promise<number> {
    const gone = await this.pool.query(
      `DELETE FROM event_rsvp_watch w
        USING event_audit_state st JOIN event_snapshots s ON s.id = st.latest_snapshot_id
        WHERE st.meetup_event_id = w.event_id
          AND (st.deleted_at IS NOT NULL OR s.status = ANY($1::text[]) OR s.start_at > $2)`,
      [
        [...CANCELLED_STATUSES],
        new Date(now.getTime() + WATCH_BEFORE_START_MS),
      ],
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
