import express, { RequestHandler } from 'express';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { dashboardPool } from '../../src/lib/repositories/dashboardPool.js';
import {
  PostgresEventFeeRepository,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import { askPaymentDetails } from '../../src/web/host/paymentDetails.js';

import { closeServers, serve } from '../setup/loopbackServer.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** The menu's question on every page, with event fees Off, against a real database. */
(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'My payment details in the menu',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let locker: pg.Client;

    beforeAll(async () => {
      schema = await useIsolatedSchema('payment_details_menu');
      pool = await dashboardPool();
      locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await locker.connect();
    });

    beforeEach(async () => {
      await ensureEventFeeSchema(pool);
      await pool.query('TRUNCATE host_pay_handles');
      await new PostgresEventFeeRepository(pool).saveHandles(HOST, {
        venmo: 'sample-dee',
      });
    });

    afterEach(closeServers);

    afterAll(async () => {
      await locker?.end();
      await pool?.end();
      await schema?.drop();
    });

    /** One web dyno: the member id is a header, the answer is the page. */
    async function site() {
      const app = express();
      app.use(((req, res, next) => {
        Object.assign(res.locals, {
          sid: 'sid',
          nonce: 'nonce',
          session: {
            role: 'host',
            userId: req.get('x-member'),
            staffRoles: [],
          },
        });
        next();
      }) as RequestHandler);
      askPaymentDetails(app, {
        fees: async () => PostgresEventFeeRepository.withoutSchema(),
        features: { decide: async () => false },
      });
      app.get('/page', (_req, res) => {
        res.json({ item: res.locals.showPaymentDetails === true });
      });
      const client = await serve(app);
      return async (member: string) => {
        const from = Date.now();
        const res = await client
          .get('/page')
          .set('x-member', member)
          .expect(200);
        return {
          item: (res.body as { item: boolean }).item,
          ms: Date.now() - from,
        };
      };
    }

    it('shows for who has details saved, and only for them, also when many ask at once', async () => {
      const view = await site();
      const people = Array.from({ length: 20 }, (_, i) => String(4242 + i));
      const answers = await Promise.all(people.map(view));
      expect(answers.map(({ item }) => item)).toEqual(
        people.map((id) => id === HOST),
      );
    });

    it('a locked table: another read answers soon, and every connection comes back', async () => {
      const view = await site();
      await locker.query('BEGIN');
      await locker.query(
        'LOCK TABLE host_pay_handles IN ACCESS EXCLUSIVE MODE',
      );
      try {
        const people = Array.from({ length: 10 }, (_, i) => String(4242 + i));
        const pages = Promise.all(people.map(view));
        await sleep(200);
        const held = pool.totalCount - pool.idleCount;
        const queued = pool.waitingCount;
        const from = Date.now();
        await pool.query('SELECT 1');
        const other = Date.now() - from;
        const answers = await pages;
        const slowest = Math.max(...answers.map(({ ms }) => ms));
        expect(held).toBeLessThanOrEqual(1);
        expect(queued).toBe(0);
        expect(other).toBeLessThan(300);
        expect(slowest).toBeLessThan(1_500);
        expect(answers.some(({ item }) => item)).toBe(false);
        // Back while the table is still locked.
        await sleep(300);
        expect(pool.idleCount).toBe(pool.totalCount);
        // And one that has just failed is not tried again on the next page.
        expect((await view(HOST)).ms).toBeLessThan(200);
      } finally {
        await locker.query('ROLLBACK');
      }
    }, 60_000);

    it('no table: nothing is saved, and the menu does not make it', async () => {
      await pool.query('DROP TABLE host_pay_handles CASCADE');
      const query = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const view = await site();
        expect((await view(HOST)).item).toBe(false);
        // Not a failed read either: nothing is saved.
        expect(
          await PostgresEventFeeRepository.withoutSchema().handlesOf(HOST, {
            timeoutMs: 500,
          }),
        ).toEqual({});
        // Without a limit (the pages about them) it is still an error.
        await expect(
          PostgresEventFeeRepository.withoutSchema().handlesOf(HOST),
        ).rejects.toMatchObject({ code: '42P01' });
        expect(
          JSON.stringify(query.mock.calls.map(([sql]) => sql)),
        ).not.toMatch(/CREATE|advisory/);
      } finally {
        query.mockRestore();
      }
      const { rows } = await pool.query<{ there: string | null }>(
        `SELECT to_regclass('host_pay_handles')::text AS there`,
      );
      expect(rows[0].there).toBeNull();
    });
  },
);
