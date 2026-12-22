import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;

/**
 * Idempotent; runs under the dashboard schema lock. One row per member and
 * quiz version, written when they pass; tries that fail are not stored.
 */
export const HOSTING_PATH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hosting_quiz_passes (
  meetup_member_id TEXT NOT NULL CHECK (meetup_member_id ~ '^[1-9][0-9]{0,19}$'),
  quiz_version     INTEGER NOT NULL CHECK (quiz_version >= 1),
  passed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (meetup_member_id, quiz_version)
);
`;

/** HOSTING_PATH_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureHostingPathSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'hosting path schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(HOSTING_PATH_SCHEMA_SQL);
    },
    options,
  );
}

/** hosting_quiz_passes on the dashboard pool. */
export class PostgresHostingPathRepository {
  private static singleton: Promise<PostgresHostingPathRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresHostingPathRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureHostingPathSchema(pool);
        return new PostgresHostingPathRepository(pool);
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

  /** Any version: a pass never expires. */
  async hasPassed(meetupMemberId: string): Promise<boolean> {
    if (!MEETUP_ID.test(meetupMemberId)) {
      return false;
    }
    const { rows } = await this.pool.query<{ passed: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM hosting_quiz_passes
         WHERE meetup_member_id = $1) AS passed`,
      [meetupMemberId],
    );
    return rows[0].passed;
  }

  /** Passing again keeps the first time. */
  async recordPass(meetupMemberId: string, version: number): Promise<void> {
    if (!MEETUP_ID.test(meetupMemberId)) {
      throw new RangeError('not a Meetup member id');
    }
    await this.pool.query(
      `INSERT INTO hosting_quiz_passes (meetup_member_id, quiz_version)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [meetupMemberId, version],
    );
  }
}
