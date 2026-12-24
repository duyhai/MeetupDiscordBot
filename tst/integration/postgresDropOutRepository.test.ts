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

import { GoingRead, trackDropOuts } from '../../src/lib/eventAudit/dropOuts.js';
import {
  EventObservation,
  NewEventChange,
} from '../../src/lib/eventAudit/types.js';
import {
  PostgresDropOutRepository,
  ensureDropOutSchema,
} from '../../src/lib/repositories/postgresDropOutRepository.js';
import {
  PostgresEventAuditRepository,
  ensureEventAuditSchema,
} from '../../src/lib/repositories/postgresEventAuditRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const EVENT = '311000001';
const START = new Date('2030-01-10T03:00:00Z');
const h = (hours: number) => new Date(START.getTime() + hours * 3_600_000);

const read = (
  at: number,
  going: string[],
  overrides: Partial<GoingRead> = {},
): GoingRead => ({
  eventId: EVENT,
  startAt: START,
  from: h(at),
  to: new Date(h(at).getTime() + 1000),
  going: new Set(going),
  waiting: new Set(),
  confirmed: true,
  ...overrides,
});

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresDropOutRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresDropOutRepository;
    let audit: PostgresEventAuditRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('dropouts');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureEventAuditSchema(pool);
      // Two processes starting together, then a restart.
      await Promise.all([ensureDropOutSchema(pool), ensureDropOutSchema(pool)]);
      await ensureDropOutSchema(pool);
      repo = new PostgresDropOutRepository(pool);
      audit = new PostgresEventAuditRepository(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_rsvp_watch, event_rsvp_going, event_drop_outs,
           event_changes, event_audit_state, event_snapshots, event_audit_runs`,
      );
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const countOf = async (table: string) => {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM ${table}`,
      );
      return Number(rows[0].n);
    };

    const observed = (
      overrides: Partial<EventObservation> = {},
    ): EventObservation => ({
      eventId: EVENT,
      title: 'Sample games',
      status: 'ACTIVE',
      startAt: START,
      createdAt: null,
      duration: null,
      eventUrl: null,
      venueId: null,
      photoId: null,
      hosts: [],
      rsvpYes: 2,
      waitlist: 0,
      rsvpsClosed: false,
      lastEditedAt: null,
      ...overrides,
    });
    const change: Omit<NewEventChange, 'kind'> = {
      eventId: EVENT,
      oldValue: null,
      newValue: null,
      title: 'Sample games',
      startAt: START,
      eventUrl: null,
      hosts: [],
      rsvpYes: 2,
      waitlist: 0,
    };

    /** One audit run over the event as given, at `at`. */
    const auditRun = (
      at: Date,
      overrides: Partial<EventObservation>,
      changes: NewEventChange[] = [],
      deletedEventIds: string[] = [],
    ) =>
      audit.saveRun({
        startedAt: at,
        finishedAt: at,
        requestedBy: 'job',
        listed: 1,
        confirmed: 0,
        observations: deletedEventIds.length > 0 ? [] : [observed(overrides)],
        deletedEventIds,
        unconfirmedEventIds: [],
        changes,
      });

    it('keeps who left and the two reads around it; coming back clears it', async () => {
      await repo.save(read(-51, ['1001', '1002']));
      expect(await repo.save(read(-20, ['1001', '1002', '1003']))).toEqual({
        dropOuts: 0,
      });
      expect(await repo.save(read(-19, ['1001', '1002']))).toEqual({
        dropOuts: 1,
      });
      expect(await repo.dropOutsOf(EVENT, { startsAt: START })).toEqual({
        watchedSince: h(-51),
        lastReadAt: read(-19, []).to,
        state: 'partial',
        dropOuts: [
          {
            memberId: '1003',
            lastGoingAt: h(-20),
            goneBy: read(-19, []).to,
            timing: 'inside',
            movedAt: null,
            isHost: false,
            joinedAfter: read(-51, []).to,
          },
        ],
      });
      // Still gone: the times do not move.
      await repo.save(read(-18, ['1001', '1002']));
      expect(
        (await repo.dropOutsOf(EVENT, { startsAt: START })).dropOuts,
      ).toMatchObject([{ lastGoingAt: h(-20) }]);
      await repo.save(read(-17, ['1001', '1002', '1003']));
      expect(
        (await repo.dropOutsOf(EVENT, { startsAt: START })).dropOuts,
      ).toEqual([]);
    });

    it('a read not believed, or older than the stored one, changes nothing', async () => {
      await repo.save(read(-20, ['1001', '1002']));
      expect(await repo.save(read(-19, []))).toBeUndefined();
      expect(await repo.save(read(-21, ['1001']))).toBeUndefined();
      expect(await countOf('event_drop_outs')).toBe(0);
      expect(await countOf('event_rsvp_going')).toBe(2);
      expect((await repo.watched([EVENT])).get(EVENT)?.lastReadAt).toEqual(
        read(-20, []).to,
      );
    });

    it('two saves of one event at once: one is taken, nothing is doubled', async () => {
      await repo.save(read(-20, ['1001', '1002']));
      await Promise.all([
        repo.save(read(-19, ['1001'])),
        repo.save(read(-19, ['1001'])),
      ]);
      expect(await countOf('event_drop_outs')).toBe(1);
      expect(await countOf('event_rsvp_going')).toBe(1);
    });

    it('the read after the start catches the last hour and drops the going list', async () => {
      await repo.save(read(-0.5, ['1001', '1002']));
      await repo.save(read(0.5, ['1001']));
      expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
      expect(await countOf('event_rsvp_going')).toBe(0);
      expect(
        (await repo.dropOutsOf(EVENT, { startsAt: START })).dropOuts,
      ).toMatchObject([{ memberId: '1002', lastGoingAt: h(-0.5) }]);
    });

    const dropOutsNow = async () =>
      (await repo.dropOutsOf(EVENT, { startsAt: START })).dropOuts;
    /** 1001 leaves between -47 and -46; the rest stay. */
    const oneLeaves = async () => {
      await repo.save(read(-51, ['1001', '1002']));
      await repo.save(read(-47, ['1001', '1002']));
      await repo.save(read(-46, ['1002']));
    };

    it('a move of the start or the venue is noted however early it was seen', async () => {
      await auditRun(h(-80), { startAt: h(-10), venueId: '27' });
      await auditRun(h(-79), { startAt: START, venueId: '27' });
      await oneLeaves();
      expect(await dropOutsNow()).toMatchObject([
        { memberId: '1001', movedAt: h(-79) },
      ]);
      await pool.query('TRUNCATE event_rsvp_watch CASCADE');
      await auditRun(h(-60), { startAt: START, venueId: '28' });
      await oneLeaves();
      expect(await dropOutsNow()).toMatchObject([{ movedAt: h(-60) }]);
    });

    it('nothing moved, or only another event, is no move', async () => {
      await auditRun(h(-80), {});
      await auditRun(h(-79), { title: 'A new name' });
      await auditRun(h(-78), { eventId: '311000002' });
      await auditRun(h(-77), { eventId: '311000002', startAt: h(5) });
      await oneLeaves();
      expect(await dropOutsNow()).toMatchObject([{ movedAt: null }]);
    });

    it('marks someone who hosted the event while it was watched', async () => {
      await auditRun(h(-51.1), {
        hosts: [{ id: '1001', name: 'Sample Host' }],
      });
      await auditRun(h(-46.1), {
        hosts: [{ id: '1002', name: 'Sample Host' }],
      });
      await oneLeaves();
      expect(await dropOutsNow()).toMatchObject([
        { memberId: '1001', isHost: true },
      ]);
      await repo.save(read(-45, ['1002', '1003', '1004', '1005', '1006']));
      await repo.save(read(-44, ['1002', '1003', '1004', '1005']));
      expect((await dropOutsNow()).map((d) => [d.memberId, d.isHost])).toEqual([
        ['1006', false],
        ['1001', true],
      ]);
    });

    it('a read that began before the stored one ended is refused', async () => {
      await repo.save(read(-20, ['1001', '1002'], { to: h(-19) }));
      expect(await repo.save(read(-19.5, ['1001']))).toBeUndefined();
      expect(await countOf('event_drop_outs')).toBe(0);
    });

    it('a new start is stored, and the read after the start counts for that start', async () => {
      await repo.save(read(-1, ['1001', '1002', '1003']));
      await repo.save(read(0.5, ['1001', '1002', '1003']));
      expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
      const moved = { startAt: h(10) };
      await repo.save(read(1, ['1001', '1002', '1003'], moved));
      expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(false);
      await repo.save(read(2, ['1001', '1002'], moved));
      await repo.save(read(3, ['1001'], moved));
      const rows = await pool.query(
        'SELECT member_id, start_at, moved_at FROM event_drop_outs ORDER BY member_id',
      );
      // The start they knew is the new one, and it did not move again.
      expect(rows.rows).toEqual([
        { member_id: '1002', start_at: h(10), moved_at: null },
        { member_id: '1003', start_at: h(10), moved_at: null },
      ]);
    });

    it('joining the waitlist again is not coming back', async () => {
      await oneLeaves();
      await repo.save(read(-45, ['1002'], { waiting: new Set(['1001']) }));
      expect(await dropOutsNow()).toHaveLength(1);
    });

    describe('state', () => {
      const state = async () =>
        (await repo.dropOutsOf(EVENT, { startsAt: START })).state;

      it('one good read before the line and then only failures is partial, not "nobody left"', async () => {
        expect(await state()).toBe('not-watched');
        await repo.save(read(-51, ['1001']));
        expect(await state()).toBe('partial');
      });

      it('complete with reads all the way to after the start', async () => {
        for (let at = -51; at <= 0; at += 3) {
          // eslint-disable-next-line no-await-in-loop -- in order
          await repo.save(read(at, ['1001']));
          // eslint-disable-next-line no-await-in-loop -- see above
          expect(await state()).toBe(at < 0 ? 'partial' : 'complete');
        }
      });

      it('partial with a hole in the middle', async () => {
        await repo.save(read(-51, ['1001']));
        for (let at = -40; at <= 1; at += 1) {
          // eslint-disable-next-line no-await-in-loop -- in order
          await repo.save(read(at, ['1001']));
        }
        expect(await state()).toBe('partial');
      });
    });

    describe('one odd answer blames nobody', () => {
      const ids = (n: number) =>
        Array.from({ length: n }, (_, i) => String(1001 + i));
      /** The job's step over the real store; each answer is one read of the list. */
      const step = async (
        at: number,
        rsvpYes: number,
        answers: [going: string[], waiting?: string[]][],
      ) => {
        const requests = vi.fn();
        await trackDropOuts(
          {
            now: () => h(at),
            readMeetup: (fn) =>
              fn({
                listEvents: async () => [],
                getEvent: async () => null,
                listRsvps: async (_id, onRequest) => {
                  onRequest();
                  requests();
                  const [goingNow, waiting = []] = answers.shift() ?? [[]];
                  return {
                    status: 'ACTIVE',
                    startAt: START,
                    going: new Set(goingNow),
                    waiting: new Set(waiting),
                    complete: true,
                  };
                },
              }),
            dropOuts: { enabled: async () => true, store: async () => repo },
          },
          [observed({ rsvpYes })],
        );
        return requests.mock.calls.length;
      };

      it('(a) someone skipped while the pages shifted', async () => {
        await step(-20, 110, [[ids(110)]]);
        const skipped = [...ids(110).filter((id) => id !== '1101'), '1999'];
        // The second read has them: one left page 1 for real, one joined.
        const real = [...ids(110).filter((id) => id !== '1001'), '1999'];
        expect(await step(-19, 110, [[skipped], [real]])).toBe(2);
        expect(await dropOutsNow()).toEqual([]);
        // 1001 is really gone, and the next run says so.
        await step(-18, 110, [[real], [real]]);
        expect(await dropOutsNow()).toMatchObject([{ memberId: '1001' }]);
      });

      it('(b) nobody going, one person waiting', async () => {
        await step(-20, 5, [[ids(5)]]);
        await step(-19, 0, [
          [[], ['1999']],
          [[], ['1999']],
        ]);
        expect(await dropOutsNow()).toEqual([]);
        expect(await countOf('event_rsvp_going')).toBe(5);
      });

      it('(c) a short answer the listing agrees with, once or twice', async () => {
        await step(-20, 40, [[ids(40)]]);
        await step(-19, 1, [[ids(1)], [ids(40)]]);
        expect(await dropOutsNow()).toEqual([]);
        await step(-18, 1, [[ids(1)], [ids(1)]]);
        expect(await dropOutsNow()).toEqual([]);
        expect(await repo.dropOutsOf(EVENT, { startsAt: START })).toMatchObject(
          { state: 'partial', lastReadAt: h(-19) },
        );
        // Back to normal: compared with the last believed list.
        await step(-17, 39, [[ids(39)], [ids(39)]]);
        expect(await dropOutsNow()).toMatchObject([{ memberId: '1040' }]);
      });
    });

    it('nothing is said about an event cancelled or deleted, even before its rows are gone', async () => {
      await auditRun(h(-51.1), {});
      await oneLeaves();
      expect(await dropOutsNow()).toHaveLength(1);
      await auditRun(h(-45), { status: 'CANCELLED' });
      expect(await repo.dropOutsOf(EVENT, { startsAt: START })).toEqual({
        state: 'not-watched',
        watchedSince: null,
        lastReadAt: null,
        dropOuts: [],
      });
    });

    it('cancelled and restored: what was kept before is forgotten, and the watch starts again', async () => {
      await oneLeaves();
      await auditRun(h(-45), { status: 'CANCELLED' }, [
        { ...change, kind: 'cancelled' },
      ]);
      await auditRun(h(-44), {});
      expect(await dropOutsNow()).toEqual([]);
      expect(await repo.forgetGone(h(-44))).toBe(1);
      await repo.save(read(-43.9, ['1002']));
      expect(await repo.forgetGone(h(-43))).toBe(0);
      expect(
        (await repo.dropOutsOf(EVENT, { startsAt: START })).watchedSince,
      ).toEqual(h(-43.9));
    });

    it('forget drops everything about one event', async () => {
      await oneLeaves();
      await repo.forget(EVENT);
      expect(await countOf('event_rsvp_watch')).toBe(0);
      expect(await countOf('event_drop_outs')).toBe(0);
    });

    it('forgets a cancelled, deleted or far-moved event, and keeps the rest', async () => {
      const now = h(-18);
      const watched = async () => {
        await repo.save(read(-20, ['1001', '1002']));
        await repo.save(read(-19, ['1001']));
        const gone = await repo.forgetGone(now);
        const left = await countOf('event_drop_outs');
        await pool.query('TRUNCATE event_rsvp_watch CASCADE');
        return [gone, left];
      };
      await auditRun(h(-18.4), { title: 'A new name' });
      expect(await watched()).toEqual([0, 1]);
      await auditRun(h(-18.3), { status: 'CANCELLED' });
      expect(await watched()).toEqual([1, 0]);
      await auditRun(h(-18.2), { startAt: h(24 * 7) });
      expect(await watched()).toEqual([1, 0]);
      await auditRun(h(-18.1), {}, [], [EVENT]);
      expect(await watched()).toEqual([1, 0]);
    });

    it('prunes the going list a day after the start and everything after a year', async () => {
      await repo.save(read(-20, ['1001', '1002']));
      await repo.save(read(-19, ['1001']));
      await repo.prune(h(23));
      expect(await countOf('event_rsvp_going')).toBe(1);
      await repo.prune(h(25));
      expect(await countOf('event_rsvp_going')).toBe(0);
      await repo.prune(h(364 * 24));
      expect(await countOf('event_drop_outs')).toBe(1);
      await repo.prune(h(366 * 24));
      expect(await countOf('event_drop_outs')).toBe(0);
      expect(await countOf('event_rsvp_watch')).toBe(0);
    });
  },
);
