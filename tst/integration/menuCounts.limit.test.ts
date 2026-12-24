import net from 'node:net';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  dashboardPool,
  limitedRead,
} from '../../src/lib/repositories/dashboardPool.js';
import { PostgresEventRequestRepository } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../../src/lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresPromotedHostRepository } from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import { viewerMeetupIds } from '../../src/web/routes/viewerMeetupIds.js';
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
    // Home's own reads.
    [
      'noshow_workspace_months',
      async () =>
        (await PostgresNoShowWorkspaceRepository.instance()).monthState(
          OCT,
          limit,
        ),
    ],
    [
      'event_requests',
      async () =>
        (await PostgresEventRequestRepository.instance()).listByStatus(
          ['pending'],
          50,
          'oldest',
          limit,
        ),
    ],
    // Who the viewer is, for everything about co-host feedback.
    [
      'event_requests',
      async () =>
        (await PostgresEventRequestRepository.instance()).meetupIdsOf(
          '900000000000000001',
          limit,
        ),
    ],
    [
      'member_identity_changes',
      async () => (await identity()).listChangesPage({ limit: 10 }, limit),
    ],
    [
      'member_identity',
      async () =>
        (await identity()).listIdentityNames(
          [{ platform: 'discord', scopeId: '1', subjectId: '2' }],
          limit,
        ),
    ],
    [
      'meetup_identity',
      async () =>
        (await identity()).listIdentityNames(
          [{ platform: 'meetup', scopeId: '1', subjectId: '2' }],
          limit,
        ),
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

  it('Home opened three times on a locked table does not keep other pages waiting', async () => {
    const ws = await PostgresNoShowWorkspaceRepository.instance();
    const hosts = await PostgresPromotedHostRepository.instance();
    await locker.query('BEGIN');
    await locker.query(
      'LOCK TABLE noshow_workspace_rows IN ACCESS EXCLUSIVE MODE',
    );
    try {
      const homes = [1, 2, 3].map(() =>
        ws.statusCounts([OCT], limit).catch(() => 'unknown'),
      );
      const started = Date.now();
      await hosts.list();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(await Promise.all(homes)).toEqual([
        'unknown',
        'unknown',
        'unknown',
      ]);
    } finally {
      await locker.query('ROLLBACK');
    }
  });

  it('asking who three leaders are on a locked table does not keep other pages waiting', async () => {
    const hosts = await PostgresPromotedHostRepository.instance();
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE event_requests IN ACCESS EXCLUSIVE MODE');
    try {
      // What New hosts, Host requests and "Ask for feedback" all call.
      const asked = [1, 2, 3].map((n) =>
        viewerMeetupIds(
          {
            viewerMeetupId: async () => '1010',
            eventRequests: async () =>
              PostgresEventRequestRepository.instance(),
          },
          `90000000000000000${n}`,
        ).catch((error: unknown) => (error as { code?: string }).code),
      );
      const started = Date.now();
      await hosts.list();
      expect(Date.now() - started).toBeLessThan(5_000);
      // No ids at all, so no caller can take the viewer for someone else.
      expect(await Promise.all(asked)).toEqual(['57014', '57014', '57014']);
    } finally {
      await locker.query('ROLLBACK');
    }
  });

  it('a connection that goes silent is dropped, and the next read gets a new one that works', async () => {
    const target = new URL(process.env.DATABASE_URL ?? '');
    const sockets: net.Socket[] = [];
    const quiet = new Set<net.Socket>();
    // Between the app and the database: a silenced socket stays open and says nothing.
    const proxy = net.createServer((app) => {
      const db = net.connect(Number(target.port), target.hostname);
      sockets.push(app, db);
      [app, db].forEach((socket) => socket.on('error', () => undefined));
      app.on('data', (data) => {
        if (!quiet.has(app)) {
          db.write(data);
        }
      });
      db.on('data', (data) => app.write(data));
      app.on('close', () => db.destroy());
    });
    await new Promise<void>((resolve) => {
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const through = new URL(target);
    through.hostname = '127.0.0.1';
    through.port = String((proxy.address() as net.AddressInfo).port);
    const pool = new pg.Pool({ connectionString: through.href, max: 1 });
    const read = () =>
      limitedRead<{ one: number }>(pool, 'a read', limit, 'SELECT 1 AS one');
    try {
      expect((await read()).rows).toEqual([{ one: 1 }]);
      quiet.add(sockets[0]);
      const started = Date.now();
      await expect(read()).rejects.toMatchObject({
        name: 'WorkspaceDeadlineError',
      });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(pool.totalCount).toBe(0);
      expect((await read()).rows).toEqual([{ one: 1 }]);
      expect(sockets).toHaveLength(4);
    } finally {
      await pool.end();
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => {
        proxy.close(resolve);
      });
    }
  });
});
