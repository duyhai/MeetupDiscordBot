import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  PostgresHostingPathRepository,
  ensureHostingPathSchema,
} from '../../src/lib/repositories/postgresHostingPathRepository.js';
import { QUIZ_VERSION } from '../../src/lib/hostingPath/quiz.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresHostingPathRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresHostingPathRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('hosting_path');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
      });
      await ensureHostingPathSchema(pool);
      // Twice: the schema is idempotent.
      await ensureHostingPathSchema(pool);
    });

    beforeEach(async () => {
      await pool.query('TRUNCATE hosting_quiz_passes');
      repo = new PostgresHostingPathRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('nobody has passed at first, and a pass is only that member’s', async () => {
      await expect(repo.hasPassed('4242')).resolves.toBe(false);
      await repo.recordPass('4242', 1);
      await expect(repo.hasPassed('4242')).resolves.toBe(true);
      await expect(repo.hasPassed('4243')).resolves.toBe(false);
    });

    it('recording twice keeps one row and the first time', async () => {
      await pool.query(
        `INSERT INTO hosting_quiz_passes (meetup_member_id, quiz_version, passed_at)
         VALUES ('4242', 1, '2026-01-02T03:04:05Z')`,
      );
      await repo.recordPass('4242', 1);
      const { rows } = await pool.query<{ passed_at: Date }>(
        'SELECT passed_at FROM hosting_quiz_passes',
      );
      expect(rows.map((r) => r.passed_at.toISOString())).toEqual([
        '2026-01-02T03:04:05.000Z',
      ]);
    });

    it('a pass on an older version still counts, and a new version gets its own row', async () => {
      await repo.recordPass('4242', 1);
      await repo.recordPass('4242', 2);
      const { rows } = await pool.query(
        'SELECT quiz_version FROM hosting_quiz_passes ORDER BY quiz_version',
      );
      expect(rows).toEqual([{ quiz_version: 1 }, { quiz_version: 2 }]);
      await pool.query(
        'DELETE FROM hosting_quiz_passes WHERE quiz_version = 2',
      );
      await expect(repo.hasPassed('4242')).resolves.toBe(true);
    });

    it('someone who passed the 8-question quiz (version 1) still counts as passed', async () => {
      await repo.recordPass('4242', 1);
      expect(QUIZ_VERSION).toBe(2);
      await expect(repo.hasPassed('4242')).resolves.toBe(true);
      const { rows } = await pool.query(
        'SELECT quiz_version FROM hosting_quiz_passes',
      );
      expect(rows).toEqual([{ quiz_version: 1 }]);
    });

    it('a value that is not a Meetup id is never passed and never stored', async () => {
      await expect(repo.hasPassed("1' OR '1'='1")).resolves.toBe(false);
      await expect(repo.recordPass('abc', 1)).rejects.toThrow(RangeError);
    });
  },
);
