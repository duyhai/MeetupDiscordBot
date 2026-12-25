import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  CohostRequest,
  PostgresCohostRepository,
  ensureCohostSchema,
} from '../../src/lib/repositories/postgresCohostRepository.js';
import {
  PostgresEventRequestRepository,
  ensureEventRequestSchema,
} from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const ANN = '5001';
const BEN = '5002';
const EVENT = '311111111';
const LONG_AGO = new Date(0);
const BASELINE = { hostIds: [HOST], title: 'Sample dinner', rsvp: '{}' };
/** As the store keeps it, before any host change. */
const SAVED = { ...BASELINE, lastChange: '0' };

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCohostRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCohostRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('cohost');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 6,
      });
      await ensureEventRequestSchema(pool);
      await ensureCohostSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE cohost_openings, cohost_comments, cohost_request_events,
                  cohost_host_changes, cohost_requests,
                  cohost_posts, cohost_posted_events,
                  event_request_events, event_requests RESTART IDENTITY`,
      );
      repo = new PostgresCohostRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const ask = (
      over: Partial<Parameters<PostgresCohostRepository['volunteer']>[0]> = {},
    ) =>
      repo.volunteer({
        eventId: EVENT,
        memberId: ANN,
        memberName: 'Sample Ann',
        note: null,
        ...over,
      });

    async function created(
      over: Parameters<typeof ask>[0] = {},
    ): Promise<CohostRequest> {
      const outcome = await ask(over);
      if (outcome.code !== 'created') {
        throw new Error(`expected created, got ${outcome.code}`);
      }
      return outcome.request;
    }

    async function claimed(
      request: CohostRequest,
      to: 'accepting' | 'removing' = 'accepting',
    ): Promise<CohostRequest> {
      const row = await repo.claim(
        request.id,
        request.version,
        to,
        HOST,
        LONG_AGO,
      );
      if (row === 'busy' || row === 'stale') {
        throw new Error(`expected a claim, got ${row}`);
      }
      return row;
    }

    /** An event made from the create form, as publishing leaves it. */
    async function publishedWith(cohostSpots: number, eventId = EVENT) {
      const requests = new PostgresEventRequestRepository(pool);
      const made = await requests.create({
        meetupMemberId: HOST,
        discordUserId: null,
        hostName: 'Sample Host',
        tier: 'regular',
        kind: 'fresh',
        sourceEventId: null,
        title: 'Sample dinner',
        description: '',
        startLocal: '2026-12-05T19:00',
        duration: 'PT2H',
        rsvpLimit: 12,
        guestLimit: 1,
        featuredPhotoId: null,
        venueId: null,
        howToFindUs: null,
        cohostSpots,
      });
      const at = await requests.startPublishing(made.id, 1, '1', ['pending']);
      await requests.recordCreated(
        made.id,
        at?.version ?? 0,
        eventId,
        'https://www.meetup.com/g/events/1/',
      );
      return async () =>
        requests.finish(made.id, (at?.version ?? 0) + 1, {
          status: 'published',
        });
    }

    it('creates its schema twice without error', async () => {
      await ensureCohostSchema(pool);
      await ensureCohostSchema(pool);
    });

    it('uses the create form choice until a host changes it', async () => {
      const publish = await publishedWith(2);
      // Not on Meetup for good yet.
      expect(await repo.openings([EVENT])).toEqual(new Map());
      await publish();
      expect((await repo.openings([EVENT, '999'])).get(EVENT)).toEqual({
        eventId: EVENT,
        spots: 2,
        version: 0,
      });
      expect((await repo.openings([EVENT, '999'])).has('999')).toBe(false);
      expect(await repo.setOpening(EVENT, 1, 0, HOST)).toBe('saved');
      expect((await repo.openings([EVENT])).get(EVENT)).toEqual({
        eventId: EVENT,
        spots: 1,
        version: 1,
      });
      expect(await repo.openings([])).toEqual(new Map());
    });

    it('opens an event the create form never saw', async () => {
      expect(await repo.setOpening('abc123', 3, 0, HOST)).toBe('saved');
      expect((await repo.openings(['abc123'])).get('abc123')?.spots).toBe(3);
    });

    it('refuses a stale change to an opening', async () => {
      expect(await repo.setOpening(EVENT, 1, 0, HOST)).toBe('saved');
      expect(await repo.setOpening(EVENT, 2, 0, HOST)).toBe('stale');
      expect(await repo.setOpening(EVENT, 2, 1, HOST)).toBe('saved');
      expect(await repo.setOpening(EVENT, 3, 1, HOST)).toBe('stale');
      expect((await repo.openings([EVENT])).get(EVENT)?.spots).toBe(2);
      await expect(repo.setOpening(EVENT, 5, 2, HOST)).rejects.toThrow();
    });

    it('reads a request back, and keeps its history', async () => {
      const request = await created({ note: 'I can bring snacks.' });
      expect(request).toMatchObject({
        eventId: EVENT,
        meetupMemberId: ANN,
        memberName: 'Sample Ann',
        note: 'I can bring snacks.',
        status: 'pending',
        decisionNote: null,
        decidedBy: null,
        failure: null,
        version: 1,
      });
      expect(await repo.get(request.id)).toEqual(request);
      expect(await repo.get('99')).toBeUndefined();
      expect(await repo.get("1' OR '1'='1")).toBeUndefined();
      expect(await repo.forMember(ANN)).toEqual([request]);
      expect(await repo.forMember(BEN)).toEqual([]);
      expect(await repo.forEvents([EVENT])).toEqual([request]);
      expect(await repo.forEvents([])).toEqual([]);
      await repo.close(request.id, 1, 'declined', HOST, 'Next time!');
      const { rows } = await pool.query(
        'SELECT status, actor, version FROM cohost_request_events ORDER BY id',
      );
      expect(rows).toEqual([
        { status: 'pending', actor: ANN, version: 1 },
        { status: 'declined', actor: HOST, version: 2 },
      ]);
      await expect(
        pool.query('DELETE FROM cohost_request_events'),
      ).rejects.toThrow('append-only');
    });

    it('keeps one live request per member and event', async () => {
      await created();
      expect((await ask()).code).toBe('already');
      expect((await ask({ memberId: BEN })).code).toBe('created');
    });

    it('allows volunteering again after withdrawing, not after a decline', async () => {
      const first = await created();
      expect(
        (await repo.close(first.id, 1, 'withdrawn', ANN, null))?.status,
      ).toBe('withdrawn');
      const second = await created();
      expect(
        await repo.close(second.id, 1, 'declined', HOST, 'Full, sorry.'),
      ).toMatchObject({
        status: 'declined',
        decisionNote: 'Full, sorry.',
        decidedBy: HOST,
        version: 2,
      });
      expect((await ask()).code).toBe('declined-before');
    });

    it('closes only a waiting request at the version seen', async () => {
      const request = await created();
      expect(
        await repo.close(request.id, 7, 'declined', HOST, null),
      ).toBeUndefined();
      await repo.close(request.id, 1, 'declined', HOST, null);
      expect(
        await repo.close(request.id, 2, 'withdrawn', ANN, null),
      ).toBeUndefined();
      expect((await repo.get(request.id))?.status).toBe('declined');
    });

    it('stops at 3 waiting requests, also when four arrive at once', async () => {
      const codes = (
        await Promise.all(
          ['1', '2', '3', '4'].map((eventId) => ask({ eventId })),
        )
      ).map((o) => o.code);
      expect(codes.sort()).toEqual([
        'created',
        'created',
        'created',
        'too-many',
      ]);
    });

    it('requests that closed on their own do not count toward the 3', async () => {
      const old = await created({ eventId: '1' });
      await created({ eventId: '2' });
      await created({ eventId: '3' });
      expect((await ask({ eventId: '4' })).code).toBe('too-many');
      expect((await ask({ eventId: '4', lapsedIds: [old.id] })).code).toBe(
        'created',
      );
    });

    it('volunteering closes them for good, so a moved event brings no 4th back', async () => {
      const old = await created({ eventId: '1' });
      const theirs = await created({ eventId: '1', memberId: BEN });
      const taken = await claimed(await created({ eventId: '9' }));
      await created({
        eventId: '2',
        lapsedIds: [old.id, theirs.id, taken.id, 'x'],
      });
      expect(await repo.get(old.id)).toMatchObject({
        status: 'lapsed',
        decidedBy: null,
        version: 2,
      });
      expect((await repo.get(theirs.id))?.status).toBe('pending');
      expect((await repo.get(taken.id))?.status).toBe('accepting');
      expect(
        (
          await pool.query(
            `SELECT status, actor FROM cohost_request_events WHERE request_id = $1 ORDER BY id`,
            [old.id],
          )
        ).rows,
      ).toEqual([
        { status: 'pending', actor: ANN },
        { status: 'lapsed', actor: 'system' },
      ]);
      // The event moved to a later day: they may ask again.
      expect((await ask({ eventId: '1' })).code).toBe('created');
    });

    /** An accepted co-host. */
    const acceptedCohost = async () => {
      const mine = await claimed(await created());
      return repo.finish(mine.id, mine.version, 'accepted', {});
    };
    const leave = async (
      mine: CohostRequest,
      as: 'stepped_down' | 'removed',
    ) => {
      const held = await repo.claim(
        mine.id,
        mine.version,
        'removing',
        HOST,
        LONG_AGO,
        as,
      );
      if (typeof held === 'string') {
        throw new Error(held);
      }
      return held;
    };

    it('adds the closed state to tables made before it, once', async () => {
      const oldList = `('pending', 'accepting', 'accepted', 'needs_hand', 'declined',
                'withdrawn', 'removing', 'stepped_down', 'removed')`;
      const constraints = async () =>
        (
          await pool.query<{ oid: string; def: string }>(
            `SELECT oid::text, pg_get_constraintdef(oid) AS def FROM pg_constraint
              WHERE conname IN ('cohost_requests_status_check', 'cohost_request_events_status_check')
                AND connamespace = current_schema()::regnamespace ORDER BY conname`,
          )
        ).rows;
      for (const table of ['cohost_requests', 'cohost_request_events']) {
        // eslint-disable-next-line no-await-in-loop -- one table at a time
        await pool.query(
          `ALTER TABLE ${table} DROP CONSTRAINT ${table}_status_check,
             ADD CONSTRAINT ${table}_status_check CHECK (status IN ${oldList})`,
        );
      }
      await ensureCohostSchema(pool);
      const made = await constraints();
      expect(made).toHaveLength(2);
      expect(made.every((c) => c.def.includes('lapsed'))).toBe(true);
      await ensureCohostSchema(pool);
      expect(await constraints()).toEqual(made);
    });

    describe('the daily post', () => {
      const HOUR = 60 * 60 * 1000;
      const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
      /** Opened in the last hour (or `hours`), and not posted. */
      const fresh = async (hours = 1) =>
        (await repo.openedBetween(ago(hours), ago(-1))).sort();
      const age = (eventId: string, hours: number) =>
        pool.query(
          'UPDATE cohost_openings SET opened_at = $2 WHERE meetup_event_id = $1',
          [eventId, ago(hours)],
        );

      it('knows when a host opened an event; more spots do not open it again', async () => {
        await repo.setOpening(EVENT, 0, 0, HOST);
        expect(await fresh()).toEqual([]);
        await repo.setOpening(EVENT, 1, 1, HOST);
        expect(await fresh()).toEqual([EVENT]);
        await age(EVENT, 30);
        await repo.setOpening(EVENT, 2, 2, HOST);
        expect(await fresh()).toEqual([]);
        expect(await fresh(31)).toEqual([EVENT]);
        await repo.setOpening(EVENT, 0, 3, HOST);
        expect(await fresh(31)).toEqual([]);
        await repo.setOpening(EVENT, 1, 4, HOST);
        expect(await fresh()).toEqual([EVENT]);
      });

      it('knows when the create form opened one: once it is published', async () => {
        const publish = await publishedWith(1);
        expect(await fresh()).toEqual([]);
        await publish();
        expect(await fresh()).toEqual([EVENT]);
        // A host changing the spots later keeps that time.
        await pool.query(
          'ALTER TABLE event_request_events DISABLE TRIGGER USER',
        );
        await pool.query('UPDATE event_request_events SET at = $1', [ago(30)]);
        await pool.query(
          'ALTER TABLE event_request_events ENABLE TRIGGER USER',
        );
        expect(await fresh()).toEqual([]);
        await repo.setOpening(EVENT, 2, 0, HOST);
        expect(await fresh()).toEqual([]);
        expect(await fresh(31)).toEqual([EVENT]);
      });

      it('leaves out one the form or a host left closed', async () => {
        await (
          await publishedWith(0)
        )();
        expect(await fresh()).toEqual([]);
        await (
          await publishedWith(1, '322222222')
        )();
        await repo.setOpening('322222222', 0, 0, HOST);
        expect(await fresh()).toEqual([]);
      });

      it('claims a day once, also for two processes at once, and an event once ever', async () => {
        await repo.setOpening(EVENT, 1, 0, HOST);
        expect(await repo.lastPost()).toBeUndefined();
        const until = ago(0.2);
        const claims = await Promise.all([
          repo.claimPost('2026-12-23', until, [EVENT]),
          repo.claimPost('2026-12-23', until, [EVENT]),
        ]);
        expect(claims.map((c) => c.length).sort()).toEqual([0, 1]);
        expect(await repo.lastPost()).toEqual({
          day: '2026-12-23',
          seenUntil: until,
        });
        expect(await fresh()).toEqual([]);
        expect(
          await repo.claimPost('2026-12-24', until, [EVENT, '322222222']),
        ).toEqual(['322222222']);
        expect((await repo.lastPost())?.day).toBe('2026-12-24');
      });

      it('one day is one post, also for two processes with different events', async () => {
        const claims = await Promise.all([
          repo.claimPost('2026-12-23', ago(0), ['1']),
          repo.claimPost('2026-12-23', ago(0), ['2']),
        ]);
        expect(claims.map((c) => c.length).sort()).toEqual([0, 1]);
        const { rows } = await pool.query(
          'SELECT meetup_event_id FROM cohost_posted_events',
        );
        // The one that lost is still free for the next day.
        expect(rows).toHaveLength(1);
      });

      it('looks no later than it is told: what opened after waits', async () => {
        await repo.setOpening(EVENT, 1, 0, HOST);
        await age(EVENT, 2);
        expect(await repo.openedBetween(ago(5), ago(3))).toEqual([]);
        expect(await repo.openedBetween(ago(5), ago(1))).toEqual([EVENT]);
      });

      it('knows one that leadership marked resolved after publishing failed', async () => {
        await publishedWith(1);
        const requests = new PostgresEventRequestRepository(pool);
        const [made] = await requests.listByStatus(['publishing']);
        const failed = await requests.finish(made.id, made.version, {
          status: 'failed',
          failure: 'sample',
        });
        expect(await fresh()).toEqual([]);
        await requests.resolve(made.id, failed?.version ?? 0, '1');
        expect(await fresh()).toEqual([EVENT]);
      });

      it('keeps a day with nothing to post', async () => {
        expect(await repo.claimPost('2026-12-23', ago(0), [])).toEqual([]);
        expect((await repo.lastPost())?.day).toBe('2026-12-23');
      });

      const HOUR_AHEAD = ago(-1);

      it('a claimed day with events stays unsettled until it is settled', async () => {
        await repo.claimPost('2026-12-22', ago(0), ['1']);
        await repo.claimPost('2026-12-23', ago(0), ['2']);
        // Claimed just now: not yet late.
        expect(await repo.unsettledPosts(ago(0.1))).toEqual([]);
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual([
          '2026-12-22',
          '2026-12-23',
        ]);
        await repo.settlePost('2026-12-22');
        await repo.settlePost('2026-12-22');
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual(['2026-12-23']);
      });

      it('a day with nothing to post is settled from the start', async () => {
        await repo.claimPost('2026-12-22', ago(0), []);
        await repo.claimPost('2026-12-23', ago(0), ['1']);
        await repo.settlePost('2026-12-23');
        // Its one event was in an earlier post.
        expect(await repo.claimPost('2026-12-24', ago(0), ['1'])).toEqual([]);
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual([]);
      });

      it('keeps the first starting point, also from two processes, and it is no post', async () => {
        const [first, later] = [ago(24), ago(2)];
        await Promise.all([
          repo.startLooking('2026-12-22', first),
          repo.startLooking('2026-12-22', first),
        ]);
        await repo.startLooking('2026-12-23', later);
        expect(await repo.lastPost()).toEqual({
          day: '2026-12-22',
          seenUntil: first,
        });
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual([]);
        expect(await repo.claimPost('2026-12-23', ago(0), ['1'])).toEqual([
          '1',
        ]);
      });

      it('days from before the column count as settled, and later ones do not', async () => {
        await repo.claimPost('2026-12-22', ago(0), ['1']);
        await pool.query('ALTER TABLE cohost_posts DROP COLUMN settled_at');
        await Promise.all([ensureCohostSchema(pool), ensureCohostSchema(pool)]);
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual([]);
        await repo.claimPost('2026-12-23', ago(0), ['2']);
        // A later start leaves it alone.
        await ensureCohostSchema(pool);
        expect(await repo.unsettledPosts(HOUR_AHEAD)).toEqual(['2026-12-23']);
        expect((await repo.lastPost())?.day).toBe('2026-12-23');
      });

      it('a recreated event keeps when it opened, and is not posted again', async () => {
        const copy = '322222222';
        await repo.setOpening(EVENT, 1, 0, HOST);
        await age(EVENT, 30);
        await repo.moveEvent(EVENT, copy, HOST, [HOST], LONG_AGO);
        expect(await fresh()).toEqual([]);
        expect(await fresh(31)).toEqual([copy]);

        await repo.setOpening('9', 1, 0, HOST);
        await repo.claimPost('2026-12-23', ago(0), ['9']);
        await repo.moveEvent('9', '10', HOST, [HOST], LONG_AGO);
        expect(await fresh()).toEqual([]);
      });

      it('dates the openings made before it by their last change, once', async () => {
        await repo.setOpening(EVENT, 1, 0, HOST);
        await repo.setOpening('9', 0, 0, HOST);
        await pool.query('UPDATE cohost_openings SET updated_at = $1', [
          ago(5),
        ]);
        await pool.query('ALTER TABLE cohost_openings DROP COLUMN opened_at');
        await pool.query('DROP TABLE cohost_posts, cohost_posted_events');
        await Promise.all([ensureCohostSchema(pool), ensureCohostSchema(pool)]);
        expect(await fresh()).toEqual([]);
        expect(await fresh(6)).toEqual([EVENT]);
      });
    });

    describe('moving to a recreated event', () => {
      const COPY = '322222222';

      it('moves the opening and every live request, and running it again changes nothing', async () => {
        await repo.setOpening(EVENT, 3, 0, HOST);
        const waiting = await created();
        const taken = await claimed(await created({ memberId: BEN }));
        const accepted = await repo.finish(
          taken.id,
          taken.version,
          'accepted',
          {},
        );
        const declined = await created({ memberId: '5003' });
        await repo.close(declined.id, 1, 'declined', HOST, null);
        const elsewhere = await created({ eventId: '9' });

        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        const after = async () => ({
          openings: await repo.openings([EVENT, COPY]),
          copy: await repo.forEvents([COPY]),
          old: await repo.forEvents([EVENT]),
        });
        const moved = await after();
        expect(moved.openings.get(COPY)?.spots).toBe(3);
        expect(moved.openings.get(EVENT)?.spots).toBe(0);
        expect(moved.copy).toMatchObject([
          { id: waiting.id, status: 'pending', version: 2 },
          {
            id: taken.id,
            status: 'accepted',
            decidedBy: HOST,
            version: (accepted?.version ?? 0) + 1,
          },
          { id: declined.id, status: 'declined', decidedBy: HOST },
        ]);
        expect(moved.old).toEqual([]);
        // The host's "no" holds on the copy.
        expect((await ask({ memberId: '5003', eventId: COPY })).code).toBe(
          'declined-before',
        );
        expect((await repo.get(elsewhere.id))?.eventId).toBe('9');

        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        expect(await after()).toEqual(moved);
        // A later choice on the copy stays too.
        await repo.setOpening(COPY, 1, 1, HOST);
        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        expect((await repo.openings([COPY])).get(COPY)?.spots).toBe(1);
      });

      it('moves what the create form asked for', async () => {
        await (
          await publishedWith(2)
        )();
        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        const openings = await repo.openings([EVENT, COPY]);
        expect(openings.get(COPY)?.spots).toBe(2);
        expect(openings.get(EVENT)?.spots).toBe(0);
      });

      it('an event never opened leaves nothing behind', async () => {
        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        expect(await repo.openings([EVENT, COPY])).toEqual(new Map());
      });

      it('an accept in progress on the old event cannot finish on the copy', async () => {
        const mine = await claimed(await created());
        await repo.moveEvent(EVENT, COPY, HOST, [HOST, BEN], LONG_AGO);
        expect(
          await repo.finish(mine.id, mine.version, 'accepted', {}),
        ).toBeUndefined();
        expect(await repo.get(mine.id)).toMatchObject({
          eventId: COPY,
          status: 'needs_hand',
          failure: expect.stringContaining('recreated') as string,
        });
        // Nothing holds the copy's place for changes.
        const other = await created({ memberId: BEN, eventId: COPY });
        expect((await claimed(other)).status).toBe('accepting');
      });

      it('a co-host the copy was made without is not accepted there', async () => {
        const taken = await claimed(await created());
        await repo.finish(taken.id, taken.version, 'accepted', {});
        await repo.moveEvent(EVENT, COPY, HOST, [HOST], LONG_AGO);
        expect(await repo.get(taken.id)).toMatchObject({
          eventId: COPY,
          status: 'needs_hand',
          failure: expect.stringContaining('recreated') as string,
        });
      });

      it('a removal in progress stays one on the copy', async () => {
        const mine = await leave(await acceptedCohost(), 'stepped_down');
        await repo.moveEvent(EVENT, COPY, HOST, [HOST, ANN], LONG_AGO);
        expect(await repo.get(mine.id)).toMatchObject({
          eventId: COPY,
          status: 'needs_hand',
          leaving: 'stepped_down',
        });
      });

      it('names who was removed after the copy read its hosts', async () => {
        const mine = await leave(await acceptedCohost(), 'removed');
        await repo.finish(mine.id, mine.version, 'removed', {});
        const move = (hostIds: string[], readAt: Date) =>
          repo.moveEvent(EVENT, COPY, HOST, hostIds, readAt);
        const now = new Date();
        expect(await move([HOST, ANN], now)).toEqual([mine.memberName]);
        expect(await move([HOST], now)).toEqual([]);
        // Removed long before: they were made a host again on Meetup.
        const later = new Date(now.getTime() + 10 * 60_000);
        expect(await move([HOST, ANN], later)).toEqual([]);
      });

      it('a change about to be sent for the old event is stopped', async () => {
        const mine = await claimed(await created());
        await repo.moveEvent(EVENT, COPY, HOST, [HOST], LONG_AGO);
        expect(await repo.saveBaseline(mine.id, mine.version, BASELINE)).toBe(
          false,
        );
      });

      it('is all or nothing', async () => {
        await repo.setOpening(EVENT, 2, 0, HOST);
        const request = await created();
        await expect(
          repo.moveEvent(EVENT, 'not an id', HOST, [HOST], LONG_AGO),
        ).rejects.toThrow();
        expect((await repo.openings([EVENT])).get(EVENT)?.spots).toBe(2);
        expect(await repo.get(request.id)).toEqual(request);
      });
    });

    it('lets one request per event hold the write slot', async () => {
      const [a, b] = [await created(), await created({ memberId: BEN })];
      const other = await created({ memberId: BEN, eventId: '2' });
      const claims = await Promise.all(
        [a, b].map((r) => repo.claim(r.id, 1, 'accepting', HOST, LONG_AGO)),
      );
      expect(claims.filter((c) => c === 'busy')).toHaveLength(1);
      expect(claims.filter((c) => typeof c === 'object')).toHaveLength(1);
      // Another event has its own slot.
      expect((await claimed(other)).status).toBe('accepting');
    });

    it('lets a stuck claim be taken again', async () => {
      const mine = await claimed(await created());
      expect(
        await repo.claim(mine.id, mine.version, 'accepting', HOST, LONG_AGO),
      ).toBe('stale');
      expect(
        await repo.claim(mine.id, mine.version, 'removing', HOST, LONG_AGO),
      ).toBe('stale');
      const later = new Date(Date.now() + 60_000);
      const again = await repo.claim(
        mine.id,
        mine.version,
        'accepting',
        HOST,
        later,
      );
      expect(again).toMatchObject({
        status: 'accepting',
        version: mine.version + 1,
      });
      // The first claimer no longer owns it.
      expect(
        await repo.finish(mine.id, mine.version, 'accepted', {}),
      ).toBeUndefined();
    });

    it('claims only from the states each write starts in', async () => {
      const pending = await created();
      expect(await repo.claim(pending.id, 1, 'removing', HOST, LONG_AGO)).toBe(
        'stale',
      );
      const accepted = await repo.finish(
        pending.id,
        (await claimed(pending)).version,
        'accepted',
        { note: 'See you there' },
      );
      expect(accepted).toMatchObject({
        status: 'accepted',
        decidedBy: HOST,
        decisionNote: 'See you there',
      });
      expect(
        await repo.claim(
          accepted.id,
          accepted.version,
          'accepting',
          HOST,
          LONG_AGO,
        ),
      ).toBe('stale');
      const removing = await claimed(accepted, 'removing');
      // A failed removal: still a co-host, with the reason.
      expect(
        await repo.finish(removing.id, removing.version, 'accepted', {
          failure: 'Meetup refused',
        }),
      ).toMatchObject({
        status: 'accepted',
        failure: 'Meetup refused',
        decisionNote: 'See you there',
      });
    });

    it('needs a hand, then Retry; or back to waiting, undecided', async () => {
      const request = await created();
      const stuck = await repo.finish(
        request.id,
        (await claimed(request)).version,
        'needs_hand',
        { failure: 'Not listed' },
      );
      expect(stuck).toMatchObject({
        status: 'needs_hand',
        failure: 'Not listed',
      });
      const retry = await claimed(stuck);
      expect(retry.failure).toBeNull();
      expect(
        await repo.finish(retry.id, retry.version, 'pending', {}),
      ).toMatchObject({ status: 'pending', decidedBy: null, failure: null });
    });

    it('lets removing take over a stuck accept, never the other way round', async () => {
      const later = new Date(Date.now() + 60_000);
      const mine = await claimed(await created());
      const removing = await repo.claim(
        mine.id,
        mine.version,
        'removing',
        HOST,
        later,
      );
      expect(removing).toMatchObject({ status: 'removing' });
      expect(
        await repo.claim(mine.id, mine.version + 1, 'accepting', HOST, later),
      ).toBe('stale');
    });

    it('keeps what the event was until the change is right, through every retry', async () => {
      let mine = await claimed(await created());
      expect(mine.baseline).toBeNull();
      expect(await repo.saveBaseline(mine.id, 1, BASELINE)).toBe(false);
      for (let i = 0; i < 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- one try after another
        await repo.saveBaseline(mine.id, mine.version, BASELINE);
        // eslint-disable-next-line no-await-in-loop -- see above
        const failed = await repo.finish(mine.id, mine.version, 'needs_hand', {
          failure: 'Not listed',
        });
        expect(failed?.baseline).toEqual(SAVED);
        // eslint-disable-next-line no-await-in-loop -- see above
        mine = await claimed(failed);
        expect(mine.baseline).toEqual(SAVED);
      }
      expect(
        (await repo.finish(mine.id, mine.version, 'accepted', {}))?.baseline,
      ).toBeNull();
    });

    it('one that needs a hand can be removed, declined, withdrawn or accepted as it is', async () => {
      const needsHand = async (memberId: string) => {
        const mine = await claimed(await created({ memberId }));
        await repo.saveBaseline(mine.id, mine.version, BASELINE);
        return repo.finish(mine.id, mine.version, 'needs_hand', {
          failure: 'Not listed',
        });
      };
      const a = await needsHand(ANN);
      // Only when asked for: a plain decline is for a waiting request.
      expect(
        await repo.close(a.id, a.version, 'declined', HOST, null),
      ).toBeUndefined();
      expect(
        await repo.close(a.id, a.version, 'declined', HOST, 'No', 'needs_hand'),
      ).toMatchObject({
        status: 'declined',
        decidedBy: HOST,
        failure: null,
        baseline: null,
      });
      const b = await needsHand(BEN);
      expect(await repo.acceptAsIs(b.id, b.version - 1, HOST)).toBeUndefined();
      const accepted = await repo.acceptAsIs(b.id, b.version, HOST);
      expect(accepted).toMatchObject({
        status: 'accepted',
        decidedBy: HOST,
        failure: null,
        baseline: null,
      });
      expect(
        await repo.acceptAsIs(b.id, accepted.version, HOST),
      ).toBeUndefined();
      const c = await leave(await needsHand('5003'), 'removed');
      // A removal that stops early leaves it needing a hand.
      expect(
        await repo.finish(c.id, c.version, 'needs_hand', { failure: 'Same' }),
      ).toMatchObject({
        status: 'needs_hand',
        baseline: BASELINE,
        leaving: 'removed',
      });
    });

    it('finishes one Meetup lists, and keeps who said yes', async () => {
      const at = await claimed(await created());
      await repo.saveBaseline(at.id, at.version, BASELINE);
      const hand = await repo.finish(at.id, at.version, 'needs_hand', {
        failure: 'It broke',
      });
      expect((await repo.unfinished(LONG_AGO)).map((r) => r.id)).toEqual([
        at.id,
      ]);
      expect(
        await repo.acceptListed(at.id, hand.version - 1, LONG_AGO),
      ).toBeUndefined();
      expect(
        await repo.acceptListed(at.id, hand.version, LONG_AGO),
      ).toMatchObject({
        status: 'accepted',
        decidedBy: HOST,
        failure: null,
        baseline: null,
        version: hand.version + 1,
      });
      // Only once, so nobody is told twice.
      expect(
        await repo.acceptListed(at.id, hand.version + 1, LONG_AGO),
      ).toBeUndefined();
      expect(await repo.unfinished(LONG_AGO)).toEqual([]);
      const last = await pool.query(
        'SELECT status, actor FROM cohost_request_events ORDER BY id DESC LIMIT 1',
      );
      expect(last.rows).toEqual([{ status: 'accepted', actor: 'system' }]);
    });

    it('finishes one whose process died, never one still being changed', async () => {
      const at = await claimed(await created());
      const soon = () => new Date(Date.now() + 60_000);
      expect(await repo.unfinished(LONG_AGO)).toEqual([]);
      expect(
        await repo.acceptListed(at.id, at.version, LONG_AGO),
      ).toBeUndefined();
      expect(await repo.unfinished(soon())).toHaveLength(1);
      expect(await repo.acceptListed(at.id, at.version, soon())).toMatchObject({
        status: 'accepted',
        decidedBy: HOST,
      });
    });

    it('waits while another change to the hosts of the event is running', async () => {
      const at = await claimed(await created());
      const hand = await repo.finish(at.id, at.version, 'needs_hand', {
        failure: 'It broke',
      });
      const other = await claimed(await created({ memberId: BEN }));
      expect(
        await repo.acceptListed(hand.id, hand.version, LONG_AGO),
      ).toBeUndefined();
      await repo.finish(other.id, other.version, 'pending', {});
      expect(
        await repo.acceptListed(hand.id, hand.version, LONG_AGO),
      ).toMatchObject({ status: 'accepted' });
    });

    it('one on its way out is never accepted, declined or withdrawn', async () => {
      let mine = await leave(await acceptedCohost(), 'stepped_down');
      const hand = { failure: 'It broke' };
      mine = await repo.finish(mine.id, mine.version, 'needs_hand', hand);
      expect(
        await repo.claim(mine.id, mine.version, 'accepting', HOST, LONG_AGO),
      ).toBe('stale');
      expect(
        await repo.acceptAsIs(mine.id, mine.version, HOST),
      ).toBeUndefined();
      expect(await repo.unfinished(new Date())).toEqual([]);
      expect(
        await repo.acceptListed(mine.id, mine.version, new Date()),
      ).toBeUndefined();
      expect(
        await repo.close(
          mine.id,
          mine.version,
          'declined',
          HOST,
          null,
          'needs_hand',
        ),
      ).toBeUndefined();
      // A host's Remove does not change that they stepped down themselves.
      mine = await leave(mine, 'removed');
      expect(mine.leaving).toBe('stepped_down');
    });

    it('adds the way out to tables made before it, once', async () => {
      const request = await created();
      await pool.query('ALTER TABLE cohost_requests DROP COLUMN leaving');
      await ensureCohostSchema(pool);
      await ensureCohostSchema(pool);
      expect((await repo.get(request.id))?.leaving).toBeNull();
    });

    it('tells which host changes came after the baseline', async () => {
      const note = (memberId: string, eventId = EVENT) =>
        repo.recordHostChange({ eventId, memberId, action: 'remove' });
      await note('5009');
      const mine = await claimed(await created());
      await repo.saveBaseline(mine.id, mine.version, BASELINE);
      const saved = (await repo.get(mine.id))?.baseline;
      await note(BEN);
      await note(BEN, '2');
      // Saved again on a retry: still from the first time.
      await repo.saveBaseline(mine.id, mine.version, saved);
      const kept = (await repo.get(mine.id))?.baseline?.lastChange ?? '';
      expect(await repo.hostChangesAfter(EVENT, kept)).toMatchObject([
        { memberId: BEN, action: 'remove' },
      ]);
    });

    it('adds the baseline to tables made before it, once', async () => {
      const request = await created();
      await pool.query('ALTER TABLE cohost_requests DROP COLUMN baseline');
      await ensureCohostSchema(pool);
      await ensureCohostSchema(pool);
      expect((await repo.get(request.id))?.baseline).toBeNull();
    });

    it('refuses finish on an old version, or an end that does not fit', async () => {
      const mine = await claimed(await created());
      expect(await repo.finish(mine.id, 1, 'accepted', {})).toBeUndefined();
      expect(
        await repo.finish(mine.id, mine.version, 'stepped_down', {}),
      ).toBeUndefined();
      expect(await repo.get(mine.id)).toEqual(mine);
    });

    it('knows who answered and when, not who finished it or changed it last', async () => {
      const other = '900';
      const mine = await created();
      expect(await repo.answer(mine.id)).toBeUndefined();
      // Given back to waiting: that was no answer.
      const early = await claimed(mine);
      const again = await repo.finish(early.id, early.version, 'pending', {
        note: null,
      });
      expect(await repo.answer(mine.id)).toBeUndefined();
      const held = await claimed(again);
      const hand = await repo.finish(held.id, held.version, 'needs_hand', {
        failure: 'It broke',
        note: 'Yes',
      });
      const answered = await repo.answer(mine.id);
      expect(answered).toEqual({ by: HOST, at: held.updatedAt });
      // Someone else's Retry, and leaving later, do not change the answer.
      const retried = await repo.claim(
        hand.id,
        hand.version,
        'accepting',
        other,
        LONG_AGO,
      );
      if (typeof retried === 'string') {
        throw new Error(retried);
      }
      await leave(
        await repo.finish(retried.id, retried.version, 'accepted', {}),
        'removed',
      );
      expect(await repo.answer(mine.id)).toEqual(answered);

      const theirs = await created({ memberId: BEN });
      const no = await repo.close(theirs.id, 1, 'declined', other, 'No');
      expect(await repo.answer(theirs.id)).toEqual({
        by: other,
        at: no?.updatedAt,
      });
    });

    it('credits a no after a yes that needed a hand to who said no', async () => {
      const other = '900';
      const held = await claimed(await created());
      const hand = await repo.finish(held.id, held.version, 'needs_hand', {
        failure: 'It broke',
        note: 'Yes',
      });
      const no = await repo.close(
        hand.id,
        hand.version,
        'declined',
        other,
        'Sorry, no.',
        'needs_hand',
      );
      expect(no?.decisionNote).toBe('Sorry, no.');
      expect(no?.updatedAt).not.toEqual(held.updatedAt);
      expect(await repo.answer(held.id)).toEqual({
        by: other,
        at: no?.updatedAt,
      });
    });

    describe('reminders', () => {
      const DAY = 24 * 60 * 60 * 1000;
      const ago = (days: number) => new Date(Date.now() - days * DAY);
      const age = (id: string, days: number) =>
        pool.query('UPDATE cohost_requests SET created_at = $2 WHERE id = $1', [
          id,
          ago(days),
        ]);
      const due = async () =>
        (await repo.unanswered(ago(7), ago(2))).map((r) => r.id);

      it('finds waiting requests from 2 to 7 days old, oldest first', async () => {
        const first = await created();
        const second = await created({ memberId: BEN });
        const fresh = await created({ eventId: '322222222' });
        const old = await created({ eventId: '333333333' });
        await age(first.id, 3);
        await age(second.id, 2.1);
        await age(fresh.id, 1.9);
        await age(old.id, 7.1);
        expect(await due()).toEqual([first.id, second.id]);
        await repo.close(first.id, 1, 'declined', HOST, null);
        expect(await due()).toEqual([second.id]);
      });

      it('is claimed once, also when two processes ask at once', async () => {
        const request = await created();
        await age(request.id, 3);
        const claims = await Promise.all([
          repo.claimReminder(request.id, EVENT, new Date()),
          repo.claimReminder(request.id, EVENT, new Date()),
        ]);
        expect(claims.sort()).toEqual([false, true]);
        expect(await due()).toEqual([]);
        // The page a host has open still works: its version is the same.
        expect((await repo.get(request.id))?.version).toBe(request.version);
      });

      it('is not claimed for one that was answered, or moved to another event', async () => {
        const answered = await created();
        await repo.close(answered.id, 1, 'declined', HOST, null);
        expect(await repo.claimReminder(answered.id, EVENT, new Date())).toBe(
          false,
        );
        const moved = await created({ memberId: BEN });
        await repo.moveEvent(EVENT, '322222222', HOST, [HOST], new Date());
        expect(await repo.claimReminder(moved.id, EVENT, new Date())).toBe(
          false,
        );
      });

      it('stays claimed on a recreated event', async () => {
        const request = await created();
        await age(request.id, 3);
        await repo.claimReminder(request.id, EVENT, new Date());
        await repo.moveEvent(EVENT, '322222222', HOST, [HOST], new Date());
        expect(await due()).toEqual([]);
      });

      it('adds its column to tables made before it, also with two starts at once', async () => {
        const request = await created();
        await age(request.id, 3);
        await pool.query('ALTER TABLE cohost_requests DROP COLUMN reminded_at');
        await Promise.all([ensureCohostSchema(pool), ensureCohostSchema(pool)]);
        expect(await due()).toEqual([request.id]);
      });
    });

    it('keeps comments in order, on their own request', async () => {
      const [a, b] = [await created(), await created({ memberId: BEN })];
      const first = await repo.addComment(a.id, ANN, 'Sample Ann', 'Hi\nthere');
      await repo.addComment(a.id, HOST, 'Sample Host', 'Hello');
      expect(first).toMatchObject({
        authorId: ANN,
        authorName: 'Sample Ann',
        body: 'Hi\nthere',
      });
      expect((await repo.comments(a.id)).map((c) => c.body)).toEqual([
        'Hi\nthere',
        'Hello',
      ]);
      expect(await repo.comments(b.id)).toEqual([]);
      await expect(
        repo.addComment(a.id, ANN, 'Sample Ann', 'x'.repeat(1001)),
      ).rejects.toThrow();
      await expect(
        repo.addComment('99', ANN, 'Sample Ann', 'x'),
      ).rejects.toThrow();
    });

    it('records the host changes the site made', async () => {
      const before = new Date(Date.now() - 60_000);
      await repo.recordHostChange({
        eventId: EVENT,
        memberId: ANN,
        action: 'add',
      });
      // One that was not sent after all leaves no trace.
      await repo.takeBackHostChange(
        await repo.recordHostChange({
          eventId: EVENT,
          memberId: BEN,
          action: 'add',
        }),
      );
      expect(await repo.hostChangesSince([EVENT], before)).toEqual([
        {
          eventId: EVENT,
          memberId: ANN,
          action: 'add',
          at: expect.any(Date) as Date,
        },
      ]);
      expect(await repo.hostChangesSince(['2'], before)).toEqual([]);
      expect(
        await repo.hostChangesSince([EVENT], new Date(Date.now() + 60_000)),
      ).toEqual([]);
    });
  },
);
