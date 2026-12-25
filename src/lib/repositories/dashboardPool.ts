import pg from 'pg';
import { Logger } from 'tslog';

import { withDeadline } from '../../util/deadline.js';

const logger = new Logger({ name: 'dashboardPool' });

/**
 * Dashboard tables. Idempotent, so it runs on every boot. DATE columns are
 * always written as `$n::date` from a 'YYYY-MM-DD' string and read back with
 * to_char: node-pg parses DATE at local midnight, which shifts the day in a
 * non-UTC process.
 */
export const DASHBOARD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS report_snapshots (
  id              SERIAL PRIMARY KEY,
  report_type     TEXT NOT NULL CHECK (report_type IN ('hall_of_fame', 'no_show')),
  period          DATE NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
  built_at        TIMESTAMPTZ NOT NULL,
  built_by        TEXT NOT NULL CHECK (built_by IN ('job', 'backfill') OR built_by ~ '^[0-9]{1,20}$'),
  source_complete BOOLEAN NOT NULL,
  payload         JSONB NOT NULL,
  superseded_by   INTEGER REFERENCES report_snapshots(id) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX IF NOT EXISTS report_snapshots_current_idx
  ON report_snapshots (report_type, period) WHERE superseded_by IS NULL;
CREATE TABLE IF NOT EXISTS link_progress_daily (
  day             DATE PRIMARY KEY,
  linked          INTEGER NOT NULL,
  unlinked        INTEGER NOT NULL,
  reverify_tagged INTEGER NOT NULL,
  onboarding      INTEGER NOT NULL
);
-- One report-ready notice per month. claimed_at is when a process took it
-- (the database clock); posted_at is set only once the post landed. An
-- unposted claim older than NOTICE_RECLAIM_AFTER_MS is a crash and is taken
-- again; a failed post moves claimed_at to -infinity so the next tick retries.
CREATE TABLE IF NOT EXISTS dashboard_notices (
  kind       TEXT NOT NULL CHECK (kind IN ('report_ready')),
  period     DATE NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at  TIMESTAMPTZ,
  PRIMARY KEY (kind, period)
);
-- PR 2 tables: posted_at NOT NULL DEFAULT now() held the claim time and
-- there was no claimed_at. Rows from then count as posted. Guarded by a
-- catalog read, so a boot on a table that has claimed_at (upgraded, or
-- created above) only reads: ALTER TABLE, even ADD COLUMN IF NOT EXISTS,
-- would take an ACCESS EXCLUSIVE lock on every boot.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'dashboard_notices'
       AND column_name = 'claimed_at'
  ) THEN
    ALTER TABLE dashboard_notices ADD COLUMN claimed_at TIMESTAMPTZ;
    UPDATE dashboard_notices SET claimed_at = posted_at;
    ALTER TABLE dashboard_notices
      ALTER COLUMN claimed_at SET DEFAULT now(),
      ALTER COLUMN claimed_at SET NOT NULL,
      ALTER COLUMN posted_at DROP DEFAULT,
      ALTER COLUMN posted_at DROP NOT NULL;
  END IF;
END
$$;
-- Per-member no-show lookups: payload @> '{"cases":[{"member":{"id":"…"}}]}'
-- (and the cleared/departed forms). Partial: only current no-show rows are
-- searched, and queries must state this predicate literally to use it.
CREATE INDEX IF NOT EXISTS report_snapshots_noshow_payload_idx
  ON report_snapshots USING GIN (payload jsonb_path_ops)
  WHERE report_type = 'no_show' AND superseded_by IS NULL;
-- The Wrapped backfill (src/lib/wrapped/backfill.ts): one row per run, at
-- most one open (finished_at IS NULL) at a time; cursor is the last Discord
-- id processed, so a restart resumes. trigger is 'job' or the staff member
-- who pressed Run now.
CREATE TABLE IF NOT EXISTS wrapped_backfill_runs (
  id            SERIAL PRIMARY KEY,
  trigger       TEXT NOT NULL CHECK (trigger = 'job' OR trigger ~ '^[0-9]{1,20}$'),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  members_total INTEGER NOT NULL,
  members_done  INTEGER NOT NULL DEFAULT 0,
  built         INTEGER NOT NULL DEFAULT 0,
  skipped       INTEGER NOT NULL DEFAULT 0,
  failed        INTEGER NOT NULL DEFAULT 0,
  requests      INTEGER NOT NULL DEFAULT 0,
  cursor        TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS wrapped_backfill_runs_open_idx
  ON wrapped_backfill_runs ((true)) WHERE finished_at IS NULL;
-- Members the run's cursor passed without building because they need the
-- token path (src/lib/wrapped/backfill.ts): the sweep builds snapshot
-- members first and drains these with the tick's token room. A member's
-- row is removed when they are built (members_done counts them then).
CREATE TABLE IF NOT EXISTS wrapped_backfill_deferred (
  run_id          INTEGER NOT NULL REFERENCES wrapped_backfill_runs(id) ON DELETE CASCADE,
  discord_user_id TEXT NOT NULL CHECK (discord_user_id ~ '^[0-9]{1,20}$'),
  PRIMARY KEY (run_id, discord_user_id)
);
-- Every built Wrapped, durably (src/lib/wrapped/store.ts): the same JSON the
-- Redis hot copy holds, one row per member and year. meetup_id is the
-- member's own link at build time; a relink's old rows are deleted on the
-- next build. The payload names other people only by Discord id.
CREATE TABLE IF NOT EXISTS wrapped_entries (
  discord_user_id TEXT NOT NULL CHECK (discord_user_id ~ '^[0-9]{1,20}$'),
  year            INTEGER NOT NULL CHECK (year BETWEEN 2015 AND 2100),
  meetup_id       TEXT NOT NULL,
  payload         JSONB NOT NULL,
  built_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (discord_user_id, year)
);
CREATE INDEX IF NOT EXISTS wrapped_entries_meetup_idx ON wrapped_entries (meetup_id);
-- Throttled Wrapped requests waiting for the backfill tick: at most one
-- year per member (the primary key). claimed_at is set by the tick that
-- took the row; a stale claim (a crashed tick) is taken again. The Meetup
-- id is the member's own.
CREATE TABLE IF NOT EXISTS wrapped_queue (
  discord_user_id TEXT PRIMARY KEY CHECK (discord_user_id ~ '^[0-9]{1,20}$'),
  meetup_id       TEXT NOT NULL,
  year            INTEGER NOT NULL CHECK (year BETWEEN 2015 AND 2100),
  queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,
  attempts        INTEGER NOT NULL DEFAULT 0
);
-- The group snapshot (src/lib/snapshot/ingest.ts): every event as Meetup
-- last listed it. host_ids are Meetup member ids. deleted_at comes from the
-- event audit's confirmed deletions, a null read by id, or a complete
-- listing the event was missing from; deleted rows are kept but not read.
CREATE TABLE IF NOT EXISTS meetup_events (
  event_id         TEXT PRIMARY KEY CHECK (event_id ~ '^[0-9]{1,20}$'),
  title            TEXT NOT NULL,
  date_time        TIMESTAMPTZ NOT NULL,
  event_url        TEXT,
  status           TEXT NOT NULL,
  host_ids         TEXT[] NOT NULL DEFAULT '{}',
  yes_count        INTEGER,
  waitlist_count   INTEGER,
  listed_at        TIMESTAMPTZ NOT NULL,
  rsvps_fetched_at TIMESTAMPTZ,
  deleted_at       TIMESTAMPTZ,
  -- RSVP reads that failed since the last good one; rsvp_failed_at keeps the
  -- event out of the run it failed in (across restarts), rsvp_error is the
  -- error class name. Reset by a good read.
  rsvp_failures    INTEGER NOT NULL DEFAULT 0,
  rsvp_failed_at   TIMESTAMPTZ,
  rsvp_error       TEXT,
  -- A short read accepted as final (its attendees left Meetup since): the
  -- stored rows are what Meetup still shows.
  rsvps_hidden     BOOLEAN NOT NULL DEFAULT false
);
-- The rsvp_* columns came after the table's first shape (PR #155 review).
-- Guarded by a catalog read like dashboard_notices above, so a boot on a
-- table that has them only reads.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'meetup_events'
       AND column_name = 'rsvp_failures'
  ) THEN
    ALTER TABLE meetup_events
      ADD COLUMN rsvp_failures INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN rsvp_failed_at TIMESTAMPTZ,
      ADD COLUMN rsvp_error TEXT;
  END IF;
END
$$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'meetup_events'
       AND column_name = 'rsvps_hidden'
  ) THEN
    ALTER TABLE meetup_events ADD COLUMN rsvps_hidden BOOLEAN NOT NULL DEFAULT false;
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS meetup_events_date_idx ON meetup_events (date_time);
CREATE INDEX IF NOT EXISTS meetup_events_hosts_idx ON meetup_events USING GIN (host_ids);
-- Where an event happened, coarsely (src/lib/snapshot/meetup.ts toPlace):
-- the venue on a 0.01° grid (degrees × 100, about 1 km) and its city; null
-- for online events and venues without real coordinates. Exact venue
-- coordinates are never stored. For the host maps.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'meetup_events'
       AND column_name = 'place_lat_e2'
  ) THEN
    ALTER TABLE meetup_events
      ADD COLUMN place_lat_e2 INTEGER CHECK (place_lat_e2 BETWEEN -9000 AND 9000),
      ADD COLUMN place_lon_e2 INTEGER CHECK (place_lon_e2 BETWEEN -18000 AND 18000),
      ADD COLUMN place_city TEXT;
  END IF;
END
$$;
-- Whether a listing has set the place columns since they were added: false
-- means "not collected yet" (rows from before the venue fields), not "no
-- venue". Set by every listing.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'meetup_events'
       AND column_name = 'place_listed'
  ) THEN
    ALTER TABLE meetup_events ADD COLUMN place_listed BOOLEAN NOT NULL DEFAULT false;
  END IF;
END
$$;
-- The host leaderboard reads every live past event.
CREATE INDEX IF NOT EXISTS meetup_events_past_live_idx ON meetup_events (date_time)
  WHERE status = 'PAST' AND deleted_at IS NULL;
-- One row per event and member: the RSVP as of the event's rsvps_fetched_at.
-- Meetup member ids only, never names.
CREATE TABLE IF NOT EXISTS meetup_event_rsvps (
  event_id   TEXT NOT NULL REFERENCES meetup_events(event_id) ON DELETE CASCADE,
  member_id  TEXT NOT NULL CHECK (member_id ~ '^[0-9]{1,20}$'),
  status     TEXT NOT NULL CHECK (status IN ('YES', 'WAITLIST', 'ATTENDED')),
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, member_id)
);
CREATE INDEX IF NOT EXISTS meetup_event_rsvps_member_idx ON meetup_event_rsvps (member_id);
-- Members whose own token counted clearly more past RSVPs than the snapshot
-- holds (src/lib/snapshot/wrapped.ts): their Wrapped is built on the token
-- path until a later cross-check agrees (the flag is then cleared). Meetup
-- ids and counts only.
CREATE TABLE IF NOT EXISTS wrapped_snapshot_flags (
  meetup_id      TEXT PRIMARY KEY,
  flagged_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  snapshot_count INTEGER NOT NULL,
  self_count     INTEGER NOT NULL
);
-- Snapshot runs, as wrapped_backfill_runs: at most one open. kind is 'full'
-- until a full pull has finished, then 'incremental'. listed_at is when the
-- run's listing phase finished; last_error is an error class name only.
CREATE TABLE IF NOT EXISTS meetup_snapshot_runs (
  id             SERIAL PRIMARY KEY,
  trigger        TEXT NOT NULL CHECK (trigger = 'job' OR trigger ~ '^[0-9]{1,20}$'),
  kind           TEXT NOT NULL CHECK (kind IN ('full', 'incremental')),
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,
  listed_at      TIMESTAMPTZ,
  events_listed  INTEGER NOT NULL DEFAULT 0,
  events_fetched INTEGER NOT NULL DEFAULT 0,
  rsvps_stored   INTEGER NOT NULL DEFAULT 0,
  failed         INTEGER NOT NULL DEFAULT 0,
  requests       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS meetup_snapshot_runs_open_idx
  ON meetup_snapshot_runs ((true)) WHERE finished_at IS NULL;
-- A run whose listing was short (an outage: fewer past events than stored)
-- keeps that fact, since a later good tick clears last_error. The host
-- leaderboard never awards medals off such a run.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'meetup_snapshot_runs'
       AND column_name = 'listing_short'
  ) THEN
    ALTER TABLE meetup_snapshot_runs ADD COLUMN listing_short BOOLEAN NOT NULL DEFAULT false;
  END IF;
END
$$;
-- Each host's latest Meetup name, from the snapshot listing (every public
-- event page shows it), for the host leaderboard. Hosts only; kept apart
-- from the event and RSVP tables, which hold ids only.
CREATE TABLE IF NOT EXISTS meetup_host_names (
  member_id TEXT PRIMARY KEY CHECK (member_id ~ '^[0-9]{1,20}$'),
  name      TEXT NOT NULL,
  seen_at   TIMESTAMPTZ NOT NULL
);
-- Host leaderboard medals (src/lib/leaderboard): a Pacific month is awarded
-- once, after it ends, and its medals are kept whatever later corrections
-- the snapshot makes. host_medal_months marks a month as awarded, medals or
-- none.
CREATE TABLE IF NOT EXISTS host_medal_months (
  month      TEXT PRIMARY KEY CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS host_medals (
  month     TEXT NOT NULL REFERENCES host_medal_months(month),
  member_id TEXT NOT NULL CHECK (member_id ~ '^[0-9]{1,20}$'),
  place     SMALLINT NOT NULL CHECK (place BETWEEN 1 AND 3),
  events    INTEGER NOT NULL CHECK (events > 0),
  PRIMARY KEY (month, member_id)
);
CREATE INDEX IF NOT EXISTS host_medals_member_idx ON host_medals (member_id);
`;

/** pg_advisory_xact_lock(int, int) namespace for dashboard locks. */
export const DASHBOARD_LOCK_CLASS = 52061;
/**
 * pg_advisory_xact_lock(int, int) namespace for per-member locks
 * (MEMBER_LOCK_CLASS, hashtext('suspension:' || member id)), kept apart from
 * DASHBOARD_LOCK_CLASS so a member key can never equal a month, report or
 * schema key.
 */
export const MEMBER_LOCK_CLASS = 52062;
/** (DASHBOARD_LOCK_CLASS, SCHEMA_LOCK_KEY) serializes schema creation. */
export const SCHEMA_LOCK_KEY = 0;

const DEFAULT_POOL_SIZE = 3;

/**
 * How long a dashboard transaction waits for an advisory lock. Holders are
 * other snapshot saves or schema creation: a few statements, well under a
 * second, so a 15 s wait means the holder is stuck and the save should fail
 * (the next tick retries) rather than queue forever.
 */
export const DASHBOARD_LOCK_TIMEOUT_MS = 15_000;
/**
 * Postgres ends a session that sits idle inside one of these transactions
 * this long, releasing its locks even if the process holding them is wedged.
 * The transactions never wait on anything but the database between
 * statements.
 */
export const DASHBOARD_IDLE_IN_TRANSACTION_TIMEOUT_MS = 20_000;
/** Pool-wide backstop for any single statement. */
export const DASHBOARD_STATEMENT_TIMEOUT_MS = 30_000;
/** Backstop for pool.connect(), as in the credential repository. */
export const DASHBOARD_CONNECTION_TIMEOUT_MS = 40_000;

export interface DashboardTransactionOptions {
  /** Overrides DASHBOARD_LOCK_TIMEOUT_MS (tests use a short one). */
  lockTimeoutMs?: number;
  /** Ends any statement (a wait for a lock included) after this long; else the pool's own limit. */
  statementTimeoutMs?: number;
  /** Rejects after this long with no answer, and drops the connection instead of pooling it. */
  giveUpAfterMs?: number;
}

/**
 * PG_POOL_MAX if it is an integer 1..10, else 3. Three keeps the web dyno
 * within its share of essential-0's 20 connections.
 */
export function dashboardPoolSize(
  env: Record<string, string | undefined> = process.env,
): number {
  const requested = Number(env.PG_POOL_MAX);
  return Number.isInteger(requested) && requested >= 1 && requested <= 10
    ? requested
    : DEFAULT_POOL_SIZE;
}

/**
 * Runs `fn` inside one transaction on a checked-out client, with
 * transaction-local lock and idle timeouts. The pattern of
 * PostgresCredentialRepository.inLockedTransaction:
 * - pg-pool drops its idle 'error' listener while a client is checked out,
 *   so a backend dying mid-transaction (terminated, idle timeout, network)
 *   would emit an unhandled 'error' and crash the process. A listener is
 *   attached for the whole checkout.
 * - A client whose connection died, or whose ROLLBACK failed, is destroyed
 *   (release(true)) instead of being handed back to the pool.
 * - A statement error caught inside the transaction makes COMMIT answer
 *   ROLLBACK without raising; that is reported as the failure it is.
 */
export async function inDashboardTransaction<T>(
  pool: pg.Pool,
  label: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: DashboardTransactionOptions = {},
): Promise<T> {
  const { giveUpAfterMs } = options;
  if (giveUpAfterMs === undefined) {
    return runTransaction(pool, label, fn, options);
  }
  const giveUp = new AbortController();
  try {
    return await withDeadline(giveUpAfterMs, () =>
      runTransaction(pool, label, fn, options, giveUp.signal),
    );
  } finally {
    // After an answer this does nothing: the client is already back.
    giveUp.abort();
  }
}

/** The transaction itself. Once `giveUp` fires, its client is destroyed, whatever it was waiting for. */
async function runTransaction<T>(
  pool: pg.Pool,
  label: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: DashboardTransactionOptions,
  giveUp?: AbortSignal,
): Promise<T> {
  const client = await pool.connect();
  if (giveUp?.aborted) {
    client.release(false);
    throw new Error(`${label} was given up on`);
  }
  let broken = false;
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      client.release(broken);
    }
  };
  const onGiveUp = (): void => {
    broken = true;
    release();
  };
  giveUp?.addEventListener('abort', onGiveUp, { once: true });
  const onError = (error: Error): void => {
    logger.error(`Postgres connection lost during ${label}: ${error.name}`);
    broken = true;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('lock_timeout', $1, true),
              set_config('idle_in_transaction_session_timeout', $2, true)`,
      [
        `${options.lockTimeoutMs ?? DASHBOARD_LOCK_TIMEOUT_MS}ms`,
        `${DASHBOARD_IDLE_IN_TRANSACTION_TIMEOUT_MS}ms`,
      ],
    );
    if (options.statementTimeoutMs !== undefined) {
      await client.query(`SELECT set_config('statement_timeout', $1, true)`, [
        `${options.statementTimeoutMs}ms`,
      ]);
    }
    const result = await fn(client);
    const commit = await client.query('COMMIT');
    if (commit.command === 'ROLLBACK') {
      throw new Error(`${label} rolled back`);
    }
    return result;
  } catch (error) {
    if (!broken) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
    }
    throw error;
  } finally {
    client.removeListener('error', onError);
    giveUp?.removeEventListener('abort', onGiveUp);
    release();
  }
}

/**
 * A limited read with no answer at all by now is given up on: its connection
 * went silent, so the database's own limit cannot be heard. A read with a
 * longer limit gets that and GIVE_UP_MARGIN_MS.
 */
export const READ_GIVE_UP_MS = 2_000;
const GIVE_UP_MARGIN_MS = 500;

/** For a read that is nice to have: how long the database may spend on it. */
export interface ReadLimit {
  timeoutMs: number;
}

/**
 * One read. With a limit the database itself ends a late one, so it hands
 * its connection back instead of keeping it from the pages; and a connection
 * that says nothing at all is dropped (READ_GIVE_UP_MS).
 */
export async function limitedRead<R extends pg.QueryResultRow>(
  pool: pg.Pool,
  label: string,
  limit: ReadLimit | undefined,
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<R>> {
  return limit === undefined
    ? pool.query<R>(sql, params)
    : inDashboardTransaction(
        pool,
        label,
        (client) => client.query<R>(sql, params),
        {
          statementTimeoutMs: limit.timeoutMs,
          giveUpAfterMs: Math.max(
            READ_GIVE_UP_MS,
            limit.timeoutMs + GIVE_UP_MARGIN_MS,
          ),
        },
      );
}

/**
 * Serialized by an advisory lock: concurrent CREATE TABLE IF NOT EXISTS
 * from two sessions can still fail on pg_type's unique index (web dyno and a
 * backfill dyno booting together, or parallel integration files).
 */
export async function ensureDashboardSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'dashboard schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(DASHBOARD_SCHEMA_SQL);
    },
    options,
  );
}

let sharedPool: pg.Pool | undefined;
let schemaEnsured: Promise<void> | undefined;

function createPool(): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('dashboardPool requires DATABASE_URL to be set');
  }
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1');
  const pool = new pg.Pool({
    connectionString,
    max: dashboardPoolSize(),
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
    allowExitOnIdle: true,
    connectionTimeoutMillis: DASHBOARD_CONNECTION_TIMEOUT_MS,
    statement_timeout: DASHBOARD_STATEMENT_TIMEOUT_MS,
  });
  pool.on('error', (error) => {
    logger.error(`Postgres pool error: ${String(error)}`);
  });
  return pool;
}

/** The shared dashboard pool as it is, for a read that must not wait for a schema to be made. */
export function dashboardPoolOnly(): pg.Pool {
  sharedPool ??= createPool();
  return sharedPool;
}

/** The shared dashboard pool; its schema is ensured once (retried after a failure). */
export async function dashboardPool(): Promise<pg.Pool> {
  const pool = dashboardPoolOnly();
  if (schemaEnsured === undefined) {
    schemaEnsured = ensureDashboardSchema(pool);
  }
  const pending = schemaEnsured;
  try {
    await pending;
  } catch (error) {
    // Only the failed attempt is cleared: a retry another caller already
    // started is left alone.
    if (schemaEnsured === pending) {
      schemaEnsured = undefined;
    }
    throw error;
  }
  return pool;
}
