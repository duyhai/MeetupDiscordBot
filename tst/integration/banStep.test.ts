import pg from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  BAN_EVENTS_FEES_MS,
  BanEventsDeps,
  readBanEvents,
} from '../../src/lib/bans/events.js';
import { BanServiceDeps, recordBan } from '../../src/lib/bans/service.js';
import { REFUND_LINES, RefundLine } from '../../src/lib/fees/feeRules.js';
import type { HostEvent } from '../../src/lib/hosts/hostEvents.js';
import {
  PostgresBanRepository,
  ensureBanSchema,
} from '../../src/lib/repositories/postgresBanRepository.js';
import {
  PostgresEventFeeRepository,
  ensureEventFeeSchema,
} from '../../src/lib/repositories/postgresEventFeeRepository.js';
import { DASHBOARD_STATEMENT_TIMEOUT_MS } from '../../src/lib/repositories/dashboardPool.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The step before a ban on real tables: bans, fees and payments.
const LEAD = '223456789012345678';
const WREN = '9001';

(process.env.DATABASE_URL ? describe : describe.skip)(
  'a ban of someone with an event coming up',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let bans: PostgresBanRepository;
    let fees: PostgresEventFeeRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('banstep');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
        statement_timeout: DASHBOARD_STATEMENT_TIMEOUT_MS,
      });
      await ensureBanSchema(pool);
      await ensureEventFeeSchema(pool);
      bans = new PostgresBanRepository(pool);
      fees = new PostgresEventFeeRepository(pool);
    });
    beforeEach(() => bans.deleteAllForTest());
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const EVENT: HostEvent = {
      id: '30',
      title: 'Sample Hot Pot Dinner',
      dateTime: '2027-01-15T18:30:00-08:00',
      eventUrl: 'https://www.meetup.com/sample/events/30/',
      type: 'other' as HostEvent['type'],
      counted: true,
      hosts: [{ id: WREN, name: 'Sample Wren' }],
    };
    const eventDeps = (over: Partial<BanEventsDeps> = {}): BanEventsDeps => ({
      now: () => new Date('2026-12-25T18:00:00Z'),
      live: async () => [EVENT],
      copy: async () => undefined,
      linkedMeetupId: async () => undefined,
      feesOn: async () => true,
      fees: async () => fees,
      names: async () => new Map([['1', 'Sample Bao']]),
      ...over,
    });
    const deps = (over?: Partial<BanEventsDeps>): BanServiceDeps => ({
      now: () => new Date('2026-12-25T18:00:00Z'),
      repository: async () => bans,
      moderationLog: vi.fn(async () => true),
      isLeadership: async () => true,
      eventsOf: (accounts) => readBanEvents(eventDeps(over), accounts),
    });
    const typed = {
      actor: LEAD,
      memberId: WREN,
      memberName: 'Sample Wren',
      bannedOn: '2026-12-25',
      notes: 'Sample\nnote',
    };
    const active = async () => (await bans.countByState()).active;

    it('asks with who paid, stores nothing, then Ban now stores what was typed', async () => {
      const fee = await fees.setFee(
        {
          meetupEventId: '30',
          hostMemberId: WREN,
          amountCents: 1500,
          covers: 'Food',
          payByDays: 2,
          refundLine: Object.keys(REFUND_LINES)[0] as RefundLine,
          methods: ['venmo'],
          eventStart: new Date(EVENT.dateTime),
        },
        WREN,
      );
      await pool.query(
        `INSERT INTO event_fee_payments
           (fee_id, meetup_member_id, code, state, people, amount_cents, method, said_at, settled_at)
         VALUES ($1, '1', 'BCD2', 'paid', 1, 1500, 'venmo', NULL, now()),
                ($1, '2', 'BCD3', 'says_paid', 1, 1500, 'venmo', now(), NULL)`,
        [fee.id],
      );
      const asked = await recordBan(deps(), typed);
      expect(asked).toMatchObject({
        code: 'check-events',
        events: {
          known: true,
          events: [
            {
              id: '30',
              fee: {
                own: true,
                paid: [{ id: '1', name: 'Sample Bao' }],
                paidCents: 1500,
                saysPaid: 1,
              },
            },
          ],
        },
      });
      expect(await active()).toBe(0);
      const confirm = 'confirm' in asked ? asked.confirm : undefined;
      const saved = await recordBan(deps(), { ...typed, confirm });
      const [row] = await bans.listPage({
        state: 'active',
        offset: 0,
        limit: 5,
      });
      expect(saved).toEqual({ code: 'recorded', stepsFor: row.id });
      expect(row).toMatchObject({
        memberId: WREN,
        memberName: 'Sample Wren',
        bannedOn: '2026-12-25',
        notes: 'Sample\nnote',
        recordedBy: LEAD,
      });
      // Already banned is said before their events are shown again.
      expect(await recordBan(deps(), typed)).toEqual({
        code: 'already-banned',
      });
    });

    it('two leaders press Ban now together: one ban, and the other is told', async () => {
      const both = await Promise.all(
        [1, 2].map(() =>
          recordBan(deps(), { ...typed, confirm: `events:${WREN}` }),
        ),
      );
      expect(both.map((r) => r.code).sort()).toEqual([
        'already-banned',
        'recorded',
      ]);
      expect(await active()).toBe(1);
    });

    it('a locked fees table: the events come without fees in time, and the connection comes back', async () => {
      const locker = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE event_fees IN ACCESS EXCLUSIVE MODE');
        const started = Date.now();
        const asked = await recordBan(deps(), typed);
        expect(Date.now() - started).toBeLessThan(BAN_EVENTS_FEES_MS + 1_500);
        expect(asked).toMatchObject({
          code: 'check-events',
          events: { known: true, feesKnown: false, events: [{ id: '30' }] },
        });
        // Still locked: the database itself ends the read.
        await vi.waitFor(() => expect(pool.idleCount).toBe(pool.totalCount), {
          timeout: 3_000,
          interval: 100,
        });
      } finally {
        await locker.query('ROLLBACK');
        await locker.end();
      }
    }, 30_000);

    it('lookups down: still asked, still saved, and no connection is kept', async () => {
      const down = () => Promise.reject(new Error('down'));
      const asked = await recordBan(deps({ live: down, copy: down }), typed);
      expect(asked).toMatchObject({
        code: 'check-events',
        events: { known: false },
      });
      await recordBan(deps({ live: down }), {
        ...typed,
        confirm: `events:${WREN}`,
      });
      expect(await active()).toBe(1);
      expect(pool.idleCount).toBe(pool.totalCount);
      expect(pool.waitingCount).toBe(0);
    });
  },
);
