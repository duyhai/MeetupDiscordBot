import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresDropOutRepository } from '../../src/lib/repositories/postgresDropOutRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresDropOutRepository.instance',
  () => {
    let schema: { drop(): Promise<void> };
    let client: pg.Client;

    beforeAll(async () => {
      // Before any pool exists, so the shared one lands in the empty schema.
      schema = await useIsolatedSchema('dropout_instance');
      client = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
    });

    afterAll(async () => {
      await client?.end();
      await schema?.drop();
    });

    it('makes its tables and the audit’s on an empty schema, and tries again after a failure', async () => {
      // A view in the way: the index on the table of that name fails.
      await client.query('CREATE VIEW event_rsvp_watch AS SELECT 1 AS n');
      await expect(PostgresDropOutRepository.instance()).rejects.toThrow();
      await client.query('DROP VIEW event_rsvp_watch');

      const repo = await PostgresDropOutRepository.instance();
      expect(await PostgresDropOutRepository.instance()).toBe(repo);
      const now = new Date('2030-01-10T03:00:00Z');
      expect(await repo.forgetGone(now)).toBe(0);
      await repo.prune(now);
      expect(
        await repo.dropOutsOf('311000001', {
          startsAt: now,
          goingNow: new Set(),
        }),
      ).toMatchObject({ state: 'not-watched' });
    });
  },
);
