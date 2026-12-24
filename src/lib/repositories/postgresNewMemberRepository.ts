import pg from 'pg';

import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

/** Someone the daily check saw for the first time. */
export interface NewMember {
  /** Meetup member id, digits only. */
  memberId: string;
  /** The name Meetup gave that day; '' when it gave none. */
  name: string;
}

export interface NewMemberSighting extends NewMember {
  /** The row's own number, for addresses: a Meetup id would end up in request logs. */
  id: number;
  /** 'YYYY-MM-DD': the day the bot first saw them, not the day they joined. */
  firstSeenOn: string;
}

/** One day the check got the whole roster and could say who was new. */
export interface NewMemberRun {
  day: string;
  /** People kept that day. */
  stored: number;
  /** People not kept because there were too many at once; 0 on a normal day. */
  skipped: number;
}

/** The active ban a new member is compared with on the page. */
export interface NewMemberBan {
  id: number;
  memberId: string;
  memberName: string;
  hasPhoto: boolean;
}

const NAME_MAX = 500;
const MEMBER_ID = /^[1-9][0-9]{0,19}$/;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/**
 * Idempotent; runs under the dashboard schema lock, on first use only, which
 * is after `ban-watch` leaves Off.
 *
 * member_new_sightings: one row per person, on the day they were first seen.
 * member_new_sighting_runs: one row per day the check had the roster, so an
 * empty list can be told from a day with no check. posted_at is when that
 * day's one channel post was taken. Both are kept NEW_MEMBER_DAYS, also
 * after the flag goes back to Off (purgeLeftoverNewMembers).
 */
export const NEW_MEMBER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS member_new_sightings (
  member_id     TEXT PRIMARY KEY CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
  name          TEXT NOT NULL DEFAULT '' CHECK (length(name) <= ${NAME_MAX}),
  first_seen_on DATE NOT NULL,
  id            INTEGER GENERATED ALWAYS AS IDENTITY UNIQUE
);
CREATE TABLE IF NOT EXISTS member_new_sighting_runs (
  day       DATE PRIMARY KEY,
  stored    INTEGER NOT NULL DEFAULT 0 CHECK (stored >= 0),
  skipped   INTEGER NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  posted_at TIMESTAMPTZ
);
`;

export async function ensureNewMemberSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'new member schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(NEW_MEMBER_SCHEMA_SQL);
    },
    options,
  );
}

function assertDay(day: string): void {
  if (typeof day !== 'string' || !DAY.test(day)) {
    throw new RangeError('bad day');
  }
}

/** As stored: no NUL (Postgres text cannot hold one), at most NAME_MAX characters. */
function storedName(name: string): string {
  return [...name.replaceAll('\u0000', '')].slice(0, NAME_MAX).join('');
}

async function purge(db: pg.Pool, day: string): Promise<number> {
  assertDay(day);
  const gone = await db.query(
    'DELETE FROM member_new_sightings WHERE first_seen_on < $1::date',
    [day],
  );
  await db.query('DELETE FROM member_new_sighting_runs WHERE day < $1::date', [
    day,
  ]);
  return gone.rowCount ?? 0;
}

/**
 * purgeBefore for while `ban-watch` is Off: a list made while it was on must
 * not outlive its 30 days. Makes no table, so a flag that was never on
 * leaves nothing behind.
 */
export async function purgeLeftoverNewMembers(
  day: string,
  poolOf: () => Promise<pg.Pool> = dashboardPool,
): Promise<void> {
  const pool = await poolOf();
  // Both tables are made in one transaction: one stands for both.
  const found = await pool.query<{ there: boolean }>(
    `SELECT to_regclass('member_new_sightings') IS NOT NULL AS there`,
  );
  if (found.rows[0].there) {
    await purge(pool, day);
  }
}

/** The new members list, on the dashboard pool. */
export class PostgresNewMemberRepository {
  private static singleton: Promise<PostgresNewMemberRepository> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: DashboardTransactionOptions = {},
  ) {}

  static instance(): Promise<PostgresNewMemberRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureNewMemberSchema(pool);
        return new PostgresNewMemberRepository(pool);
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
   * One run's first sightings, and the run itself, in one transaction. More
   * than `max` at once keeps nobody and records how many there were; so does
   * any later run of that day, which may be finishing the same backfill.
   * Someone already on the list keeps their first day. Returns who is new.
   */
  async recordRun(
    day: string,
    members: readonly NewMember[],
    max: number,
  ): Promise<{ stored: number; skipped: number }> {
    assertDay(day);
    const byId = new Map(
      members
        .filter((m) => MEMBER_ID.test(m.memberId))
        .map((m) => [m.memberId, storedName(m.name)]),
    );
    return inDashboardTransaction(
      this.pool,
      'new member run transaction',
      async (client) => {
        // The day's row first: two runs of one day take turns on it.
        const run = await client.query<{ skipped: number }>(
          `INSERT INTO member_new_sighting_runs (day) VALUES ($1::date)
           ON CONFLICT (day) DO UPDATE SET day = EXCLUDED.day
           RETURNING skipped`,
          [day],
        );
        if (byId.size > max || run.rows[0].skipped > 0) {
          const skipped = Math.max(byId.size, run.rows[0].skipped);
          await client.query(
            `UPDATE member_new_sighting_runs SET skipped = $2 WHERE day = $1::date`,
            [day, skipped],
          );
          return { stored: 0, skipped };
        }
        const inserted = await client.query(
          `INSERT INTO member_new_sightings (member_id, name, first_seen_on)
           SELECT id, name, $3::date
             FROM unnest($1::text[], $2::text[]) AS m(id, name)
           ON CONFLICT (member_id) DO NOTHING`,
          [[...byId.keys()], [...byId.values()], day],
        );
        const stored = inserted.rowCount ?? 0;
        await client.query(
          `UPDATE member_new_sighting_runs SET stored = stored + $2
            WHERE day = $1::date`,
          [day, stored],
        );
        return { stored, skipped: 0 };
      },
      this.options,
    );
  }

  /** Everyone first seen on or after `day`, newest first. */
  async sightingsSince(day: string): Promise<NewMemberSighting[]> {
    assertDay(day);
    const result = await this.pool.query<{
      id: number;
      member_id: string;
      name: string;
      first_seen_on: string;
    }>(
      `SELECT id, member_id, name,
              to_char(first_seen_on, 'YYYY-MM-DD') AS first_seen_on
         FROM member_new_sightings
        WHERE first_seen_on >= $1::date
        ORDER BY member_new_sightings.first_seen_on DESC, member_id::numeric DESC`,
      [day],
    );
    return result.rows.map((row) => ({
      id: row.id,
      memberId: row.member_id,
      name: row.name,
      firstSeenOn: row.first_seen_on,
    }));
  }

  /** Whose row this is, if they were first seen on or after `day`. */
  async listedMemberId(id: number, day: string): Promise<string | undefined> {
    assertDay(day);
    const result = await this.pool.query<{ member_id: string }>(
      `SELECT member_id FROM member_new_sightings
        WHERE id = $1 AND first_seen_on >= $2::date`,
      [id, day],
    );
    return result.rows[0]?.member_id;
  }

  /** The days the check ran, on or after `day`, oldest first. */
  async runsSince(day: string): Promise<NewMemberRun[]> {
    assertDay(day);
    const result = await this.pool.query<NewMemberRun>(
      `SELECT to_char(r.day, 'YYYY-MM-DD') AS day, r.stored, r.skipped
         FROM member_new_sighting_runs r
        WHERE r.day >= $1::date
        ORDER BY r.day`,
      [day],
    );
    return result.rows;
  }

  /** Deletes the people and the runs from before `day`. */
  async purgeBefore(day: string): Promise<number> {
    return purge(this.pool, day);
  }

  /**
   * Takes `day`'s one channel post: how many people are new that day, the
   * first time only. Undefined when there is nobody, when it was taken
   * before, and on a day that kept nobody because there were too many.
   */
  async claimPost(day: string): Promise<number | undefined> {
    assertDay(day);
    const result = await this.pool.query<{ stored: number }>(
      `UPDATE member_new_sighting_runs SET posted_at = now()
        WHERE day = $1::date AND posted_at IS NULL
          AND stored > 0 AND skipped = 0
        RETURNING stored`,
      [day],
    );
    return result.rows[0]?.stored;
  }

  /** The post did not land: a later run of the same day may try again. */
  async releasePost(day: string): Promise<void> {
    assertDay(day);
    await this.pool.query(
      `UPDATE member_new_sighting_runs SET posted_at = NULL
        WHERE day = $1::date`,
      [day],
    );
  }

  /**
   * These bans, the active ones only: a ban lifted a moment ago is absent.
   * Call it after PostgresBanRepository, which makes the table.
   */
  async activeBans(ids: readonly number[]): Promise<NewMemberBan[]> {
    if (ids.length === 0) return [];
    const result = await this.pool.query<{
      id: number;
      member_id: string;
      member_name: string;
      has_photo: boolean;
    }>(
      `SELECT id, member_id, member_name, photo IS NOT NULL AS has_photo
         FROM member_bans
        WHERE lifted_at IS NULL AND id = ANY($1::int[])`,
      [ids],
    );
    return result.rows.map((row) => ({
      id: row.id,
      memberId: row.member_id,
      memberName: row.member_name,
      hasPhoto: row.has_photo,
    }));
  }
}
