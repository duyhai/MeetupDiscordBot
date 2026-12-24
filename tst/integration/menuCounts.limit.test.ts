import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dashboardPool } from '../../src/lib/repositories/dashboardPool.js';
import { PostgresEventRequestRepository } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../../src/lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresPromotedHostRepository } from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping menu count limit integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

/** The menu's counts against a table someone else has locked. */
(POSTGRES_AVAILABLE ? describe : describe.skip)('the menu counts', () => {
  let schema: { drop(): Promise<void> };
  let locker: pg.Client;
  const limit = { timeoutMs: 200 };
  const OCT = { year: 2026, month: 10 };
  const since = new Date('2026-10-04T07:00:00Z');
  const suspensions = () => PostgresSuspensionRepository.instance();
  const identity = () => PostgresIdentityRepository.instance();

  beforeAll(async () => {
    schema = await useIsolatedSchema('menucounts');
    // Every table there first, so nothing below waits to make one.
    await PostgresNoShowWorkspaceRepository.instance();
    await PostgresEventRequestRepository.instance();
    await PostgresPromotedHostRepository.instance();
    await suspensions();
    await identity();
    locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
  });

  afterAll(async () => {
    await locker.end();
    await (await dashboardPool()).end();
    const pools = [await suspensions(), await identity()] as unknown as {
      pool: pg.Pool;
    }[];
    await Promise.all(pools.map(({ pool }) => pool.end()));
    await schema.drop();
  });

  it.each([
    [
      'noshow_workspace_rows',
      async () =>
        (await PostgresNoShowWorkspaceRepository.instance()).statusCounts(
          [OCT],
          limit,
        ),
    ],
    [
      'suspension_records',
      async () =>
        (await suspensions()).countEndingBy('2026-10-05', '2026-10-11', limit),
    ],
    [
      'member_identity_changes',
      async () => (await identity()).countChangesSince(since, limit),
    ],
    [
      'event_requests',
      async () =>
        (await PostgresEventRequestRepository.instance()).countByStatus(limit),
    ],
    [
      'promoted_hosts',
      async () => (await PostgresPromotedHostRepository.instance()).list(limit),
    ],
  ])(
    'a locked %s ends the count, frees its connection, and works again after',
    async (table, count) => {
      await locker.query('BEGIN');
      await locker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      try {
        const started = Date.now();
        // 57014: canceling statement due to statement timeout.
        await expect(count()).rejects.toMatchObject({ code: '57014' });
        expect(Date.now() - started).toBeLessThan(2_000);
        const waiting = await locker.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE NOT granted AND relation = $1::regclass`,
          [table],
        );
        expect(waiting.rows[0].n).toBe(0);
      } finally {
        await locker.query('ROLLBACK');
      }
      await count();
    },
  );

  it('the short limit stays with the count: the next read on that connection has its own', async () => {
    const pool = await dashboardPool();
    await (await PostgresPromotedHostRepository.instance()).list(limit);
    const { rows } = await pool.query<{ statement_timeout: string }>(
      'SHOW statement_timeout',
    );
    expect(rows[0].statement_timeout).toBe('30s');
  });
});
