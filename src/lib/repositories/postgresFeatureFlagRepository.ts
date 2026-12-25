import pg from 'pg';

import {
  FLAG_STAGES,
  FeatureKey,
  FlagStage,
  FlagState,
} from '../features/flags.js';
import {
  DASHBOARD_LOCK_CLASS,
  dashboardPool,
  DashboardTransactionOptions,
  inDashboardTransaction,
  limitedRead,
  ReadLimit,
  SCHEMA_LOCK_KEY,
} from './dashboardPool.js';

const KEY_SQL = `'^[a-z][a-z0-9-]{0,63}$'`;
const DISCORD_ID_SQL = `'^[0-9]{17,20}$'`;
const MEETUP_ID_SQL = `'^[1-9][0-9]{0,19}$'`;
const STAGES_SQL = FLAG_STAGES.map((stage) => `'${stage}'`).join(', ');

/** `table` refuses UPDATE and DELETE (TRUNCATE, test-only, is not a row event). */
const appendOnlySql = (table: string) => `
CREATE OR REPLACE FUNCTION ${table}_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION '${table} is append-only'; END $fn$;
DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE t.tgname = '${table}_append_only'
       AND c.relname = '${table}'
       AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
  ) THEN
    CREATE TRIGGER ${table}_append_only
      BEFORE UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION ${table}_append_only();
  END IF;
END
$do$;
`;

/**
 * Idempotent; runs under the dashboard schema lock. `feature_flags` and
 * `beta_testers` are the current state (no row: the flag is off, the member
 * is not a tester); the two `_events` tables are the append-only history,
 * written in the same transaction as each change.
 */
export const FEATURE_FLAG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS feature_flags (
  key        TEXT PRIMARY KEY CHECK (key ~ ${KEY_SQL}),
  stage      TEXT NOT NULL CHECK (stage IN (${STAGES_SQL})),
  percent    INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100),
  changed_by TEXT NOT NULL CHECK (changed_by ~ ${DISCORD_ID_SQL}),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE TABLE IF NOT EXISTS feature_flag_events (
  id               BIGSERIAL PRIMARY KEY,
  key              TEXT NOT NULL CHECK (key ~ ${KEY_SQL}),
  stage            TEXT NOT NULL CHECK (stage IN (${STAGES_SQL})),
  percent          INTEGER NOT NULL CHECK (percent BETWEEN 0 AND 100),
  actor_discord_id TEXT NOT NULL CHECK (actor_discord_id ~ ${DISCORD_ID_SQL}),
  -- The feature_flags.version this change produced.
  version          INTEGER NOT NULL CHECK (version >= 1),
  at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS beta_testers (
  meetup_member_id TEXT PRIMARY KEY CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  added_by         TEXT NOT NULL CHECK (added_by ~ ${DISCORD_ID_SQL}),
  added_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS beta_tester_events (
  id               BIGSERIAL PRIMARY KEY,
  meetup_member_id TEXT NOT NULL CHECK (meetup_member_id ~ ${MEETUP_ID_SQL}),
  action           TEXT NOT NULL CHECK (action IN ('add', 'remove')),
  actor_discord_id TEXT NOT NULL CHECK (actor_discord_id ~ ${DISCORD_ID_SQL}),
  at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
${appendOnlySql('feature_flag_events')}
${appendOnlySql('beta_tester_events')}
`;

/** FEATURE_FLAG_SCHEMA_SQL in one transaction under the dashboard schema lock. */
export async function ensureFeatureFlagSchema(
  pool: pg.Pool,
  options: DashboardTransactionOptions = {},
): Promise<void> {
  await inDashboardTransaction(
    pool,
    'feature flag schema transaction',
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
        DASHBOARD_LOCK_CLASS,
        SCHEMA_LOCK_KEY,
      ]);
      await client.query(FEATURE_FLAG_SCHEMA_SQL);
    },
    options,
  );
}

/** A flag as stored; version 0 and nulls when it was never set (off). */
export interface StoredFlag extends FlagState {
  key: FeatureKey;
  version: number;
  changedBy: string | null;
  changedAt: Date | null;
}

/** `stale`: someone changed it after the version the leader saw. */
export type FlagChange =
  { code: 'changed'; flag: StoredFlag } | { code: 'stale' | 'unchanged' };

export interface FlagEvent {
  stage: FlagStage;
  percent: number;
  actorDiscordId: string;
  at: Date;
}

export interface BetaTester {
  meetupMemberId: string;
  addedBy: string;
  addedAt: Date;
}

interface FlagRow {
  stage: FlagStage;
  percent: number;
  changed_by: string;
  changed_at: Date;
  version: number;
}

const FLAG_COLUMNS = 'stage, percent, changed_by, changed_at, version';

const toFlag = (key: FeatureKey, row: FlagRow | undefined): StoredFlag => ({
  key,
  stage: row?.stage ?? 'off',
  percent: row?.percent ?? 0,
  version: row?.version ?? 0,
  changedBy: row?.changed_by ?? null,
  changedAt: row?.changed_at ?? null,
});

/** Feature flags, the beta list and their histories on the dashboard pool. */
export class PostgresFeatureFlagRepository {
  private static singleton: Promise<PostgresFeatureFlagRepository> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  static instance(): Promise<PostgresFeatureFlagRepository> {
    if (this.singleton === undefined) {
      const pending = dashboardPool().then(async (pool) => {
        await ensureFeatureFlagSchema(pool);
        return new PostgresFeatureFlagRepository(pool);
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

  async get(key: FeatureKey, limit?: ReadLimit): Promise<StoredFlag> {
    const { rows } = await limitedRead<FlagRow>(
      this.pool,
      'feature flag read',
      limit,
      `SELECT ${FLAG_COLUMNS} FROM feature_flags WHERE key = $1`,
      [key],
    );
    return toFlag(key, rows[0]);
  }

  /**
   * A compare-and-set on the version the leader saw (0: never set). The
   * first set inserts (ON CONFLICT DO NOTHING: a concurrent first set wins
   * and this one is stale). The history row is in the same transaction.
   */
  async set(
    key: FeatureKey,
    next: FlagState,
    seenVersion: number,
    actorDiscordId: string,
  ): Promise<FlagChange> {
    return inDashboardTransaction(
      this.pool,
      'feature flag change',
      async (client) => {
        const row = (
          await client.query<FlagRow>(
            `SELECT ${FLAG_COLUMNS} FROM feature_flags WHERE key = $1 FOR UPDATE`,
            [key],
          )
        ).rows[0];
        const current = toFlag(key, row);
        if (current.version !== seenVersion) {
          return { code: 'stale' } as const;
        }
        if (current.stage === next.stage && current.percent === next.percent) {
          return { code: 'unchanged' } as const;
        }
        const written = (
          row === undefined
            ? await client.query<FlagRow>(
                `INSERT INTO feature_flags (key, stage, percent, changed_by)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (key) DO NOTHING
                 RETURNING ${FLAG_COLUMNS}`,
                [key, next.stage, next.percent, actorDiscordId],
              )
            : await client.query<FlagRow>(
                `UPDATE feature_flags
                    SET stage = $2, percent = $3, changed_by = $4,
                        changed_at = now(), version = version + 1
                  WHERE key = $1 AND version = $5
                 RETURNING ${FLAG_COLUMNS}`,
                [key, next.stage, next.percent, actorDiscordId, seenVersion],
              )
        ).rows[0];
        if (written === undefined) {
          return { code: 'stale' } as const;
        }
        await client.query(
          `INSERT INTO feature_flag_events
             (key, stage, percent, actor_discord_id, version)
           VALUES ($1, $2, $3, $4, $5)`,
          [key, next.stage, next.percent, actorDiscordId, written.version],
        );
        return { code: 'changed', flag: toFlag(key, written) } as const;
      },
    );
  }

  /** A flag's changes, newest first. */
  async history(key: FeatureKey, limit = 50): Promise<FlagEvent[]> {
    const { rows } = await this.pool.query<{
      stage: FlagStage;
      percent: number;
      actor_discord_id: string;
      at: Date;
    }>(
      `SELECT stage, percent, actor_discord_id, at FROM feature_flag_events
        WHERE key = $1 ORDER BY id DESC LIMIT $2`,
      [key, limit],
    );
    return rows.map((r) => ({
      stage: r.stage,
      percent: r.percent,
      actorDiscordId: r.actor_discord_id,
      at: r.at,
    }));
  }

  /** When the feature was first turned on for everyone; null when it never was. */
  async firstOnAt(key: FeatureKey, limit?: ReadLimit): Promise<Date | null> {
    const { rows } = await limitedRead<{ at: Date | null }>(
      this.pool,
      'feature flag first-on read',
      limit,
      `SELECT min(at) AS at FROM feature_flag_events
        WHERE key = $1 AND stage = 'on'`,
      [key],
    );
    return rows[0]?.at ?? null;
  }

  /** The beta list, most recently added first. */
  async testers(): Promise<BetaTester[]> {
    const { rows } = await this.pool.query<{
      meetup_member_id: string;
      added_by: string;
      added_at: Date;
    }>(
      `SELECT meetup_member_id, added_by, added_at FROM beta_testers
        ORDER BY added_at DESC, meetup_member_id`,
    );
    return rows.map((r) => ({
      meetupMemberId: r.meetup_member_id,
      addedBy: r.added_by,
      addedAt: r.added_at,
    }));
  }

  async isTester(meetupMemberId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      'SELECT 1 FROM beta_testers WHERE meetup_member_id = $1',
      [meetupMemberId],
    );
    return rows.length > 0;
  }

  /** false: already on the list. */
  async addTester(
    meetupMemberId: string,
    actorDiscordId: string,
  ): Promise<boolean> {
    return this.changeTester('add', meetupMemberId, actorDiscordId);
  }

  /** false: was not on the list. */
  async removeTester(
    meetupMemberId: string,
    actorDiscordId: string,
  ): Promise<boolean> {
    return this.changeTester('remove', meetupMemberId, actorDiscordId);
  }

  /** Changes the list and, only if that changed a row, records it. */
  private async changeTester(
    action: 'add' | 'remove',
    meetupMemberId: string,
    actorDiscordId: string,
  ): Promise<boolean> {
    return inDashboardTransaction(
      this.pool,
      'beta tester change',
      async (client) => {
        const { rows } =
          action === 'add'
            ? await client.query(
                `INSERT INTO beta_testers (meetup_member_id, added_by)
                 VALUES ($1, $2)
                 ON CONFLICT (meetup_member_id) DO NOTHING
                 RETURNING meetup_member_id`,
                [meetupMemberId, actorDiscordId],
              )
            : await client.query(
                `DELETE FROM beta_testers WHERE meetup_member_id = $1
                 RETURNING meetup_member_id`,
                [meetupMemberId],
              );
        if (rows.length === 0) {
          return false;
        }
        await client.query(
          `INSERT INTO beta_tester_events
             (meetup_member_id, action, actor_discord_id)
           VALUES ($1, $2, $3)`,
          [meetupMemberId, action, actorDiscordId],
        );
        return true;
      },
    );
  }
}
