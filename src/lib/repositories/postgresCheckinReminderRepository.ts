import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

/** Member ids as Meetup gives them. */
const MEETUP_ID = /^[0-9]{1,20}$/;

/**
 * One row per member who ever stopped the "check-in is open" message, or
 * turned it back on: their id, the choice, and when. No row means On.
 */
export const CHECKIN_REMINDER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS checkin_reminder_choices (
  member_id  TEXT PRIMARY KEY CHECK (member_id ~ '^[0-9]{1,20}$'),
  stopped    BOOLEAN NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

/**
 * Makes the table when it is missing. When it is there, one look at the
 * catalog says so, and no lock is taken or waited for.
 */
export async function ensureCheckinReminderSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  const { rows } = await pool.query<{ there: boolean }>(
    `SELECT to_regclass(quote_ident(current_schema()) || '.checkin_reminder_choices') IS NOT NULL AS there`,
  );
  if (rows[0].there) {
    return;
  }
  await inDashboardTransaction(
    pool,
    'check-in reminder schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(CHECKIN_REMINDER_SCHEMA_SQL);
    },
    options,
  );
}

/**
 * Who stopped the "check-in is open" message. Read from the table each time:
 * a choice counts from the moment it is saved, in every process.
 */
export class PostgresCheckinReminderRepository {
  private static singleton:
    Promise<PostgresCheckinReminderRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresCheckinReminderRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureCheckinReminderSchema(pool);
        return new PostgresCheckinReminderRepository(pool);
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

  /** No row means they never chose: the messages go out. */
  async stopped(memberId: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ stopped: boolean }>(
      'SELECT stopped FROM checkin_reminder_choices WHERE member_id = $1',
      [memberId],
    );
    return rows[0]?.stopped === true;
  }

  /** Saves the choice; the last one wins, and saving it twice is harmless. */
  async choose(memberId: string, stopped: boolean): Promise<void> {
    if (!MEETUP_ID.test(memberId)) {
      throw new RangeError('not a Meetup id');
    }
    await this.pool.query(
      `INSERT INTO checkin_reminder_choices (member_id, stopped)
       VALUES ($1, $2)
       ON CONFLICT (member_id)
       DO UPDATE SET stopped = EXCLUDED.stopped, changed_at = now()`,
      [memberId, stopped],
    );
  }
}
