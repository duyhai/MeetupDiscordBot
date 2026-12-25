import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  PostgresCohostRepository,
  ensureCohostSchema,
} from '../../src/lib/repositories/postgresCohostRepository.js';
import {
  EventRequest,
  PostgresEventRequestRepository,
  ensureEventRequestSchema,
} from '../../src/lib/repositories/postgresEventRequestRepository.js';
import {
  PostgresHostOutcomeRepository,
  ensureHostOutcomeSchema,
} from '../../src/lib/repositories/postgresHostOutcomeRepository.js';
import { runOutcomeTick } from '../../src/lib/hostingPath/outcomeTick.js';
import type { HostEvent } from '../../src/lib/hosts/hostEvents.js';
import { FakeCache } from '../web/fakeCache.js';
import { event } from '../web/host/cohostFakes.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const ANN = '5001';
const LEADER = '100000000000000001';
const EVENT = '311111111';
const URL = 'https://www.meetup.com/g/events/311111111/';
const LONG_AGO = new Date(0);
const NOW = new Date();

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresHostOutcomeRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresHostOutcomeRepository;
    let events: PostgresEventRequestRepository;
    let cohosts: PostgresCohostRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('host_outcome');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 6,
      });
      await ensureEventRequestSchema(pool);
      await ensureCohostSchema(pool);
      await ensureHostOutcomeSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE host_outcomes_told, cohost_events_seen, cohost_comments,
                  cohost_request_events, cohost_requests,
                  event_request_events, event_requests RESTART IDENTITY`,
      );
      await pool.query(
        `UPDATE host_outcome_start SET started_at = now() - interval '1 hour'`,
      );
      repo = new PostgresHostOutcomeRepository(pool);
      events = new PostgresEventRequestRepository(pool);
      cohosts = new PostgresCohostRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const asked = async (): Promise<EventRequest> => {
      const made = await events.create({
        meetupMemberId: HOST,
        discordUserId: null,
        hostName: 'Sample Host',
        tier: 'regular',
        kind: 'fresh',
        sourceEventId: null,
        title: 'Sample dinner',
        description: '',
        startLocal: '2027-02-01T19:00',
        duration: 'PT2H',
        rsvpLimit: 20,
        guestLimit: 0,
        featuredPhotoId: null,
        venueId: null,
        howToFindUs: null,
      });
      if (made === undefined) {
        throw new Error('not made');
      }
      return made;
    };
    const start = async (r: EventRequest, actor = LEADER) => {
      const row = await events.startPublishing(r.id, r.version, actor, [
        'pending',
        'failed',
      ]);
      if (row === undefined) {
        throw new Error('stale');
      }
      return row;
    };
    const fail = async (r: EventRequest) => {
      const row = await events.finish(r.id, r.version, {
        status: 'failed',
        failure: 'Sample failure',
      });
      if (row === undefined) {
        throw new Error('stale');
      }
      return row;
    };
    const approve = async (r: EventRequest, actor = LEADER) => {
      const row = await start(r, actor);
      await events.recordCreated(row.id, row.version, EVENT, URL);
      return events.finish(row.id, row.version + 1, { status: 'published' });
    };
    const outcomes = async () =>
      (await repo.decided(LONG_AGO)).map((r) => [r.id, r.outcome]);

    it('lists what was approved or denied, with who decided, until it is told', async () => {
      await approve(await asked());
      const second = await asked();
      await events.deny(second.id, second.version, LEADER, 'Sample reason.');
      await asked(); // Still waiting.
      expect(await repo.decided(LONG_AGO)).toEqual([
        {
          id: '1',
          meetupMemberId: HOST,
          discordUserId: null,
          title: 'Sample dinner',
          outcome: 'published',
          denyReason: null,
          meetupEventId: EVENT,
          eventUrl: URL,
          decidedBy: LEADER,
        },
        expect.objectContaining({
          id: '2',
          outcome: 'denied',
          denyReason: 'Sample reason.',
          decidedBy: LEADER,
        }),
      ]);
      expect(await repo.claimEvent('1', 'published', NOW)).toBe(true);
      expect(await repo.claimEvent('1', 'published', NOW)).toBe(false);
      expect(await outcomes()).toEqual([['2', 'denied']]);
    });

    it('approved, failed, then denied: only the denial', async () => {
      const failed = await fail(await start(await asked()));
      // Approved, but nothing was published: no news yet.
      expect(await outcomes()).toEqual([]);
      await events.deny(failed.id, failed.version, LEADER, 'Sample reason.');
      expect(await outcomes()).toEqual([['1', 'denied']]);
      // A message about the old state cannot be taken any more.
      expect(await repo.claimEvent('1', 'published', NOW)).toBe(false);
      expect(await repo.claimEvent('1', 'denied', NOW)).toBe(true);
      expect(await outcomes()).toEqual([]);
    });

    it('failed, then finished by hand: approved, by who finished it', async () => {
      const row = await start(await asked(), HOST);
      await events.recordCreated(row.id, row.version, EVENT, URL);
      const failed = await fail({ ...row, version: row.version + 1 });
      await events.resolve(failed.id, failed.version, LEADER);
      expect(await repo.decided(LONG_AGO)).toMatchObject([
        { outcome: 'published', decidedBy: LEADER },
      ]);
    });

    it('leaves out what its own host published, unless a leader had to finish it', async () => {
      await approve(await asked(), HOST);
      expect(await outcomes()).toEqual([]);
      const failed = await fail(await start(await asked(), HOST));
      await approve(failed, LEADER);
      expect(await outcomes()).toEqual([['2', 'published']]);
    });

    it('leaves out what ended before this began, or before `after`', async () => {
      const r = await asked();
      await events.deny(r.id, r.version, LEADER, 'Sample reason.');
      expect(await repo.decided(new Date(Date.now() + 60_000))).toEqual([]);
      await pool.query('UPDATE host_outcome_start SET started_at = now()');
      expect(await outcomes()).toEqual([]);
      // A Discord post recorded later is not a new decision.
      await events.setDiscordPost(r.id, LEADER, LEADER);
      expect(await outcomes()).toEqual([]);
    });

    it('keeps the moment it began, whatever runs again', async () => {
      const began = await repo.startedAt();
      await Promise.all([
        ensureHostOutcomeSchema(pool),
        ensureHostOutcomeSchema(pool),
      ]);
      expect(await repo.startedAt()).toEqual(began);
    });

    it('two processes take one outcome once', async () => {
      const r = await asked();
      await events.deny(r.id, r.version, LEADER, 'Sample reason.');
      const other = new PostgresHostOutcomeRepository(pool);
      const taken = await Promise.all(
        [repo, other, repo, other].map((from) =>
          from.claimEvent(r.id, 'denied', NOW),
        ),
      );
      expect(taken.filter(Boolean)).toHaveLength(1);
    });

    const volunteer = async (memberId = ANN) => {
      const outcome = await cohosts.volunteer({
        eventId: EVENT,
        memberId,
        memberName: 'Sample Ann',
        note: null,
      });
      if (outcome.code !== 'created') {
        throw new Error(outcome.code);
      }
      return outcome.request;
    };

    it('lists open co-host requests, with when their event was last seen', async () => {
      const request = await volunteer();
      expect(await repo.open(LONG_AGO)).toEqual([
        {
          id: '1',
          eventId: EVENT,
          meetupMemberId: ANN,
          status: 'pending',
          version: 1,
          createdAt: request.createdAt,
          updatedAt: request.updatedAt,
          seen: null,
        },
      ]);
      const startsAt = new Date('2027-02-02T03:00:00Z');
      const later = new Date(NOW.getTime() + 60_000);
      const seen = { requestId: '1', title: 'Sample dinner', startsAt };
      await repo.markSeen([seen], later);
      await repo.markSeen([{ ...seen, title: 'Sample supper' }], NOW);
      await repo.markSeen([], NOW);
      expect((await repo.open(LONG_AGO))[0].seen).toEqual({
        at: later,
        title: 'Sample supper',
        startsAt,
      });
    });

    it('a waiting request closes once, for good, with its history', async () => {
      const request = await volunteer();
      const taken = await Promise.all(
        [1, 2, 3].map(() => cohosts.closeUnanswered(request.id, 1)),
      );
      expect(taken.filter(Boolean)).toMatchObject([{ version: 2 }]);
      expect(await cohosts.get(request.id)).toMatchObject({
        status: 'lapsed',
        version: 2,
      });
      // Until the message is taken: a process that stops in between loses none.
      expect(await repo.open(LONG_AGO)).toMatchObject([{ status: 'lapsed' }]);
      expect(await repo.claimCohost(request.id, 1, 'lapsed', NOW)).toBe(false);
      expect(await repo.claimCohost(request.id, 2, 'lapsed', NOW)).toBe(true);
      expect(await repo.open(LONG_AGO)).toEqual([]);
      const { rows } = await pool.query(
        'SELECT status, actor FROM cohost_request_events ORDER BY id',
      );
      expect(rows).toEqual([
        { status: 'pending', actor: ANN },
        { status: 'lapsed', actor: 'system' },
      ]);
      // They may ask again, should the event come back.
      expect((await volunteer()).id).toBe('2');
    });

    it('closes nothing that was answered or moved meanwhile', async () => {
      const request = await volunteer();
      await cohosts.moveEvent(EVENT, '322222222', HOST, [HOST], NOW);
      expect(await cohosts.closeUnanswered(request.id, 1)).toBeUndefined();
      await cohosts.close(request.id, 2, 'declined', HOST, null);
      expect(await cohosts.closeUnanswered(request.id, 3)).toBeUndefined();
      expect(await cohosts.closeUnanswered('nope', 1)).toBeUndefined();
      expect((await cohosts.get(request.id))?.status).toBe('declined');
    });

    it('a cancelled event is told once for one that needs a hand, which stays', async () => {
      const request = await volunteer();
      const claim = await cohosts.claim(
        request.id,
        1,
        'accepting',
        HOST,
        LONG_AGO,
      );
      if (typeof claim === 'string') {
        throw new Error(claim);
      }
      await cohosts.finish(request.id, claim.version, 'needs_hand', {
        failure: 'Sample failure',
      });
      expect(await repo.open(LONG_AGO)).toMatchObject([
        { status: 'needs_hand', version: 3 },
      ]);
      expect(await repo.claimCohost(request.id, 2, 'cancelled', NOW)).toBe(
        false,
      );
      const taken = await Promise.all(
        [1, 2, 3].map(() => repo.claimCohost(request.id, 3, 'cancelled', NOW)),
      );
      expect(taken.filter(Boolean)).toHaveLength(1);
      expect(await repo.open(LONG_AGO)).toEqual([]);
      expect((await cohosts.get(request.id))?.status).toBe('needs_hand');
    });

    /** They volunteer elsewhere, and the request `id` had closed on its own. */
    const elsewhere = (id: string, eventId = '322222222') =>
      cohosts.volunteer({
        eventId,
        memberId: ANN,
        memberName: 'Sample Ann',
        note: null,
        lapsedIds: [id],
      });

    it('lists one that closed when they volunteered elsewhere, until it is told', async () => {
      const first = await volunteer();
      await elsewhere(first.id);
      expect(await repo.open(LONG_AGO)).toMatchObject([
        { id: '1', status: 'lapsed', version: 2, eventId: EVENT },
        { id: '2', status: 'pending' },
      ]);
      // Two processes that read it differently still send one message.
      const taken = await Promise.all(
        (['lapsed', 'cancelled', 'lapsed', 'cancelled'] as const).map(
          (outcome) => repo.claimCohost('1', 2, outcome, NOW),
        ),
      );
      expect(taken.filter(Boolean)).toHaveLength(1);
      expect(await repo.open(LONG_AGO)).toMatchObject([{ id: '2' }]);
    });

    it.each([
      ['nobody answered', true, 'because no host answered in time'],
      ['the event was cancelled', false, 'was cancelled'],
    ])(
      'closed, then volunteered elsewhere before any check (%s): one message',
      async (_, listed, words) => {
        // The next 8 PM UTC: inside the hours messages go out.
        const at = new Date();
        at.setUTCHours(20, 0, 0, 0);
        if (at < new Date()) {
          at.setUTCDate(at.getUTCDate() + 1);
        }
        const inHours = (hours: number) =>
          new Date(at.getTime() + hours * 60 * 60 * 1000).toISOString();
        const upcoming: HostEvent[] = [
          ...(listed ? [event({ id: EVENT, dateTime: inHours(20) })] : []),
          event({ id: '322222222', dateTime: inHours(240) }),
        ];
        // The first event stopped taking answers 4 hours before `at`. That has
        // to be after this began, whatever hour of the day the test runs.
        await pool.query(
          `UPDATE host_outcome_start SET started_at = now() - interval '1 day'`,
        );
        const first = await volunteer();
        await elsewhere(first.id);
        const cache = new FakeCache();
        const sent: string[] = [];
        const tick = () =>
          runOutcomeTick({
            now: () => at,
            cache: async () => cache,
            active: async () => true,
            outcomes: async () => repo,
            cohosts: async () => cohosts,
            upcoming: async () => upcoming,
            read: async (id) => {
              const found = upcoming.find((e) => e.id === id);
              return (
                found && {
                  id,
                  title: found.title,
                  status: 'ACTIVE',
                  dateTime: found.dateTime,
                  hostIds: [HOST],
                  rsvp: '{}',
                }
              );
            },
            discordIdFor: async (id) => `d${id}`,
            included: async () => true,
            standing: async () => ({ banned: false, suspended: false }),
            send: async (_to, text) => {
              sent.push(text);
            },
            links: {
              newEvent: '/new',
              openEvents: '/open',
              ownEvent: (id) => `/event/${id}`,
              ownCohost: (id) => `/cohost/${id}`,
            },
            lastRead: { requestId: '0' },
          });
        await tick();
        await tick();
        expect(sent).toEqual([expect.stringContaining(words)]);
      },
    );

    it('leaves out one that closed before this began or over 2 days ago, or was asked again', async () => {
      const first = await volunteer();
      await elsewhere(first.id);
      const ids = async () => (await repo.open(LONG_AGO)).map((r) => r.id);
      await pool.query('UPDATE host_outcome_start SET started_at = now()');
      expect(await ids()).toEqual(['2']);
      await pool.query(
        `UPDATE host_outcome_start SET started_at = now() - interval '9 days'`,
      );
      expect(await ids()).toEqual(['1', '2']);
      expect(
        (await repo.open(new Date(Date.now() + 60_000))).map((r) => r.id),
      ).toEqual(['2']);
      // Its event came back and they asked for it again: that one counts.
      await volunteer();
      expect(await ids()).toEqual(['2', '3']);
    });

    it('one that finished by itself is not told of here, and one told is not finished twice', async () => {
      const request = await volunteer();
      await cohosts.claim(request.id, 1, 'accepting', HOST, LONG_AGO);
      await cohosts.finish(request.id, 2, 'needs_hand', { failure: 'x' });
      const [finished, told] = await Promise.all([
        cohosts.acceptListed(request.id, 3, LONG_AGO),
        repo.claimCohost(request.id, 2, 'cancelled', NOW),
      ]);
      expect(finished?.status).toBe('accepted');
      expect(told).toBe(false);
      expect(await repo.open(LONG_AGO)).toEqual([]);
      expect(await repo.claimCohost(request.id, 3, 'cancelled', NOW)).toBe(
        false,
      );
    });

    it('leaves out someone on their way out, and an accepted one', async () => {
      const request = await volunteer();
      await cohosts.claim(request.id, 1, 'accepting', HOST, LONG_AGO);
      await cohosts.finish(request.id, 2, 'accepted', {});
      expect(await repo.open(LONG_AGO)).toEqual([]);
      await cohosts.claim(
        request.id,
        3,
        'removing',
        HOST,
        LONG_AGO,
        'stepped_down',
      );
      await cohosts.finish(request.id, 4, 'needs_hand', { failure: 'x' });
      expect(await repo.open(LONG_AGO)).toEqual([]);
      expect(await repo.claimCohost(request.id, 5, 'cancelled', NOW)).toBe(
        false,
      );
    });
  },
);
