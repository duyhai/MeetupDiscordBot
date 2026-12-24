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
  EventAuditDeps,
  runEventAuditTick,
} from '../../src/lib/eventAudit/job.js';
import { AuditMeetupReader } from '../../src/lib/eventAudit/meetup.js';
import { EventObservation } from '../../src/lib/eventAudit/types.js';
import { LogEntry } from '../../src/lib/helpers/discordLogger.js';
import { BUILD_LEASE_KEY } from '../../src/lib/reports/buildLease.js';
import {
  PostgresCohostRepository,
  ensureCohostSchema,
} from '../../src/lib/repositories/postgresCohostRepository.js';
import {
  PostgresDropOutRepository,
  ensureDropOutSchema,
} from '../../src/lib/repositories/postgresDropOutRepository.js';
import {
  PostgresEventAuditRepository,
  ensureEventAuditSchema,
} from '../../src/lib/repositories/postgresEventAuditRepository.js';
import { FakeCache } from '../web/fakeCache.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const obs = (overrides: Partial<EventObservation> = {}): EventObservation => ({
  eventId: '311000001',
  title: 'Board games',
  status: 'ACTIVE',
  startAt: new Date('2026-12-06T03:00:00Z'),
  createdAt: new Date('2026-10-01T00:00:00Z'),
  duration: 'PT2H',
  eventUrl: 'https://www.meetup.com/g/events/311000001/',
  venueId: '27',
  photoId: null,
  hosts: [{ id: '4242', name: 'Hana' }],
  rsvpYes: 20,
  waitlist: 2,
  rsvpsClosed: false,
  lastEditedAt: null,
  ...overrides,
});

/**
 * The whole job on the real repository: the tick takes the build lease, the
 * run reads a fake Meetup, writes Postgres, alerts, and the hourly rule
 * holds the next tick back.
 */
(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'event audit job end to end',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresEventAuditRepository;
    let cohosts: PostgresCohostRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('eventauditjob');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureEventAuditSchema(pool);
      await ensureCohostSchema(pool);
      await ensureDropOutSchema(pool);
      cohosts = new PostgresCohostRepository(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_changes, event_audit_state, event_snapshots, event_audit_runs,
           cohost_host_changes, event_rsvp_watch, event_rsvp_going, event_drop_outs`,
      );
      repo = new PostgresEventAuditRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    function harness(
      listed: EventObservation[],
      byId: Record<string, EventObservation | null> = {},
    ) {
      const cache = new FakeCache();
      const alerts: LogEntry[] = [];
      let now = new Date('2026-11-10T20:00:00Z');
      const listEvents = vi.fn(async () => listed);
      const getEvent = vi.fn(async (id: string) => byId[id] ?? null);
      const listRsvps = vi.fn(async () => {
        throw new Error('drop-out tracking is off here');
      });
      const reader: AuditMeetupReader = { listEvents, getEvent, listRsvps };
      const deps: EventAuditDeps = {
        now: () => now,
        cache: async () => cache,
        store: async () => repo,
        readMeetup: (fn) => fn(reader),
        alert: vi.fn(async (entry: LogEntry) => {
          alerts.push(entry);
          return true;
        }),
        siteHostChanges: async (ids, since) =>
          cohosts.hostChangesSince(ids, since),
        newLeaseValue: () => 'lease',
        dropOuts: {
          enabled: async () => false,
          store: async () => new PostgresDropOutRepository(pool),
        },
      };
      return {
        deps,
        cache,
        alerts,
        listEvents,
        getEvent,
        advance: (minutes: number) => {
          now = new Date(now.getTime() + minutes * 60_000);
        },
      };
    }

    it('drop-outs: hourly ticks see someone leave, a rename changes nothing, a cancellation forgets it', async () => {
      const start = new Date('2026-11-11T20:30:00Z');
      const event = obs({ startAt: start, rsvpYes: 1 });
      const listed = [event];
      const h = harness(listed);
      let people = ['1001', '1002'];
      const listRsvps = vi.fn(async () => ({
        status: 'ACTIVE',
        startAt: start,
        going: new Set(people),
        waiting: new Set<string>(),
        complete: true,
      }));
      const dropOuts = new PostgresDropOutRepository(pool);
      const deps: EventAuditDeps = {
        ...h.deps,
        readMeetup: (fn) =>
          fn({ listEvents: h.listEvents, getEvent: h.getEvent, listRsvps }),
        dropOuts: { enabled: async () => true, store: async () => dropOuts },
      };
      const seen = async () =>
        (
          await dropOuts.dropOutsOf(event.eventId, {
            startsAt: start,
            goingNow: new Set(),
          })
        ).dropOuts;
      const first = h.deps.now();
      await runEventAuditTick(deps);
      h.advance(15);
      await runEventAuditTick(deps);
      expect(listRsvps).toHaveBeenCalledTimes(1);

      people = ['1001'];
      listed[0] = { ...event, title: 'Board games, renamed' };
      h.advance(45);
      await runEventAuditTick(deps);
      const goneBy = h.deps.now();
      expect(await seen()).toEqual([]);
      h.advance(60);
      await runEventAuditTick(deps);
      expect(await seen()).toEqual([
        {
          memberId: '1002',
          lastGoingAt: first,
          goneBy,
          timing: 'inside',
          movedAt: null,
          joinedAfter: null,
        },
      ]);

      listed[0] = { ...event, status: 'CANCELLED' };
      h.advance(60);
      await runEventAuditTick(deps);
      expect(listRsvps).toHaveBeenCalledTimes(5);
      expect(await seen()).toEqual([]);
    });

    it.each([
      ['cancelled', obs({ status: 'CANCELLED' })],
      ['deleted', null],
      ['unanswered', new Error('502')],
    ])(
      'drop-outs: an event %s in its last hour says nothing about anyone',
      async (_what, answer) => {
        const start = new Date('2026-11-11T00:30:00Z');
        const event = obs({ startAt: start, rsvpYes: 1 });
        const listed = [event];
        const h = harness(listed);
        let people = ['1001', '1002'];
        const listRsvps = async () => ({
          status: 'ACTIVE',
          startAt: start,
          going: new Set(people),
          waiting: new Set<string>(),
          complete: true,
        });
        const getEvent = vi.fn(async () => {
          if (answer instanceof Error) {
            throw answer;
          }
          return answer;
        });
        const dropOuts = new PostgresDropOutRepository(pool);
        const deps: EventAuditDeps = {
          ...h.deps,
          readMeetup: (fn) =>
            fn({ listEvents: h.listEvents, getEvent, listRsvps }),
          dropOuts: { enabled: async () => true, store: async () => dropOuts },
        };
        const said = () =>
          dropOuts.dropOutsOf(event.eventId, {
            startsAt: start,
            goingNow: new Set(),
          });
        await runEventAuditTick(deps);
        people = ['1001'];
        while (h.deps.now().getTime() < start.getTime() - 3_600_000) {
          h.advance(60);
          // eslint-disable-next-line no-await-in-loop -- hourly ticks in order
          await runEventAuditTick(deps);
        }
        expect(h.deps.now().getTime()).toBeLessThan(start.getTime());
        expect((await said()).dropOuts).toHaveLength(1);
        expect(getEvent).not.toHaveBeenCalled();
        listed.length = 0;
        h.advance(60);
        await runEventAuditTick(deps);
        expect(h.deps.now().getTime()).toBeGreaterThan(start.getTime());
        expect(getEvent).toHaveBeenCalledTimes(1);
        expect(await said()).toMatchObject({
          state: 'not-watched',
          dropOuts: [],
        });
      },
    );

    it('baseline tick, a quiet re-tick within the hour, then a deletion an hour later', async () => {
      const a = obs();
      const b = obs({ eventId: '311000002', title: 'Hike' });
      const h = harness([a, b]);
      await runEventAuditTick(h.deps);
      expect(h.listEvents).toHaveBeenCalledTimes(1);
      expect((await repo.liveStates()).map((s) => s.eventId)).toEqual([
        '311000001',
        '311000002',
      ]);
      expect(await repo.latestSavedRun()).toMatchObject({
        listed: 2,
        changes: 0,
        requestedBy: 'job',
      });
      expect(h.cache.values.has(BUILD_LEASE_KEY)).toBe(false);

      // Fifteen minutes on: not due, so Meetup is not read and the lease is not kept.
      h.advance(15);
      await runEventAuditTick(h.deps);
      expect(h.listEvents).toHaveBeenCalledTimes(1);
      expect(h.cache.values.has(BUILD_LEASE_KEY)).toBe(false);

      // An hour on: B is gone from the listing and Meetup says it does not exist.
      h.advance(45);
      const later = harness([a], { '311000002': null });
      // The same clock and cache; the same repository.
      const now = () => h.deps.now();
      const deps = { ...later.deps, now, cache: async () => h.cache };
      await runEventAuditTick(deps);
      expect(later.getEvent).toHaveBeenCalledWith('311000002');
      const history = await repo.eventHistory('311000002');
      expect(history?.state.deletedAt).toBeInstanceOf(Date);
      expect(history?.changes.map((c) => c.kind)).toEqual(['deleted']);
      expect(history?.changes[0].alertedAt).toBeInstanceOf(Date);
      expect(later.alerts.map((e) => e.title)).toEqual(['Event deleted: Hike']);
      expect(
        (await repo.listChanges({ kind: 'deleted' })).map((c) => c.rsvpYes),
      ).toEqual([20]);
    });

    it('a vanished event whose confirmation keeps failing is alerted once after three hourly ticks', async () => {
      const a = obs();
      const b = obs({ eventId: '311000002', title: 'Hike' });
      const h = harness([a, b]);
      await runEventAuditTick(h.deps);
      const failing = harness([a]);
      failing.getEvent.mockRejectedValue(new Error('502'));
      const now = () => h.deps.now();
      const deps = { ...failing.deps, now, cache: async () => h.cache };
      for (let tick = 1; tick <= 4; tick += 1) {
        h.advance(60);
        // eslint-disable-next-line no-await-in-loop -- hourly ticks in order
        await runEventAuditTick(deps);
      }
      expect(failing.getEvent).toHaveBeenCalledTimes(4);
      expect((await repo.eventHistory('311000002'))?.state).toMatchObject({
        unconfirmedRuns: 4,
        deletedAt: null,
      });
      expect(
        (await repo.unconfirmable(3, now())).map((s) => s.eventId),
      ).toEqual(['311000002']);
      expect(failing.alerts.map((e) => e.title)).toEqual([
        'Event could not be confirmed: Hike',
      ]);
      expect(await repo.listChanges({})).toEqual([]);
    });

    it('a co-host the site added gets no alert, and stays in the history', async () => {
      const a = obs();
      const listed = [a];
      const t = harness(listed);
      await runEventAuditTick(t.deps);
      // The database stamps host changes with its own clock.
      await pool.query(
        `INSERT INTO cohost_host_changes (meetup_event_id, meetup_member_id, action, at)
         VALUES ($1, '6161', 'add', $2)`,
        [a.eventId, new Date('2026-11-10T20:30:00Z')],
      );
      listed[0] = { ...a, hosts: [...a.hosts, { id: '6161', name: 'Ann' }] };
      t.advance(60);
      await runEventAuditTick(t.deps);
      expect(t.alerts).toEqual([]);
      expect(await repo.listChanges({})).toMatchObject([
        { kind: 'host_changed', eventId: a.eventId },
      ]);

      listed[0] = { ...a, hosts: [...a.hosts, { id: '7171', name: 'Bo' }] };
      t.advance(60);
      await runEventAuditTick(t.deps);
      expect(t.alerts).toHaveLength(1);
    });

    it('a change sent while the snapshot was read is told apart, then counted next time', async () => {
      const a = obs();
      const [ann, bo] = [
        { id: '6161', name: 'Ann' },
        { id: '7171', name: 'Bo' },
      ];
      const listed = [a];
      const t = harness(listed);
      await runEventAuditTick(t.deps);
      const note = (id: string, at: string) =>
        pool.query(
          `INSERT INTO cohost_host_changes (meetup_event_id, meetup_member_id, action, at)
           VALUES ($1, $2, 'add', $3)`,
          [a.eventId, id, new Date(at)],
        );
      await note(ann.id, '2026-11-10T20:30:00Z');
      t.advance(60);
      // Meetup is read, then Bo is added, before the run ends.
      t.listEvents.mockImplementationOnce(async () => {
        await note(bo.id, '2026-11-10T21:00:10Z');
        t.advance(1);
        return [{ ...a, hosts: [...a.hosts, ann] }];
      });
      await runEventAuditTick(t.deps);
      expect(await repo.listChanges({})).toHaveLength(1);
      expect(t.alerts).toEqual([]);

      listed[0] = { ...a, hosts: [...a.hosts, ann, bo] };
      t.advance(60);
      await runEventAuditTick(t.deps);
      expect(await repo.listChanges({})).toHaveLength(2);
      expect(t.alerts).toEqual([]);
    });

    it('a held build lease keeps the tick out', async () => {
      const h = harness([obs()]);
      await h.cache.set(BUILD_LEASE_KEY, 'a report build', 60);
      await runEventAuditTick(h.deps);
      expect(h.listEvents).not.toHaveBeenCalled();
      expect(await repo.latestRun()).toBeUndefined();
      expect(h.cache.values.get(BUILD_LEASE_KEY)).toBe('a report build');
    });
  },
);
