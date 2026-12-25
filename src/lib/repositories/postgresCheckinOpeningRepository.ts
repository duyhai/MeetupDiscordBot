import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

/** Event and member ids as Meetup gives them. */
const MEETUP_ID = /^[0-9]{1,20}$/;

/**
 * Additive and idempotent. One row per event and host once their "check-in
 * is open" message was decided on: ids and a time, never whether it arrived.
 */
export const CHECKIN_OPENING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS event_checkin_opening_messages (
  event_id   TEXT NOT NULL CHECK (event_id ~ '^[0-9]{1,20}$'),
  member_id  TEXT NOT NULL CHECK (member_id ~ '^[0-9]{1,20}$'),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, member_id)
);
`;

/**
 * Makes the table when it is missing. When it is there, one look at the
 * catalog says so, and no lock is taken or waited for.
 */
export async function ensureCheckinOpeningSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  const { rows } = await pool.query<{ there: boolean }>(
    `SELECT to_regclass(quote_ident(current_schema()) || '.event_checkin_opening_messages') IS NOT NULL AS there`,
  );
  if (rows[0].there) {
    return;
  }
  await inDashboardTransaction(
    pool,
    'check-in opening schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(CHECKIN_OPENING_SCHEMA_SQL);
    },
    options,
  );
}

/** Who was already told that check-in is open, on the dashboard pool. */
export class PostgresCheckinOpeningRepository {
  private static singleton:
    Promise<PostgresCheckinOpeningRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresCheckinOpeningRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureCheckinOpeningSchema(pool);
        return new PostgresCheckinOpeningRepository(pool);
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

  /** The hosts of this event whose message is claimed already. */
  async told(eventId: string): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ member_id: string }>(
      'SELECT member_id FROM event_checkin_opening_messages WHERE event_id = $1',
      [eventId],
    );
    return new Set(rows.map((row) => row.member_id));
  }

  /**
   * True for the one caller that may send this host's message about this
   * event. Never given back: a message that then fails is not sent again.
   */
  async claim(eventId: string, memberId: string): Promise<boolean> {
    if (!MEETUP_ID.test(eventId) || !MEETUP_ID.test(memberId)) {
      throw new RangeError('not a Meetup id');
    }
    const { rowCount } = await this.pool.query(
      `INSERT INTO event_checkin_opening_messages (event_id, member_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [eventId, memberId],
    );
    return rowCount === 1;
  }
}
