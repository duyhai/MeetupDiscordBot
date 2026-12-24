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
  readTwice: true,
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

    const dropOutsNow = async () =>
      (
        await repo.dropOutsOf(EVENT, {
          startsAt: START,
          goingNow: new Set(),
        })
      ).dropOuts;
    const named = async () => (await dropOutsNow()).map((d) => d.memberId);

    it('names who left once two hourly reads agree, with the first two times; coming back clears it', async () => {
      await repo.save(read(-51, ['1001', '1002']));
      await repo.save(read(-20, ['1001', '1002', '1003']));
      expect(await repo.save(read(-19, ['1001', '1002']))).toEqual({
        dropOuts: 0,
      });
      expect(await named()).toEqual([]);
      // Still looked for, so that the next read is made twice.
      expect((await repo.watched([EVENT])).get(EVENT)?.going).toEqual(
        new Set(['1001', '1002', '1003']),
      );
      expect(await repo.save(read(-18, ['1001', '1002']))).toEqual({
        dropOuts: 1,
      });
      expect(
        await repo.dropOutsOf(EVENT, { startsAt: START, goingNow: new Set() }),
      ).toEqual({
        watchedSince: h(-51),
        lastReadAt: read(-18, []).to,
        state: 'partial',
        dropOuts: [
          {
            memberId: '1003',
            lastGoingAt: h(-20),
            goneBy: read(-19, []).to,
            timing: 'inside',
            movedAt: null,
            joinedAfter: read(-51, []).to,
          },
        ],
      });
      await repo.save(read(-17, ['1001', '1002']));
      expect(await dropOutsNow()).toMatchObject([{ lastGoingAt: h(-20) }]);
      await repo.save(read(-16, ['1001', '1002', '1003']));
      expect(await named()).toEqual([]);
    });

    it('missing from one hourly read, then back or on the waitlist: never named', async () => {
      await repo.save(read(-20, ['1001', '1002', '1003']));
      await repo.save(read(-19, ['1002', '1003']));
      await repo.save(read(-18, ['1001', '1002', '1003']));
      await repo.save(read(-17, ['1001', '1002']));
      await repo.save(
        read(-16, ['1001', '1002'], { waiting: new Set(['1003']) }),
      );
      await repo.save(read(-15, ['1001', '1002']));
      expect(await named()).toEqual([]);
      expect(await countOf('event_drop_outs')).toBe(0);
    });

    it('missing before and back again keeps when they joined', async () => {
      await repo.save(read(-20, ['1001', '1002']));
      await repo.save(read(-19, ['1002']));
      await repo.save(read(-18, ['1001', '1002']));
      await repo.save(read(-17, ['1002']));
      await repo.save(read(-16, ['1002']));
      expect(await dropOutsNow()).toMatchObject([
        { memberId: '1001', joinedAfter: null, lastGoingAt: h(-18) },
      ]);
    });

    it('gone before the 2-day line of the start they knew: nothing, though the event then moved earlier', async () => {
      await repo.save(read(-51, ['1001', '1002']));
      await repo.save(read(-50, ['1001', '1002']));
      // Gone by -49: by the start they knew, before the 2-day line.
      await repo.save(read(-49, ['1002']));
      await repo.save(read(-47.9, ['1002'], { startAt: h(-24) }));
      const early = await repo.dropOutsOf(EVENT, {
        startsAt: h(-24),
        goingNow: new Set(),
      });
      expect(early.dropOuts).toEqual([]);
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
      // One read taken, so not two that agree.
      expect(await named()).toEqual([]);
    });

    describe('the read after the start', () => {
      it('ends the watch when nobody is missing', async () => {
        await repo.save(read(-0.5, ['1001', '1002']));
        await repo.save(read(0.5, ['1001', '1002']));
        expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
        expect(await countOf('event_rsvp_going')).toBe(0);
      });

      it('does not end it when someone is: the next read decides', async () => {
        await repo.save(read(-0.5, ['1001', '1002', '1003']));
        await repo.save(read(0.1, ['1001', '1003']));
        expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(false);
        expect(await named()).toEqual([]);
        // 1003 was there when it began; leaving now is no drop-out.
        await repo.save(read(1.1, ['1001']));
        expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
        expect(await countOf('event_rsvp_going')).toBe(0);
        expect(await dropOutsNow()).toMatchObject([
          { memberId: '1002', lastGoingAt: h(-0.5), timing: 'after-start' },
        ]);
      });

      it('left out of it, and on the next one: nobody named', async () => {
        await repo.save(read(-0.5, ['1001', '1002']));
        await repo.save(read(0.1, ['1001']));
        await repo.save(read(1.1, ['1001', '1002']));
        expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
        expect(await named()).toEqual([]);
        expect(await countOf('event_drop_outs')).toBe(0);
      });

      it('with no second answer, nobody is named and nothing stays', async () => {
        await repo.save(read(-0.5, ['1001', '1002']));
        await repo.save(read(0.1, ['1001']));
        expect(
          await repo.dropOutsOf(EVENT, {
            startsAt: START,
            goingNow: new Set(),
          }),
        ).toMatchObject({ state: 'partial', dropOuts: [] });
        await repo.prune(h(25));
        expect(await countOf('event_drop_outs')).toBe(0);
        expect(await countOf('event_rsvp_going')).toBe(0);
      });
    });

    /** 1001 leaves between -47 and -46; the rest stay. */
    const oneLeaves = async () => {
      await repo.save(read(-51, ['1001', '1002']));
      await repo.save(read(-47, ['1001', '1002']));
      await repo.save(read(-46, ['1002']));
      await repo.save(read(-45.9, ['1002']));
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

    it('leaves out who hosted the event while it was watched', async () => {
      await auditRun(h(-51.1), {
        hosts: [{ id: '1001', name: 'Sample Host' }],
      });
      await auditRun(h(-46.1), {
        hosts: [{ id: '1002', name: 'Sample Host' }],
      });
      await oneLeaves();
      expect(await countOf('event_drop_outs')).toBe(1);
      expect(await named()).toEqual([]);
      await repo.save(read(-45, ['1002', '1003']));
      await repo.save(read(-44, ['1002']));
      await repo.save(read(-43, ['1002']));
      expect(await named()).toEqual(['1003']);
    });

    describe('a first read that cannot be right', () => {
      it('with nobody going starts nothing', async () => {
        expect(await repo.save(read(-51, []))).toBeUndefined();
        expect(await countOf('event_rsvp_watch')).toBe(0);
        await repo.save(read(-50, ['1001', '1002']));
        await repo.save(read(-20, ['1002']));
        await repo.save(read(-19, ['1002']));
        expect(await dropOutsNow()).toMatchObject([{ joinedAfter: null }]);
      });

      it('that the next one contradicts is dropped: the watch starts there', async () => {
        const eight = Array.from({ length: 8 }, (_, i) => String(1001 + i));
        await repo.save(read(-51, ['1001']));
        await repo.save(read(-47, eight));
        await repo.save(read(-46, eight));
        await repo.save(read(-45, eight.slice(0, 7)));
        await repo.save(read(-44, eight.slice(0, 7)));
        expect(
          await repo.dropOutsOf(EVENT, {
            startsAt: START,
            goingNow: new Set(),
          }),
        ).toMatchObject({
          watchedSince: h(-47),
          dropOuts: [{ memberId: '1008', joinedAfter: null }],
        });
      });

      it('many joining later contradicts nothing', async () => {
        const many = Array.from({ length: 30 }, (_, i) => String(1001 + i));
        await repo.save(read(-51, ['1001', '1002']));
        await repo.save(read(-50, ['1001', '1002']));
        await repo.save(read(-49, many));
        expect(
          (
            await repo.dropOutsOf(EVENT, {
              startsAt: START,
              goingNow: new Set(),
            })
          ).watchedSince,
        ).toEqual(h(-51));
      });
    });

    it('moved later after its final read: never complete, and what was named stays', async () => {
      for (let at = -51; at <= 0; at += 3) {
        // eslint-disable-next-line no-await-in-loop -- in order
        await repo.save(
          read(at, at < -40 ? ['1001', '1002', '1003'] : ['1001', '1002']),
        );
      }
      const later = { startsAt: h(4), goingNow: new Set<string>() };
      const moved = { startAt: h(4) };
      // 1002 left meanwhile, and nobody could see it.
      await repo.save(read(1, ['1001'], moved));
      await repo.save(read(3, ['1001'], moved));
      await repo.save(read(5, ['1001'], moved));
      expect((await repo.watched([EVENT])).get(EVENT)?.finished).toBe(true);
      expect(await repo.dropOutsOf(EVENT, later)).toMatchObject({
        state: 'partial',
        watchedSince: h(1),
        dropOuts: [{ memberId: '1003' }],
      });
    });

    describe('an event that began and that no listing has', () => {
      const OTHER = { eventId: '311000002' };
      const NOTHING = {
        state: 'not-watched',
        watchedSince: null,
        lastReadAt: null,
        dropOuts: [],
      };
      const said = () =>
        repo.dropOutsOf(EVENT, { startsAt: START, goingNow: new Set() });

      it('is shown until a run after the start misses it, then not, and is asked about for 3 hours', async () => {
        await auditRun(h(-46.1), {});
        await oneLeaves();
        // The hour between the start and the next run.
        await auditRun(h(-0.1), {});
        expect(await repo.unseen(h(0.5))).toEqual([]);
        expect((await said()).dropOuts).toHaveLength(1);
        await auditRun(h(0.9), OTHER);
        expect(await repo.unseen(h(0.9))).toEqual([EVENT]);
        expect(await said()).toEqual(NOTHING);
        expect(await repo.unseen(h(3.1))).toEqual([]);
        await repo.prune(h(23));
        expect(await countOf('event_rsvp_watch')).toBe(1);
        await repo.prune(h(25));
        expect(await countOf('event_rsvp_watch')).toBe(0);
      });

      it('listed, or its list read, after the start: it took place', async () => {
        await auditRun(h(-46.1), {});
        await oneLeaves();
        await auditRun(h(0.9), { status: 'PAST' });
        expect(await repo.unseen(h(0.9))).toEqual([]);
        expect((await said()).dropOuts).toHaveLength(1);

        await pool.query('TRUNCATE event_rsvp_watch, event_snapshots CASCADE');
        await auditRun(h(-46.1), {});
        await oneLeaves();
        await auditRun(h(0.9), OTHER);
        await repo.save(read(0.9, ['1002']));
        expect((await said()).dropOuts).toHaveLength(1);
        await repo.prune(h(25));
        expect((await said()).dropOuts).toHaveLength(1);
      });

      it('is asked about again while someone is still to be confirmed', async () => {
        await auditRun(h(-46.1), {});
        await repo.save(read(-0.5, ['1001', '1002']));
        await auditRun(h(0.5), OTHER);
        await repo.save(read(0.5, ['1002']));
        expect(await repo.unseen(h(1.5))).toEqual([EVENT]);
        // Its list was read, so it took place.
        expect(await said()).toMatchObject({ state: 'partial', dropOuts: [] });
        await repo.save(read(1.5, ['1002']));
        expect(await repo.unseen(h(1.6))).toEqual([]);
        expect((await said()).dropOuts).toHaveLength(1);
      });

      it('nothing is said while the audit cannot confirm it, before the start too', async () => {
        await auditRun(h(-46.1), {});
        await oneLeaves();
        await audit.saveRun({
          startedAt: h(-3),
          finishedAt: h(-3),
          requestedBy: 'job',
          listed: 0,
          confirmed: 1,
          observations: [],
          deletedEventIds: [],
          unconfirmedEventIds: [EVENT],
          changes: [],
        });
        expect(await said()).toEqual(NOTHING);
        await auditRun(h(0.5), OTHER);
        expect(await said()).toEqual(NOTHING);
        // Asked by id, it is on, and its list is read.
        await repo.save(read(0.5, ['1002']));
        expect((await said()).dropOuts).toHaveLength(1);
      });
    });

    it('adds its new columns to tables made by the first version, rows kept', async () => {
      await pool.query(
        `ALTER TABLE event_drop_outs DROP COLUMN confirmed;
         ALTER TABLE event_rsvp_watch DROP COLUMN settled;
         INSERT INTO event_rsvp_watch (event_id, start_at, first_read_at, last_read_at)
         VALUES ('${EVENT}', now(), now(), now())`,
      );
      await Promise.all([ensureDropOutSchema(pool), ensureDropOutSchema(pool)]);
      expect(
        (await pool.query('SELECT settled FROM event_rsvp_watch')).rows,
      ).toEqual([{ settled: false }]);
      expect(
        (await pool.query('SELECT confirmed FROM event_drop_outs')).rows,
      ).toEqual([]);
    });

    it('refuses an id that is no Meetup event id', async () => {
      await expect(
        repo.save({ ...read(-20, ['1001']), eventId: '311x' }),
      ).rejects.toThrow('not a Meetup event id');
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
        'SELECT member_id, start_at, moved_at, confirmed FROM event_drop_outs ORDER BY member_id',
      );
      // The start they knew is the new one, and it did not move again.
      expect(rows.rows).toEqual([
        {
          member_id: '1002',
          start_at: h(10),
          moved_at: null,
          confirmed: false,
        },
        { member_id: '1003', start_at: h(10), moved_at: null, confirmed: true },
      ]);
    });

    it('joining the waitlist again is not coming back', async () => {
      await oneLeaves();
      await repo.save(read(-45, ['1002'], { waiting: new Set(['1001']) }));
      expect(await dropOutsNow()).toHaveLength(1);
    });

    describe('state', () => {
      const state = async () =>
        (
          await repo.dropOutsOf(EVENT, {
            startsAt: START,
            goingNow: new Set(),
          })
        ).state;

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
        expect(await dropOutsNow()).toEqual([]);
        await step(-17, 110, [[real], [real]]);
        expect(await dropOutsNow()).toMatchObject([{ memberId: '1001' }]);
      });

      it('(d) the same people left out of both answers of one run', async () => {
        await step(-20, 108, [[ids(108)]]);
        await step(-19, 100, [[ids(100)], [ids(100)]]);
        expect(await dropOutsNow()).toEqual([]);
        await step(-18, 108, [[ids(108)]]);
        await step(-17, 108, [[ids(108)]]);
        expect(await dropOutsNow()).toEqual([]);
        expect(await countOf('event_drop_outs')).toBe(0);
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
        expect(
          await repo.dropOutsOf(EVENT, {
            startsAt: START,
            goingNow: new Set(),
          }),
        ).toMatchObject({ state: 'partial', lastReadAt: h(-19) });
        // Back to normal: compared with the last believed list.
        await step(-17, 39, [[ids(39)], [ids(39)]]);
        await step(-16, 39, [[ids(39)], [ids(39)]]);
        expect(await dropOutsNow()).toMatchObject([{ memberId: '1040' }]);
      });
    });

    it('nothing is said about an event cancelled or deleted, even before its rows are gone', async () => {
      await auditRun(h(-51.1), {});
      await oneLeaves();
      expect(await dropOutsNow()).toHaveLength(1);
      await auditRun(h(-45), { status: 'CANCELLED' });
      expect(
        await repo.dropOutsOf(EVENT, {
          startsAt: START,
          goingNow: new Set(),
        }),
      ).toEqual({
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
        (
          await repo.dropOutsOf(EVENT, {
            startsAt: START,
            goingNow: new Set(),
          })
        ).watchedSince,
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
        await repo.save(read(-18.5, ['1001']));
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
      await repo.save(read(-18, ['1001']));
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
