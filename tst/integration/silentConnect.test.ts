import net from 'node:net';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

/** The app's connect limit is 40 s; the same rule, short enough to wait for. */
const CONNECT_LIMIT_MS = 6_000;
vi.mock(
  '../../src/lib/repositories/dashboardPool.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../src/lib/repositories/dashboardPool.js')
    >()),
    DASHBOARD_CONNECTION_TIMEOUT_MS: 6_000,
  }),
);

const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping silent connection integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

/**
 * A database that takes a NEW connection and never answers it, or answers
 * late: a proxy between the app and Postgres. What is already open is
 * menuCounts.limit.test.ts.
 */
(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'a connection that gets no answer while it opens',
  () => {
    let schema: { drop(): Promise<void> };
    let proxy: net.Server;
    let direct = '';
    const sockets: net.Socket[] = [];
    /** What a new connection meets: its first bytes wait this long; undefined: for ever. */
    let answerAfterMs: number | undefined = 0;
    const limit = { timeoutMs: 200 };

    const identity = () => PostgresIdentityRepository.instance();
    const suspensions = () => PostgresSuspensionRepository.instance();
    const poolOf = async (repo: Promise<unknown>) =>
      ((await repo) as { pool: pg.Pool }).pool;
    /** Closes what is idle, so the next read has to open a connection. */
    const emptied = async (pool: pg.Pool) => {
      const clients = await Promise.all(
        Array.from({ length: pool.totalCount }, () => pool.connect()),
      );
      clients.forEach((client) => client.release(true));
      await vi.waitFor(() => {
        expect(pool.totalCount).toBe(0);
      });
    };

    beforeAll(async () => {
      schema = await useIsolatedSchema('silentconnect');
      direct = process.env.DATABASE_URL ?? '';
      const target = new URL(direct);
      proxy = net.createServer((app) => {
        const wait = answerAfterMs;
        sockets.push(app);
        app.on('error', () => undefined);
        app.pause();
        if (wait === undefined) {
          return;
        }
        const timer = setTimeout(() => {
          const db = net.connect(Number(target.port), target.hostname);
          sockets.push(db);
          db.on('error', () => undefined);
          app.pipe(db);
          db.pipe(app);
          app.on('close', () => db.destroy());
        }, wait);
        app.on('close', () => clearTimeout(timer));
      });
      await new Promise<void>((resolve) => {
        proxy.listen(0, '127.0.0.1', resolve);
      });
      const through = new URL(direct);
      through.hostname = '127.0.0.1';
      through.port = String((proxy.address() as net.AddressInfo).port);
      process.env.DATABASE_URL = through.href;
      await identity();
      await suspensions();
      process.env.DATABASE_URL = direct;
    });

    afterAll(async () => {
      const pools = [await poolOf(identity()), await poolOf(suspensions())];
      sockets.forEach((socket) => socket.destroy());
      await Promise.all(pools.map((pool) => pool.end()));
      await new Promise((resolve) => {
        proxy.close(resolve);
      });
      await schema.drop();
    });

    describe.each([
      [
        'identity',
        identity,
        async () =>
          (await identity()).countChangesSince(
            new Date('2026-10-04T07:00:00Z'),
            limit,
          ),
      ],
      [
        'suspension',
        suspensions,
        async () =>
          (await suspensions()).countEndingBy(
            '2026-10-05',
            '2026-10-11',
            limit,
          ),
      ],
    ])('the %s pool', (_name, repo, count) => {
      it('drops it at the connect limit, and works again on its own', async () => {
        const pool = await poolOf(repo());
        await emptied(pool);
        answerAfterMs = undefined;
        // As many as the pool can hold, and one that has to wait for a place.
        const tries = Array.from({ length: pool.options.max + 1 }, () =>
          count().then(
            () => 'an answer',
            () => 'unknown',
          ),
        );
        expect(new Set(await Promise.all(tries))).toEqual(new Set(['unknown']));
        expect(pool.totalCount).toBe(pool.options.max);
        answerAfterMs = 0;
        await vi.waitFor(
          () => {
            // Nobody in line, and none that is still opening. The one who
            // waited may have left a good connection behind: that is fine.
            expect(pool.waitingCount).toBe(0);
            expect(pool.totalCount).toBe(pool.idleCount);
          },
          { timeout: CONNECT_LIMIT_MS + 5_000, interval: 50 },
        );
        await expect(count()).resolves.toBeDefined();
      });

      it('a slow but healthy start still works, and its connection is kept', async () => {
        const pool = await poolOf(repo());
        await emptied(pool);
        // Later than a count waits for, sooner than the connect limit.
        answerAfterMs = 2_600;
        try {
          const started = Date.now();
          expect((await pool.query('SELECT 1 AS one')).rows).toEqual([
            { one: 1 },
          ]);
          expect(Date.now() - started).toBeGreaterThanOrEqual(2_500);
          await emptied(pool);
          await expect(count()).rejects.toMatchObject({
            name: 'WorkspaceDeadlineError',
          });
          await vi.waitFor(
            () => {
              expect(pool.idleCount).toBe(1);
            },
            { timeout: 5_000, interval: 50 },
          );
          await expect(count()).resolves.toBeDefined();
          expect(pool.totalCount).toBe(1);
        } finally {
          answerAfterMs = 0;
        }
      });
    });
  },
);
