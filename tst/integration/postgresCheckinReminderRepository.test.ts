import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  DASHBOARD_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
} from '../../src/lib/repositories/dashboardPool.js';
import {
  PostgresCheckinReminderRepository,
  ensureCheckinReminderSchema,
} from '../../src/lib/repositories/postgresCheckinReminderRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCheckinReminderRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCheckinReminderRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('checkin_reminder');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 8,
      });
      // Two processes starting together, and a restart.
      await Promise.all([
        ensureCheckinReminderSchema(pool),
        ensureCheckinReminderSchema(pool),
      ]);
      await ensureCheckinReminderSchema(pool);
    });

    beforeEach(async () => {
      await pool.query('TRUNCATE checkin_reminder_choices');
      repo = new PostgresCheckinReminderRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('no row means On; the last choice counts, one row per member', async () => {
      await expect(repo.stopped('4242')).resolves.toBe(false);
      await repo.choose('4242', true);
      await repo.choose('4242', true);
      await expect(repo.stopped('4242')).resolves.toBe(true);
      await expect(repo.stopped('4343')).resolves.toBe(false);
      await repo.choose('4242', false);
      await expect(repo.stopped('4242')).resolves.toBe(false);
      const { rows } = await pool.query(
        'SELECT member_id, stopped FROM checkin_reminder_choices',
      );
      expect(rows).toEqual([{ member_id: '4242', stopped: false }]);
    });

    it('a second process sees a choice at once', async () => {
      const other = new PostgresCheckinReminderRepository(pool);
      await expect(other.stopped('4242')).resolves.toBe(false);
      await repo.choose('4242', true);
      await expect(other.stopped('4242')).resolves.toBe(true);
    });

    it('many presses at once leave one row', async () => {
      await Promise.all(
        Array.from({ length: 12 }, () => repo.choose('4242', true)),
      );
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n FROM checkin_reminder_choices',
      );
      expect(rows).toEqual([{ n: 1 }]);
    });

    it('takes only Meetup ids', async () => {
      await expect(repo.choose('x', true)).rejects.toThrow(RangeError);
      await expect(repo.choose('', true)).rejects.toThrow(RangeError);
    });

    it('when the table is there, set-up waits for no lock', async () => {
      const busy = await pool.connect();
      try {
        await busy.query('BEGIN');
        await busy.query('SELECT pg_advisory_xact_lock($1, $2)', [
          DASHBOARD_LOCK_CLASS,
          SCHEMA_LOCK_KEY,
        ]);
        await busy.query(
          'LOCK TABLE checkin_reminder_choices IN ACCESS EXCLUSIVE MODE',
        );
        const done = await Promise.race([
          ensureCheckinReminderSchema(pool).then(() => 'done'),
          new Promise((resolve) => {
            setTimeout(() => resolve('waiting'), 2_000);
          }),
        ]);
        expect(done).toBe('done');
      } finally {
        await busy.query('ROLLBACK');
        busy.release();
      }
    });
  },
);
