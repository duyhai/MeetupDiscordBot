import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  DASHBOARD_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
} from '../../src/lib/repositories/dashboardPool.js';
import {
  FEATURE_FLAG_SCHEMA_SQL,
  PostgresFeatureFlagRepository,
  ensureFeatureFlagSchema,
} from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const KEY = 'hosting-path';
const LEAD = '223456789012345678';
const OTHER = '323456789012345678';

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresFeatureFlagRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresFeatureFlagRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('features');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
      });
      await ensureFeatureFlagSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        'TRUNCATE feature_flags, feature_flag_events, beta_testers, beta_tester_events',
      );
      repo = new PostgresFeatureFlagRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('an unset flag is off at version 0', async () => {
      await expect(repo.get(KEY)).resolves.toEqual({
        key: KEY,
        stage: 'off',
        percent: 0,
        version: 0,
        changedBy: null,
        changedAt: null,
      });
      await expect(repo.history(KEY)).resolves.toEqual([]);
    });

    it('set stores the stage, bumps the version and records history', async () => {
      const first = await repo.set(
        KEY,
        { stage: 'leadership', percent: 0 },
        0,
        LEAD,
      );
      expect(first).toMatchObject({
        code: 'changed',
        flag: { key: KEY, stage: 'leadership', version: 1, changedBy: LEAD },
      });
      await repo.set(KEY, { stage: 'percent', percent: 25 }, 1, OTHER);
      const flag = await repo.get(KEY);
      expect(flag).toMatchObject({
        stage: 'percent',
        percent: 25,
        version: 2,
        changedBy: OTHER,
      });
      expect(flag.changedAt).toBeInstanceOf(Date);
      const history = await repo.history(KEY);
      expect(
        history.map((h) => [h.stage, h.percent, h.actorDiscordId]),
      ).toEqual([
        ['percent', 25, OTHER],
        ['leadership', 0, LEAD],
      ]);
      expect(history[0].at).toBeInstanceOf(Date);
      await expect(repo.history(KEY, 1)).resolves.toHaveLength(1);
    });

    it('setting what it already is changes nothing', async () => {
      await expect(
        repo.set(KEY, { stage: 'off', percent: 0 }, 0, LEAD),
      ).resolves.toEqual({ code: 'unchanged' });
      await repo.set(KEY, { stage: 'percent', percent: 10 }, 0, LEAD);
      await expect(
        repo.set(KEY, { stage: 'percent', percent: 10 }, 1, LEAD),
      ).resolves.toEqual({ code: 'unchanged' });
      await expect(
        repo.set(KEY, { stage: 'percent', percent: 11 }, 1, LEAD),
      ).resolves.toMatchObject({ code: 'changed' });
      await expect(repo.history(KEY)).resolves.toHaveLength(2);
    });

    it('a set on an old version is stale and changes nothing', async () => {
      await repo.set(KEY, { stage: 'leadership', percent: 0 }, 0, LEAD);
      await expect(
        repo.set(KEY, { stage: 'on', percent: 0 }, 0, OTHER),
      ).resolves.toEqual({ code: 'stale' });
      await expect(repo.get(KEY)).resolves.toMatchObject({
        stage: 'leadership',
        version: 1,
        changedBy: LEAD,
      });
      await expect(repo.history(KEY)).resolves.toHaveLength(1);
    });

    it('two sets at once on version 0: one changed, one stale', async () => {
      const results = await Promise.all([
        repo.set(KEY, { stage: 'beta', percent: 0 }, 0, LEAD),
        repo.set(KEY, { stage: 'on', percent: 0 }, 0, OTHER),
      ]);
      expect(results.map((r) => r.code).sort()).toEqual(['changed', 'stale']);
      await expect(repo.history(KEY)).resolves.toHaveLength(1);
    });

    it('two sets at once on a stored flag: one changed, one stale', async () => {
      await repo.set(KEY, { stage: 'leadership', percent: 0 }, 0, LEAD);
      const results = await Promise.all([
        repo.set(KEY, { stage: 'beta', percent: 0 }, 1, LEAD),
        repo.set(KEY, { stage: 'on', percent: 0 }, 1, OTHER),
      ]);
      expect(results.map((r) => r.code).sort()).toEqual(['changed', 'stale']);
      await expect(repo.history(KEY)).resolves.toHaveLength(2);
    });

    it('percent 101 is refused by the table', async () => {
      await expect(
        repo.set(KEY, { stage: 'percent', percent: 101 }, 0, LEAD),
      ).rejects.toThrow();
      await expect(repo.get(KEY)).resolves.toMatchObject({ version: 0 });
    });

    it('adding a tester twice returns false and keeps one row', async () => {
      await expect(repo.addTester('12345', LEAD)).resolves.toBe(true);
      await expect(repo.addTester('12345', OTHER)).resolves.toBe(false);
      const testers = await repo.testers();
      expect(testers).toMatchObject([
        { meetupMemberId: '12345', addedBy: LEAD },
      ]);
      expect(testers[0].addedAt).toBeInstanceOf(Date);
      await expect(repo.isTester('12345')).resolves.toBe(true);
      await expect(repo.isTester('67890')).resolves.toBe(false);
    });

    it('a tester id must be a Meetup member id', async () => {
      await expect(repo.addTester("1' OR '1", LEAD)).rejects.toThrow();
      await expect(repo.addTester('0', LEAD)).rejects.toThrow();
      await expect(repo.testers()).resolves.toEqual([]);
    });

    it('removing a tester keeps the history', async () => {
      await repo.addTester('12345', LEAD);
      await expect(repo.removeTester('12345', OTHER)).resolves.toBe(true);
      await expect(repo.removeTester('12345', OTHER)).resolves.toBe(false);
      await expect(repo.isTester('12345')).resolves.toBe(false);
      const { rows } = await pool.query(
        'SELECT meetup_member_id, action, actor_discord_id FROM beta_tester_events ORDER BY id',
      );
      expect(rows).toEqual([
        { meetup_member_id: '12345', action: 'add', actor_discord_id: LEAD },
        {
          meetup_member_id: '12345',
          action: 'remove',
          actor_discord_id: OTHER,
        },
      ]);
    });

    it('both histories are append-only', async () => {
      await repo.set(KEY, { stage: 'beta', percent: 0 }, 0, LEAD);
      await repo.addTester('12345', LEAD);
      for (const table of ['feature_flag_events', 'beta_tester_events']) {
        // eslint-disable-next-line no-await-in-loop -- one table at a time
        await expect(
          pool.query(`UPDATE ${table} SET at = now()`),
        ).rejects.toThrow(/append-only/);
        // eslint-disable-next-line no-await-in-loop -- one table at a time
        await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow(
          /append-only/,
        );
      }
    });

    it('the schema can be ensured twice', async () => {
      await repo.set(KEY, { stage: 'beta', percent: 0 }, 0, LEAD);
      await ensureFeatureFlagSchema(pool);
      await expect(repo.get(KEY)).resolves.toMatchObject({ stage: 'beta' });
    });

    it('a second boot holds nothing stronger than AccessShareLock', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(FEATURE_FLAG_SCHEMA_SQL);
        const locks = await client.query<{ name: string; mode: string }>(
          `SELECT c.relname AS name, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = pg_backend_pid()
              AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`,
        );
        expect(
          locks.rows
            .map((r) => `${r.name}:${r.mode}`)
            .filter((l) => !l.endsWith(':AccessShareLock')),
        ).toEqual([]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('ensure waits on the schema advisory lock and fails with a lock timeout', async () => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [
          DASHBOARD_LOCK_CLASS,
          SCHEMA_LOCK_KEY,
        ]);
        await expect(
          ensureFeatureFlagSchema(pool, { lockTimeoutMs: 200 }),
        ).rejects.toThrow(/lock timeout/);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });
  },
);
