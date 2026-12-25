import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  CheckinFinishedError,
  CheckinStaleError,
  CheckinUnseenError,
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

    describe('a late correction by leadership', () => {
      const LEADER = '8001';
      const LATER = new Date(NOW.getTime() + 9 * 24 * 3_600_000);
      const late = (
        answer: 'here' | 'no-show' | null,
        seen: 'here' | 'no-show' | 'matched',
        memberId = ANA,
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId,
          answer,
          seen,
          markedBy: LEADER,
          at: LATER,
          late: true,
        });

      it('keeps who, when and what it said before, and takes back the photo match of this event only', async () => {
        await mark(ANA, 'matched');
        expect(await checked(ANA)).toEqual([ANA]);
        await late('here', 'matched');
        expect(await repo.marksOf(EVENT)).toEqual([
          {
            eventId: EVENT,
            memberId: ANA,
            answer: 'here',
            markedBy: LEADER,
            markedAt: LATER,
          },
        ]);
        expect(await checked(ANA)).toEqual([]);
        const { rows } = await pool.query(
          'SELECT old_answer, new_answer, actor, at FROM event_checkin_log ORDER BY id',
        );
        expect(rows[1]).toEqual({
          old_answer: 'matched',
          new_answer: 'here',
          actor: LEADER,
          at: LATER,
        });
        // One made at another event stays.
        await mark(KAI, 'matched', { eventId: '901' });
        await mark(KAI, 'matched');
        await late('no-show', 'matched', KAI);
        expect(await checked(KAI)).toEqual([KAI]);
      });

      it('takes a mark away after Finish, and never puts one back', async () => {
        await mark(ANA, 'no-show');
        await repo.finish(EVENT, HOST, NOW, [ANA]);
        await expect(mark(ANA, null)).rejects.toThrow(CheckinFinishedError);
        await late(null, 'no-show');
        expect(await repo.marksOf(EVENT)).toEqual([]);
        // The page was loaded while the mark was there.
        await expect(late('here', 'no-show')).rejects.toThrow(
          CheckinUnseenError,
        );
        expect(await repo.marksOf(EVENT)).toEqual([]);
      });

      it('the store alone refuses someone with no mark, also when nothing says what the page showed', async () => {
        await expect(
          repo.mark({
            eventId: EVENT,
            memberId: ANA,
            answer: 'here',
            markedBy: LEADER,
            at: LATER,
            late: true,
          }),
        ).rejects.toThrow(CheckinUnseenError);
        expect(await repo.marksOf(EVENT)).toEqual([]);
      });

      it('changes nothing when the page showed another answer', async () => {
        await mark(ANA, 'here');
        await expect(late('no-show', 'matched')).rejects.toThrow(
          CheckinUnseenError,
        );
        expect((await repo.marksOf(EVENT))[0].answer).toBe('here');
      });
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
      expect(await repo.finish(EVENT, HOST, NOW, [])).toBe(true);
      // A second finish keeps the first.
      expect(
        await repo.finish(EVENT, COHOST, new Date(NOW.getTime() + 5_000), []),
      ).toBe(true);
      expect(await repo.stateOf(EVENT)).toEqual({
        eventId: EVENT,
        finishedAt: NOW,
        finishedBy: HOST,
      });
    });

    it('Finish checks again, inside its own transaction, that everyone it was told about is marked', async () => {
      await mark(ANA, 'here');
      expect(await repo.finish(EVENT, HOST, NOW, [ANA, KAI])).toBe(false);
      expect((await repo.stateOf(EVENT)).finishedAt).toBeNull();
      await mark(KAI, 'no-show');
      // Another event's marks do not count for this one.
      await mark('1003', 'here', { eventId: '901' });
      expect(await repo.finish(EVENT, HOST, NOW, [ANA, KAI, '1003'])).toBe(
        false,
      );
      expect(await repo.finish(EVENT, HOST, NOW, [ANA, KAI])).toBe(true);
      expect((await repo.stateOf(EVENT)).finishedBy).toBe(HOST);
    });

    it('after Finish a mark can be changed and never taken away', async () => {
      await mark(ANA, 'here');
      await repo.finish(EVENT, HOST, NOW, [ANA]);
      await expect(mark(ANA, null)).rejects.toBeInstanceOf(
        CheckinFinishedError,
      );
      expect((await repo.marksOf(EVENT)).map((m) => m.answer)).toEqual([
        'here',
      ]);
      expect((await mark(ANA, 'no-show'))?.answer).toBe('no-show');
      // Another event is not finished.
      await mark(ANA, 'here', { eventId: '901' });
      expect(await mark(ANA, null, { eventId: '901' })).toBeNull();
    });

    it('Finish and Undo at once: never a finished event with someone unmarked', async () => {
      for (let round = 0; round < 12; round += 1) {
        const eventId = String(2000 + round);
        // eslint-disable-next-line no-await-in-loop
        await mark(ANA, 'here', { eventId });
        // eslint-disable-next-line no-await-in-loop
        const [finished, undone] = await Promise.allSettled([
          repo.finish(eventId, HOST, NOW, [ANA]),
          mark(ANA, null, { eventId }),
        ]);
        // eslint-disable-next-line no-await-in-loop
        const state = await repo.stateOf(eventId);
        // eslint-disable-next-line no-await-in-loop
        const marks = await repo.marksOf(eventId);
        if (state.finishedAt !== null) {
          expect(marks).toHaveLength(1);
          expect(undone.status).toBe('rejected');
        } else {
          expect(marks).toHaveLength(0);
          expect(finished).toEqual({ status: 'fulfilled', value: false });
        }
      }
    });

    it('a mark that waited on a phone is refused when the row changed after it was made', async () => {
      const at = (minutes: number) =>
        new Date(NOW.getTime() + minutes * 60_000);
      const queued = (
        memberId: string,
        answer: 'here' | 'no-show' | null,
        when: Date,
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId,
          answer,
          markedBy: HOST,
          at: when,
          queued: true,
        });
      // Nothing newer: it is taken, and kept with the time it was made.
      expect((await queued(ANA, 'here', at(1)))?.markedAt).toEqual(at(1));
      // The co-host changes it at minute 5; a mark from minute 3 arrives late.
      await mark(ANA, 'no-show', { markedBy: COHOST, at: at(5) });
      await expect(queued(ANA, 'here', at(3))).rejects.toBeInstanceOf(
        CheckinStaleError,
      );
      expect((await repo.marksOf(EVENT))[0]).toMatchObject({
        answer: 'no-show',
        markedBy: COHOST,
      });
      // A later one is taken.
      expect((await queued(ANA, 'here', at(6)))?.answer).toBe('here');
      // An undo counts as a change too: an older mark does not come back.
      await mark(KAI, 'here', { at: at(1) });
      await mark(KAI, null, { at: at(4) });
      await expect(queued(KAI, 'no-show', at(2))).rejects.toBeInstanceOf(
        CheckinStaleError,
      );
      expect((await repo.marksOf(EVENT)).map((m) => m.memberId)).toEqual([ANA]);
      // The refusals wrote nothing to the log.
      expect(
        (await repo.logOf(EVENT)).filter((l) => l.memberId === KAI),
      ).toHaveLength(2);
      // One not marked as queued is never refused for its time.
      expect((await mark(ANA, 'no-show', { at: at(0) }))?.answer).toBe(
        'no-show',
      );
    });

    describe('a host counted as here when they opened check-in', () => {
      const open = (over: { eventId?: string; at?: Date } = {}) =>
        repo.countHereOnOpening({
          eventId: over.eventId ?? EVENT,
          memberId: HOST,
          at: over.at ?? NOW,
        });
      const AUTOMATIC = {
        eventId: EVENT,
        memberId: HOST,
        answer: 'here',
        markedBy: HOST,
        markedAt: NOW,
        automatic: true,
      };
      const later = (minutes: number) =>
        new Date(NOW.getTime() + minutes * 60_000);

      it('is marked here, logged as automatic, and not photo-checked', async () => {
        expect(await open()).toEqual(AUTOMATIC);
        expect(await repo.marksOf(EVENT)).toEqual([AUTOMATIC]);
        expect(await repo.logOf(EVENT)).toEqual([
          {
            memberId: HOST,
            oldAnswer: null,
            newAnswer: 'here',
            actor: HOST,
            automatic: true,
          },
        ]);
        expect(await checked(HOST)).toEqual([]);
      });

      it('opening again, or in two tabs at once, writes one mark and one log line', async () => {
        const both = await Promise.all([open(), open(), open()]);
        expect(both).toEqual([AUTOMATIC, AUTOMATIC, AUTOMATIC]);
        expect(await open({ at: later(5) })).toEqual(AUTOMATIC);
        expect(await repo.marksOf(EVENT)).toEqual([AUTOMATIC]);
        expect(await repo.logOf(EVENT)).toHaveLength(1);
      });

      it("never replaces a co-host's answer, nor one a co-host took away", async () => {
        const given = await mark(HOST, 'no-show', { markedBy: COHOST });
        expect(await open()).toEqual(given);
        await mark(HOST, null, { markedBy: COHOST });
        expect(await open()).toBeNull();
        expect(await repo.marksOf(EVENT)).toEqual([]);
        expect(await repo.logOf(EVENT)).toHaveLength(2);
      });

      it('can be changed or taken away by a co-host, and then stays that way', async () => {
        await open();
        const changed = await mark(HOST, 'no-show', {
          markedBy: COHOST,
          at: later(1),
        });
        expect(changed).not.toHaveProperty('automatic');
        expect(await repo.marksOf(EVENT)).toEqual([changed]);
        expect((await repo.logOf(EVENT))[1]).toEqual({
          memberId: HOST,
          oldAnswer: 'here',
          newAnswer: 'no-show',
          actor: COHOST,
        });
        expect(await open()).toEqual(changed);
        await mark(HOST, null, { markedBy: COHOST, at: later(2) });
        expect(await open()).toBeNull();
      });

      it('a co-host pressing at the same moment always wins', async () => {
        for (let round = 0; round < 12; round += 1) {
          const eventId = String(3000 + round);
          // eslint-disable-next-line no-await-in-loop
          await Promise.all([
            open({ eventId }),
            mark(HOST, 'no-show', { eventId, markedBy: COHOST }),
          ]);
          // eslint-disable-next-line no-await-in-loop
          expect(await repo.marksOf(eventId)).toMatchObject([
            { answer: 'no-show', markedBy: COHOST },
          ]);
        }
      });

      it("does not turn away a co-host's mark that waited on a phone", async () => {
        await open({ at: later(10) });
        const waited = await repo.mark({
          eventId: EVENT,
          memberId: HOST,
          answer: 'no-show',
          markedBy: COHOST,
          at: later(5),
          queued: true,
        });
        expect(waited?.answer).toBe('no-show');
        expect(await repo.marksOf(EVENT)).toEqual([waited]);
      });

      it('writes nothing at a finished event', async () => {
        await repo.finish(EVENT, COHOST, NOW, []);
        expect(await open()).toBeNull();
        expect(await repo.marksOf(EVENT)).toEqual([]);
        expect(await repo.logOf(EVENT)).toEqual([]);
      });

      it('refuses an id that is not one', async () => {
        await expect(open({ eventId: '0900' })).rejects.toThrow(RangeError);
      });

      it('tables made before the column was added get it', async () => {
        await mark(ANA, 'here');
        await pool.query(
          `ALTER TABLE event_checkin_marks DROP COLUMN automatic;
           ALTER TABLE event_checkin_log DROP COLUMN automatic;`,
        );
        await ensureCheckinSchema(pool);
        expect((await repo.marksOf(EVENT))[0]).not.toHaveProperty('automatic');
        expect(await open()).toEqual(AUTOMATIC);
      });
    });

    describe("one sign-in's own order", () => {
      const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);
      const send = (
        answer: 'here' | 'no-show' | null,
        seq: number,
        arrivedAs: number,
        over: { client?: string; by?: string } = {},
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer,
          markedBy: over.by ?? HOST,
          at: at(arrivedAs),
          queued: true,
          sent: { client: over.client ?? 'phone', seq },
        });
      const now = async () => (await repo.marksOf(EVENT)).map((m) => m.answer);

      it('a correction wins though the first mark was stamped later', async () => {
        await send('no-show', 1, 1.5);
        await send('here', 2, 0.7);
        expect(await now()).toEqual(['here']);
      });

      it('a mark made first and arriving last changes nothing, and is no error', async () => {
        await send('here', 2, 0.7);
        expect((await send('no-show', 1, 3))?.answer).toBe('here');
        expect(await repo.logOf(EVENT)).toHaveLength(1);
      });

      it('the same after an Undo, even one that had nothing to take away yet', async () => {
        expect(await send(null, 2, 0.7)).toBeNull();
        expect(await send('no-show', 1, 3)).toBeNull();
        expect(await now()).toEqual([]);
        await send('here', 3, 4);
        await send(null, 4, 5);
        expect(await send('here', 3, 6)).toBeNull();
        expect(await now()).toEqual([]);
      });

      it('both at once: the one made last stands', async () => {
        for (let round = 0; round < 10; round += 1) {
          // eslint-disable-next-line no-await-in-loop
          await Promise.all([
            send('no-show', round * 2 + 1, 2),
            send('here', round * 2 + 2, 1),
          ]);
          // eslint-disable-next-line no-await-in-loop
          expect(await now()).toEqual(['here']);
        }
      });

      it("sent again after its answer was lost: written once, and a co-host's later answer stands", async () => {
        await send('here', 1, 1);
        expect((await send('here', 1, 1.2))?.answer).toBe('here');
        expect(await repo.logOf(EVENT)).toHaveLength(1);
        await mark(ANA, 'no-show', { markedBy: COHOST, at: at(3) });
        expect((await send('here', 1, 1))?.answer).toBe('no-show');
        expect(await now()).toEqual(['no-show']);
      });

      it("a co-host's newer mark still wins, and so does the same host's on another device", async () => {
        for (const [client, by] of [
          ['cohost-phone', COHOST],
          ['laptop', HOST],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await repo.mark({
            eventId: EVENT,
            memberId: ANA,
            answer: null,
            markedBy: HOST,
            at: at(0),
          });
          // eslint-disable-next-line no-await-in-loop
          await pool.query('TRUNCATE event_checkin_log');
          // eslint-disable-next-line no-await-in-loop
          await send('no-show', 1, 300, { client, by });
          // Made two minutes earlier, with no signal; a higher number means
          // nothing between two devices.
          // eslint-disable-next-line no-await-in-loop
          await expect(send('here', 99, 180)).rejects.toBeInstanceOf(
            CheckinStaleError,
          );
          // eslint-disable-next-line no-await-in-loop
          expect(await now()).toEqual(['no-show']);
          // Made after it: taken.
          // eslint-disable-next-line no-await-in-loop
          await send('here', 100, 301);
          // eslint-disable-next-line no-await-in-loop
          expect(await now()).toEqual(['here']);
        }
      });

      it('an Undo sent again after Finish is no error when it had landed', async () => {
        await send('here', 1, 1);
        await send(null, 2, 2);
        await send('here', 3, 3);
        await repo.finish(EVENT, HOST, NOW, [ANA]);
        expect((await send(null, 2, 2))?.answer).toBe('here');
      });
    });

    describe('an answer the page was not showing', () => {
      const from = (
        answer: 'here' | 'no-show' | 'matched' | null,
        seen: 'here' | 'no-show' | 'matched' | null | undefined,
        over: { client?: string; seq?: number; by?: string } = {},
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer,
          seen,
          markedBy: over.by ?? HOST,
          at: NOW,
          sent: over.client
            ? { client: over.client, seq: over.seq ?? 1 }
            : undefined,
        });
      const stored = async () => (await repo.marksOf(EVENT))[0]?.answer ?? null;

      it('is never replaced or taken away: the error carries what stands', async () => {
        await from('no-show', null, { client: 'b', by: COHOST });
        for (const [answer, seen] of [
          ['here', null],
          ['here', 'matched'],
          [null, 'here'],
        ] as const) {
          // eslint-disable-next-line no-await-in-loop
          const error: unknown = await from(answer, seen, {
            client: 'a',
            seq: 5,
          }).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(CheckinUnseenError);
          expect((error as CheckinUnseenError).standing).toMatchObject({
            answer: 'no-show',
            markedBy: COHOST,
          });
        }
        expect(await stored()).toBe('no-show');
        // One change; the refused number is kept, as a line that changes
        // nothing.
        expect(
          (await repo.logOf(EVENT)).filter((l) => l.oldAnswer !== l.newAnswer),
        ).toHaveLength(1);
        // Seen, it can be.
        await from('here', 'no-show', { client: 'a', seq: 6 });
        expect(await stored()).toBe('here');
      });

      it('nor is a mark someone took away put back as another', async () => {
        await from('here', null, { client: 'a', seq: 1 });
        await from(null, 'here', { client: 'b', by: COHOST });
        await expect(
          from('no-show', 'here', { client: 'a', seq: 2 }),
        ).rejects.toMatchObject({ standing: null });
        expect(await stored()).toBeNull();
      });

      it("this sign-in's own last answer, the same answer, and an automatic one do not count", async () => {
        await from('no-show', null, { client: 'a', seq: 1 });
        // The list had not been drawn again when they corrected it.
        await from('here', null, { client: 'a', seq: 2 });
        expect(await stored()).toBe('here');
        await from('here', null, { client: 'b', by: COHOST });
        expect(await stored()).toBe('here');
        await repo.countHereOnOpening({
          eventId: EVENT,
          memberId: COHOST,
          at: NOW,
        });
        const made = await repo.mark({
          eventId: EVENT,
          memberId: COHOST,
          answer: 'no-show',
          seen: null,
          markedBy: HOST,
          at: NOW,
        });
        expect(made?.answer).toBe('no-show');
      });

      it("one's own answer that a co-host changed since does count, and one sent again is still no error", async () => {
        await from('here', null, { client: 'a', seq: 1 });
        await from('no-show', 'here', { client: 'b', by: COHOST });
        await expect(
          from('matched', 'here', { client: 'a', seq: 2 }),
        ).rejects.toBeInstanceOf(CheckinUnseenError);
        expect(await from('here', null, { client: 'a', seq: 1 })).toMatchObject(
          { answer: 'no-show' },
        );
      });

      it('two hosts at once from the same unmarked page: the second is refused', async () => {
        const results = await Promise.allSettled([
          from('here', null, { client: 'a' }),
          from('no-show', null, { client: 'b', by: COHOST }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([
          'fulfilled',
          'rejected',
        ]);
      });
    });

    describe('the same answer again, and a refused one that arrives late', () => {
      const at = (minutes: number) =>
        new Date(NOW.getTime() + minutes * 60_000);
      const send = (
        client: string,
        seq: number,
        answer: 'here' | 'no-show' | null,
        seen: 'here' | 'no-show' | null,
        minutes: number,
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer,
          seen,
          markedBy: client === 'a' ? HOST : COHOST,
          at: at(minutes),
          queued: true,
          sent: { client, seq },
        });
      const stored = async () => (await repo.marksOf(EVENT))[0];

      it('a mark that waited is taken when a co-host gave the very same answer since, and changes nothing', async () => {
        await send('b', 1, 'here', null, 5);
        const before = await stored();
        expect(await send('a', 1, 'here', null, 1)).toEqual(before);
        expect(await stored()).toEqual(before);
        expect(before).toMatchObject({ markedBy: COHOST, markedAt: at(5) });
        // An Undo of a mark that a co-host took away since, too.
        await send('b', 2, null, 'here', 6);
        expect(await send('a', 2, null, 'here', 2)).toBeNull();
      });

      it('it still has its place in line: an earlier answer of that phone arriving after it changes nothing', async () => {
        await send('a', 1, 'here', null, 1);
        await send('a', 3, 'here', 'here', 3);
        expect((await send('a', 2, 'no-show', 'here', 2))?.answer).toBe('here');
      });

      it('it counts as the latest answer of whoever gave it: an older waiting mark does not replace it, a newer one does', async () => {
        await send('b', 1, 'here', null, 1);
        const before = await stored();
        await send('a', 1, 'here', null, 9);
        // Made after the first answer, before the second host said the same.
        await expect(send('c', 1, 'no-show', 'here', 5)).rejects.toBeInstanceOf(
          CheckinStaleError,
        );
        expect(await stored()).toEqual(before);
        // Truly newer: taken, however late it arrives.
        expect((await send('c', 2, 'no-show', 'here', 10))?.answer).toBe(
          'no-show',
        );
      });

      it('one that waited itself counts from when it was made, not from when it arrived', async () => {
        await send('b', 1, 'here', null, 1);
        await send('a', 1, 'here', null, 3);
        expect((await send('c', 1, 'no-show', 'here', 5))?.answer).toBe(
          'no-show',
        );
      });

      it('both hosts who gave it can correct it at once, from the page that showed no mark', async () => {
        for (const [first, second] of [
          ['a', 'b'],
          ['b', 'a'],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await pool.query(
            'TRUNCATE event_checkin_marks, event_checkin_log RESTART IDENTITY',
          );
          // eslint-disable-next-line no-await-in-loop
          await send(first, 1, 'here', null, 1);
          // eslint-disable-next-line no-await-in-loop
          await send(second, 1, 'here', null, 2);
          // eslint-disable-next-line no-await-in-loop
          expect((await send('b', 2, 'no-show', null, 3))?.answer).toBe(
            'no-show',
          );
          // That is a change: the other one has not seen it.
          // eslint-disable-next-line no-await-in-loop
          await expect(send('a', 2, 'here', null, 4)).rejects.toBeInstanceOf(
            CheckinUnseenError,
          );
        }
      });

      it('the same over an automatic Here: the correction is taken, an older waiting mark is not', async () => {
        const counted = () =>
          repo.countHereOnOpening({ eventId: EVENT, memberId: ANA, at: NOW });
        await counted();
        await send('b', 1, 'here', null, 20);
        await expect(
          send('a', 1, 'no-show', 'here', 10),
        ).rejects.toBeInstanceOf(CheckinStaleError);
        expect(await stored()).toMatchObject({
          answer: 'here',
          markedBy: COHOST,
        });
        expect((await send('b', 2, 'no-show', null, 21))?.answer).toBe(
          'no-show',
        );
      });

      it('so does one sent by the plain form, which has no number', async () => {
        await send('b', 1, 'here', null, 1);
        await mark(ANA, 'here', { at: at(9) });
        await expect(send('c', 1, 'no-show', 'here', 5)).rejects.toBeInstanceOf(
          CheckinStaleError,
        );
      });

      it('the log tells a refused mark from a repeated answer', async () => {
        await send('b', 1, 'here', null, 5);
        await send('a', 1, 'here', null, 6);
        await expect(send('c', 1, 'no-show', null, 7)).rejects.toThrow();
        await expect(send('c', 2, 'no-show', 'here', 1)).rejects.toThrow();
        expect(await repo.logOf(EVENT)).toEqual([
          { memberId: ANA, oldAnswer: null, newAnswer: 'here', actor: COHOST },
          { memberId: ANA, oldAnswer: 'here', newAnswer: 'here', actor: HOST },
          {
            memberId: ANA,
            oldAnswer: 'here',
            newAnswer: 'here',
            actor: COHOST,
            refused: true,
          },
          {
            memberId: ANA,
            oldAnswer: 'here',
            newAnswer: 'here',
            actor: COHOST,
            refused: true,
          },
        ]);
      });

      it('a late copy of a refused mark is no error once a newer one of that phone was taken', async () => {
        await send('b', 1, 'no-show', null, 5);
        await expect(send('a', 5, 'here', null, 6)).rejects.toThrow();
        await send('a', 6, 'here', 'no-show', 7);
        await send('b', 2, 'no-show', 'here', 8);
        // Number 5 again: number 6 was the last word of that phone.
        expect((await send('a', 5, 'here', null, 9))?.answer).toBe('no-show');
      });

      it('nor once a co-host has given that very answer', async () => {
        await send('b', 1, 'no-show', null, 5);
        await expect(send('a', 5, 'here', null, 6)).rejects.toThrow();
        await send('b', 2, 'here', 'no-show', 7);
        expect((await send('a', 5, 'here', null, 8))?.answer).toBe('here');
      });

      it('a host counted by opening the page and then marked Here by a co-host is marked by the co-host', async () => {
        await repo.countHereOnOpening({
          eventId: EVENT,
          memberId: ANA,
          at: NOW,
        });
        await send('b', 1, 'here', 'here', 1);
        expect((await stored()).automatic).toBeUndefined();
        expect((await stored()).markedBy).toBe(COHOST);
      });

      it('a refused mark stays refused: its first copy, arriving after the co-host took theirs away, is not stored', async () => {
        await send('b', 1, 'no-show', null, 5);
        // Unseen, and too old: both are remembered.
        await expect(send('a', 7, 'here', null, 6)).rejects.toBeInstanceOf(
          CheckinUnseenError,
        );
        await expect(send('c', 7, 'here', 'no-show', 1)).rejects.toBeInstanceOf(
          CheckinStaleError,
        );
        await send('b', 2, null, 'no-show', 7);
        for (const client of ['a', 'c']) {
          // eslint-disable-next-line no-await-in-loop
          await expect(send(client, 7, 'here', null, 8)).rejects.toThrow();
          // An older one of that phone is late too, and no error.
          // eslint-disable-next-line no-await-in-loop
          expect(await send(client, 6, 'here', null, 8)).toBeNull();
        }
        expect(await stored()).toBeUndefined();
        // A new tap is a new number.
        expect((await send('a', 8, 'here', null, 9))?.answer).toBe('here');
      });

      it("a refused mark is nobody's change: the next one from that old page is refused as well", async () => {
        await send('b', 1, 'no-show', null, 1);
        await expect(send('a', 1, 'here', null, 2)).rejects.toThrow();
        await expect(send('a', 2, 'here', null, 3)).rejects.toBeInstanceOf(
          CheckinUnseenError,
        );
        // Nor does it turn away a co-host's mark that waited.
        expect((await send('c', 1, 'here', 'no-show', 2))?.answer).toBe('here');
      });
    });

    it('order numbers are compared within one sign-in, and a mark at the very same time is not stale', async () => {
      const send = (client: string, seq: number, answer: 'here' | 'no-show') =>
        repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer,
          markedBy: client === 'a' ? HOST : COHOST,
          at: NOW,
          queued: true,
          sent: { client, seq },
        });
      await send('a', 100, 'here');
      // A lower number from another phone is not a late one of this phone's.
      expect((await send('b', 1, 'no-show'))?.answer).toBe('no-show');
      expect((await repo.marksOf(EVENT))[0].answer).toBe('no-show');
    });

    it('an event id has one spelling: no leading zero', async () => {
      await expect(mark(ANA, 'here', { eventId: '0900' })).rejects.toThrow(
        RangeError,
      );
      await expect(repo.finish('0900', HOST, NOW, [])).rejects.toThrow(
        RangeError,
      );
      await expect(
        repo.claimNote({
          eventId: '0',
          kind: 'not-on-list',
          memberId: null,
          sentBy: HOST,
        }),
      ).rejects.toThrow(RangeError);
    });

    it('a claim that is given back can be claimed again', async () => {
      const about = {
        eventId: EVENT,
        kind: 'not-sure' as const,
        memberId: ANA,
        sentBy: HOST,
      };
      const first = await repo.claimNote(about);
      expect(first.state).toBe('claimed');
      expect((await repo.claimNote(about)).state).toBe('sending');
      await repo.releaseNote(first.id ?? '');
      expect(await repo.notesOf(EVENT)).toEqual([]);
      expect((await repo.claimNote(about)).state).toBe('claimed');
      // Not-on-the-list notes: only the one that did not go is given back.
      const note = {
        eventId: EVENT,
        kind: 'not-on-list' as const,
        memberId: null,
        sentBy: HOST,
      };
      const { id } = await repo.claimNote(note);
      const add = { ...note, kind: 'not-on-list-add' as const, noteId: id };
      await repo.claimNote(add);
      await repo.releaseNote((await repo.claimNote(add)).id ?? '');
      const going = async () =>
        (await repo.notesOf(EVENT)).filter((n) => !n.failed);
      expect((await going()).map((n) => n.kind)).toEqual([
        'not-sure',
        'not-on-list',
        'not-on-list-add',
      ]);
      // One that was posted stays posted.
      await repo.noteSent(id ?? '');
      await repo.releaseNote(id ?? '');
      expect(await going()).toHaveLength(3);
      // After five notes one is given back: a sixth can go.
      let last: string | undefined;
      for (let n = 0; n < 4; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        last = (await repo.claimNote(note)).id;
      }
      expect((await repo.claimNote(note)).state).toBe('limit');
      await repo.releaseNote(last ?? '');
      expect((await repo.claimNote(note)).state).toBe('claimed');
    });

    it('a note about one member is claimed once per event and kind', async () => {
      const claim = async (kind: 'not-sure' | 'pass-on', eventId = EVENT) => {
        const { state, id } = await repo.claimNote({
          eventId,
          kind,
          memberId: ANA,
          sentBy: HOST,
        });
        await repo.noteSent(id ?? '');
        return state;
      };
      expect(await claim('not-sure')).toBe('claimed');
      expect(await claim('not-sure')).toBe('already');
      expect(await claim('pass-on')).toBe('claimed');
      expect(await claim('not-sure', '901')).toBe('claimed');
      expect(await repo.notesOf(EVENT)).toEqual([
        {
          id: expect.any(String) as string,
          kind: 'not-sure',
          memberId: ANA,
          by: HOST,
        },
        {
          id: expect.any(String) as string,
          kind: 'pass-on',
          memberId: ANA,
          by: HOST,
        },
      ]);
    });

    it('not-on-the-list notes stop at five per event, even sent at once', async () => {
      const claim = async () =>
        (
          await repo.claimNote({
            eventId: EVENT,
            kind: 'not-on-list',
            memberId: null,
            sentBy: HOST,
          })
        ).state;
      const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(claim));
      expect(results.filter((r) => r === 'claimed')).toHaveLength(5);
      expect(results.filter((r) => r === 'limit')).toHaveLength(2);
      expect(await claim()).toBe('limit');
    });

    it('words added to a note: three per note, never counted as notes', async () => {
      let noteId: string | undefined;
      const claim = async (
        kind: 'not-on-list' | 'not-on-list-add',
        eventId = EVENT,
      ) => {
        const { state, id } = await repo.claimNote({
          eventId,
          kind,
          memberId: null,
          sentBy: HOST,
          noteId,
        });
        noteId = kind === 'not-on-list' && id ? id : noteId;
        return state;
      };
      // Nothing to add to yet.
      expect(await claim('not-on-list-add')).toBe('moved');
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
      expect(await claim('not-on-list-add', '901')).toBe('moved');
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

    it("words go only to the note they were written for: refused once anybody's newer note is in", async () => {
      const report = async (sentBy: string) =>
        (
          await repo.claimNote({
            eventId: EVENT,
            kind: 'not-on-list',
            memberId: null,
            sentBy,
          })
        ).id;
      const add = async (noteId: string | undefined, eventId = EVENT) =>
        (
          await repo.claimNote({
            eventId,
            kind: 'not-on-list-add',
            memberId: null,
            sentBy: HOST,
            noteId,
          })
        ).state;
      const first = await report(HOST);
      expect(first).toMatch(/^[1-9][0-9]*$/);
      expect(await add(first)).toBe('claimed');
      const second = await report(COHOST);
      expect(second).not.toBe(first);
      expect(await add(first)).toBe('moved');
      // Nothing was used up of the co-host's three.
      expect((await repo.notesOf(EVENT)).map((n) => [n.id, n.kind])).toEqual([
        [first, 'not-on-list'],
        [expect.any(String), 'not-on-list-add'],
        [second, 'not-on-list'],
      ]);
      // No id, another event, an id that is no note's or no number at all.
      expect(await add(undefined)).toBe('moved');
      expect(await add(second, '901')).toBe('moved');
      expect(await add('99999999999999999999')).toBe('moved');
      expect(await add("1' OR true")).toBe('moved');
      expect(await add(second)).toBe('claimed');
      // The newer note did not go after all: the first is the newest again.
      await repo.releaseNote(second ?? '');
      expect(await add(first)).not.toBe('moved');
    });

    it('words and a new note sent at the same moment: never on the new note', async () => {
      const base = { eventId: EVENT, memberId: null, sentBy: HOST };
      for (let i = 0; i < 4; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { id } = await repo.claimNote({ ...base, kind: 'not-on-list' });
        // eslint-disable-next-line no-await-in-loop
        const [, added] = await Promise.all([
          repo.claimNote({ ...base, sentBy: COHOST, kind: 'not-on-list' }),
          repo.claimNote({ ...base, kind: 'not-on-list-add', noteId: id }),
        ]);
        // eslint-disable-next-line no-await-in-loop
        const kinds = (await repo.notesOf(EVENT)).map((n) => n.kind);
        const at = kinds.lastIndexOf('not-on-list-add');
        expect(kinds.slice(-2)).toEqual(
          added.state === 'claimed'
            ? ['not-on-list-add', 'not-on-list']
            : ['not-on-list', 'not-on-list'],
        );
        expect(at).toBeLessThan(kinds.length - 1);
        // eslint-disable-next-line no-await-in-loop
        await pool.query('TRUNCATE event_checkin_notes');
      }
    });
  },
);
