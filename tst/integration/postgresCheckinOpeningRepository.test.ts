import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  PostgresCheckinOpeningRepository,
  ensureCheckinOpeningSchema,
} from '../../src/lib/repositories/postgresCheckinOpeningRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCheckinOpeningRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCheckinOpeningRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('checkin_opening');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 8,
      });
      // Two processes starting together, and a restart.
      await Promise.all([
        ensureCheckinOpeningSchema(pool),
        ensureCheckinOpeningSchema(pool),
      ]);
      await ensureCheckinOpeningSchema(pool);
    });

    beforeEach(async () => {
      await pool.query('TRUNCATE event_checkin_opening_messages');
      repo = new PostgresCheckinOpeningRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('one claim per event and host, for good', async () => {
      await expect(repo.claim('900', '4242')).resolves.toBe(true);
      await expect(repo.claim('900', '4242')).resolves.toBe(false);
      await expect(repo.claim('900', '4343')).resolves.toBe(true);
      await expect(repo.claim('901', '4242')).resolves.toBe(true);
      await expect(repo.told('900')).resolves.toEqual(
        new Set(['4242', '4343']),
      );
      await expect(repo.told('902')).resolves.toEqual(new Set());
    });

    it('many callers at once: exactly one may send', async () => {
      const won = await Promise.all(
        Array.from({ length: 12 }, () => repo.claim('900', '4242')),
      );
      expect(won.filter(Boolean)).toHaveLength(1);
    });

    it('takes only Meetup ids', async () => {
      await expect(repo.claim('900', 'x')).rejects.toThrow(RangeError);
      await expect(repo.claim('', '4242')).rejects.toThrow(RangeError);
    });
  },
);
