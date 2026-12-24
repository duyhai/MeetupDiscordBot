import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

// Invented people and one invented event.
const EVENT = '900';
const ANA = '1001';
const KAI = '1002';
const HOST = '4242';
const COHOST = '4343';
const NOW = new Date('2026-12-12T02:30:00Z');

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCheckinRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCheckinRepository;

    const mark = (
      memberId: string,
      answer: Parameters<PostgresCheckinRepository['mark']>[0]['answer'],
      over: { eventId?: string; markedBy?: string; at?: Date } = {},
    ) =>
      repo.mark({
        eventId: over.eventId ?? EVENT,
        memberId,
        answer,
        markedBy: over.markedBy ?? HOST,
        at: over.at ?? NOW,
      });
    const checked = async (...ids: string[]) => [
      ...(await repo.photoChecked(ids)),
    ];

    beforeAll(async () => {
      schema = await useIsolatedSchema('checkin');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureCheckinSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE member_photo_checks, event_checkin_marks, event_checkin_log,
                  event_checkin_state, event_checkin_notes RESTART IDENTITY`,
      );
      repo = new PostgresCheckinRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('the schema can be made twice and keeps what it holds', async () => {
      await mark(ANA, 'matched');
      await ensureCheckinSchema(pool);
      expect(await checked(ANA)).toEqual([ANA]);
    });

    it('matched marks the member photo-checked; not-sure and here do not', async () => {
      const made = await mark(ANA, 'matched');
      await mark(KAI, 'not-sure');
      await mark('1003', 'here');
      expect(made).toEqual({
        eventId: EVENT,
        memberId: ANA,
        answer: 'matched',
        markedBy: HOST,
        markedAt: NOW,
      });
      expect(await checked(ANA, KAI, '1003')).toEqual([ANA]);
      const { rows } = await pool.query(
        'SELECT source, checked_by, event_id FROM member_photo_checks',
      );
      expect(rows).toEqual([
        { source: 'host', checked_by: HOST, event_id: EVENT },
      ]);
    });

    it('photoChecked with nobody to ask about asks nothing', async () => {
      expect(await checked()).toEqual([]);
    });

    it('undo of matched removes the photo check made at this event', async () => {
      await mark(ANA, 'matched');
      expect(await mark(ANA, null)).toBeNull();
      expect(await checked(ANA)).toEqual([]);
      expect(await repo.marksOf(EVENT)).toEqual([]);
    });

    it('changing matched to not-sure or no-show removes the photo check made at this event', async () => {
      await mark(ANA, 'matched');
      await mark(ANA, 'not-sure');
      expect(await checked(ANA)).toEqual([]);
      await mark(ANA, 'matched');
      await mark(ANA, 'no-show');
      expect(await checked(ANA)).toEqual([]);
    });

    it('undo never removes a backfill photo check', async () => {
      await pool.query(
        `INSERT INTO member_photo_checks (meetup_member_id, checked_at, source, checked_by, batch_id)
         VALUES ($1, now(), 'backfill', '7777', 1)`,
        [ANA],
      );
      await mark(ANA, 'matched');
      await mark(ANA, null);
      expect(await checked(ANA)).toEqual([ANA]);
    });

    it('undo never removes a photo check made at an earlier event', async () => {
      await mark(ANA, 'matched', { eventId: '800' });
      await mark(ANA, 'matched');
      await mark(ANA, null);
      expect(await checked(ANA)).toEqual([ANA]);
    });

    it('a second answer replaces the first and both are in the log', async () => {
      await mark(ANA, 'here');
      const later = new Date(NOW.getTime() + 60_000);
      const second = await mark(ANA, 'no-show', {
        markedBy: COHOST,
        at: later,
      });
      expect(second).toMatchObject({
        answer: 'no-show',
        markedBy: COHOST,
        markedAt: later,
      });
      expect(await repo.marksOf(EVENT)).toEqual([second]);
      expect(await repo.logOf(EVENT)).toEqual([
        { memberId: ANA, oldAnswer: null, newAnswer: 'here', actor: HOST },
        {
          memberId: ANA,
          oldAnswer: 'here',
          newAnswer: 'no-show',
          actor: COHOST,
        },
      ]);
    });

    it('two hosts marking the same person at once: one wins, and the log has both in order', async () => {
      await Promise.all([
        mark(ANA, 'here'),
        mark(ANA, 'no-show', { markedBy: COHOST }),
      ]);
      const marks = await repo.marksOf(EVENT);
      const log = await repo.logOf(EVENT);
      expect(marks).toHaveLength(1);
      expect(log).toHaveLength(2);
      expect(log[0].oldAnswer).toBeNull();
      expect(log[1].oldAnswer).toBe(log[0].newAnswer);
      expect(marks[0].answer).toBe(log[1].newAnswer);
    });

    it('an undo of nothing writes nothing', async () => {
      expect(await mark(ANA, null)).toBeNull();
      expect(await repo.logOf(EVENT)).toEqual([]);
    });

    it("marks of one event are not another event's", async () => {
      await mark(ANA, 'here');
      await mark(ANA, 'no-show', { eventId: '901' });
      expect((await repo.marksOf(EVENT)).map((m) => m.answer)).toEqual([
        'here',
      ]);
    });

    it('the table takes the answers kept for late drop-outs', async () => {
      await mark(ANA, 'forgiven');
      await mark(KAI, 'came-anyway');
      expect((await repo.marksOf(EVENT)).map((m) => m.answer).sort()).toEqual([
        'came-anyway',
        'forgiven',
      ]);
    });

    it('refuses an answer it does not know, and an id that is not one', async () => {
      await expect(mark(ANA, 'maybe' as never)).rejects.toThrow();
      await expect(mark('not-an-id', 'here')).rejects.toThrow();
      expect(await repo.marksOf(EVENT)).toEqual([]);
    });

    it('an event is not finished until finish, which keeps who and when', async () => {
      expect(await repo.stateOf(EVENT)).toEqual({
        eventId: EVENT,
        finishedAt: null,
        finishedBy: null,
      });
      await repo.finish(EVENT, HOST, NOW);
      // A second finish keeps the first.
      await repo.finish(EVENT, COHOST, new Date(NOW.getTime() + 5_000));
      expect(await repo.stateOf(EVENT)).toEqual({
        eventId: EVENT,
        finishedAt: NOW,
        finishedBy: HOST,
      });
    });

    it('a note about one member is claimed once per event and kind', async () => {
      const claim = (kind: 'not-sure' | 'pass-on', eventId = EVENT) =>
        repo.claimNote({ eventId, kind, memberId: ANA, sentBy: HOST });
      expect(await claim('not-sure')).toBe('claimed');
      expect(await claim('not-sure')).toBe('already');
      expect(await claim('pass-on')).toBe('claimed');
      expect(await claim('not-sure', '901')).toBe('claimed');
      expect(await repo.notesOf(EVENT)).toEqual([
        { kind: 'not-sure', memberId: ANA },
        { kind: 'pass-on', memberId: ANA },
      ]);
    });

    it('not-on-the-list notes stop at five per event, even sent at once', async () => {
      const claim = () =>
        repo.claimNote({
          eventId: EVENT,
          kind: 'not-on-list',
          memberId: null,
          sentBy: HOST,
        });
      const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(claim));
      expect(results.filter((r) => r === 'claimed')).toHaveLength(5);
      expect(results.filter((r) => r === 'limit')).toHaveLength(2);
      expect(await claim()).toBe('limit');
    });

    it('words added to a note: three per note, never counted as notes', async () => {
      const claim = (
        kind: 'not-on-list' | 'not-on-list-add',
        eventId = EVENT,
      ) => repo.claimNote({ eventId, kind, memberId: null, sentBy: HOST });
      // Nothing to add to yet.
      expect(await claim('not-on-list-add')).toBe('limit');
      for (let note = 1; note <= 5; note += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect(await claim('not-on-list')).toBe('claimed');
        // eslint-disable-next-line no-await-in-loop
        const adds = await Promise.all(
          [1, 2, 3, 4, 5].map(() => claim('not-on-list-add')),
        );
        expect(adds.filter((r) => r === 'claimed')).toHaveLength(3);
        expect(adds.filter((r) => r === 'limit')).toHaveLength(2);
      }
      // Fifteen additions did not use up the five notes; the sixth note does.
      expect(await claim('not-on-list')).toBe('limit');
      expect(await claim('not-on-list-add')).toBe('limit');
      expect(
        (await repo.notesOf(EVENT)).map((n) => n.kind).slice(0, 5),
      ).toEqual([
        'not-on-list',
        'not-on-list-add',
        'not-on-list-add',
        'not-on-list-add',
        'not-on-list',
      ]);
      // Another event has its own notes.
      expect(await claim('not-on-list-add', '901')).toBe('limit');
      // An addition never names a member.
      await expect(
        repo.claimNote({
          eventId: EVENT,
          kind: 'not-on-list-add',
          memberId: ANA,
          sentBy: HOST,
        }),
      ).rejects.toThrow(RangeError);
    });
  },
);
