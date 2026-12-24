import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { GoingRead } from '../../src/lib/eventAudit/dropOuts.js';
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

    /** One audit run over the event as given, at `at`. */
    const auditRun = (
      at: Date,
      overrides: Partial<EventObservation>,
      changes: NewEventChange[] = [],
      deletedEventIds: string[] = [],
    ) => {
      const observation: EventObservation = {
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
      };
      return audit.saveRun({
        startedAt: at,
        finishedAt: at,
        requestedBy: 'job',
        listed: 1,
        confirmed: 0,
        observations: deletedEventIds.length > 0 ? [] : [observation],
        deletedEventIds,
        unconfirmedEventIds: [],
        changes,
      });
    };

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
        coversWindow: true,
        dropOuts: [
          {
            memberId: '1003',
            lastGoingAt: h(-20),
            goneBy: read(-19, []).to,
            timing: 'inside',
            eventMoved: false,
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

    it('a short-notice move in the audit trail is noted on who left after it', async () => {
      const moved = (at: Date) =>
        auditRun(at, {}, [
          {
            eventId: EVENT,
            kind: 'start_moved',
            oldValue: null,
            newValue: null,
            title: 'Sample games',
            startAt: START,
            eventUrl: null,
            hosts: [],
            rsvpYes: 2,
            waitlist: 0,
          },
        ]);
      const eventMoved = async () => {
        await repo.save(read(-20, ['1001', '1002']));
        await repo.save(read(-19, ['1001']));
        const { dropOuts } = await repo.dropOutsOf(EVENT, { startsAt: START });
        await pool.query('TRUNCATE event_rsvp_watch CASCADE');
        return dropOuts.map((d) => d.eventMoved);
      };
      await moved(h(-100));
      expect(await eventMoved()).toEqual([false]);
      await moved(h(-30));
      expect(await eventMoved()).toEqual([true]);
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
