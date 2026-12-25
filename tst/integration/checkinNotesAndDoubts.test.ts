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

import { runDoubtTick } from '../../src/lib/checkin/doubtTick.js';
import { checkinNoteLinks } from '../../src/lib/checkin/noteLinks.js';
import type { CheckinAnswer } from '../../src/lib/checkin/types.js';
import type { LogEntry } from '../../src/lib/helpers/discordLogger.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { sampleEvent } from '../web/host/checkinFakes.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

// Invented people and one invented event.
const EVENT = '900';
const ANA = '1001';
const HOST = '4242';
const COHOST = '4343';
const T = Date.parse('2026-12-12T02:30:00Z');

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'check-in notes and doubts',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCheckinRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('checkin_notes');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 6,
      });
      await ensureCheckinSchema(pool);
    });
    beforeEach(async () => {
      await pool.query(
        `TRUNCATE member_photo_checks, event_checkin_marks, event_checkin_log,
                  event_checkin_state, event_checkin_doubts, event_checkin_notes
                  RESTART IDENTITY`,
      );
      repo = new PostgresCheckinRepository(pool);
    });
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const report = (
      over: {
        sentBy?: string;
        eventId?: string;
        once?: string;
        again?: string;
      } = {},
    ) =>
      repo.claimNote({
        eventId: EVENT,
        kind: 'not-on-list',
        memberId: null,
        sentBy: HOST,
        ...over,
      });
    const add = (noteId: string | undefined, once?: string) =>
      repo.claimNote({
        eventId: EVENT,
        kind: 'not-on-list-add',
        memberId: null,
        sentBy: HOST,
        noteId,
        once,
      });

    describe('the number of someone who is not on the list', () => {
      it('counts up per event, and added words carry the number of their note', async () => {
        const first = await report();
        expect(first).toMatchObject({ state: 'claimed', person: 1 });
        expect(await add(first.id)).toMatchObject({
          state: 'claimed',
          person: 1,
        });
        const second = await report({ sentBy: COHOST });
        expect(second.person).toBe(2);
        expect((await add(second.id)).person).toBe(2);
        expect((await report({ eventId: '901' })).person).toBe(1);
        expect(
          (await repo.notesOf(EVENT)).map((n) => [n.kind, n.person]),
        ).toEqual([
          ['not-on-list', 1],
          ['not-on-list-add', 1],
          ['not-on-list', 2],
          ['not-on-list-add', 2],
        ]);
      });

      it('two hosts at the same moment never share one', async () => {
        const all = await Promise.all(
          [HOST, COHOST, HOST, COHOST, HOST].map((sentBy) =>
            report({ sentBy }),
          ),
        );
        expect(all.map((n) => n.person).sort()).toEqual([1, 2, 3, 4, 5]);
      });

      it('is kept for the same person when the note did not go, and never given to another', async () => {
        const failed = await report();
        const other = await report({ sentBy: COHOST });
        await repo.releaseNote(failed.id ?? '');
        // Said to have failed, and not the note words go to.
        expect(
          (await repo.notesOf(EVENT)).map((n) => [n.id, n.failed === true]),
        ).toEqual([
          [failed.id, true],
          [other.id, false],
        ]);
        // Somebody else is reported: a number nobody has read.
        expect((await report({ sentBy: COHOST })).person).toBe(3);
        // Nobody else can take it up.
        expect(
          (await report({ sentBy: COHOST, again: failed.id })).person,
        ).toBe(4);
        const again = await report({ again: failed.id });
        expect(again).toMatchObject({ state: 'claimed', person: 1 });
        // It is the newest now: words can be added to it.
        expect(await add(again.id)).toMatchObject({
          state: 'claimed',
          person: 1,
        });
        // Used once.
        await repo.releaseNote(again.id ?? '');
        expect((await report({ again: failed.id })).state).toBe('claimed');
      });

      it('also when it was the only one: the next person is number 2', async () => {
        await repo.releaseNote((await report()).id ?? '');
        expect((await report()).person).toBe(2);
      });

      it('a failed note uses up none of the five, taken up again or not', async () => {
        const failed = await report();
        await repo.releaseNote(failed.id ?? '');
        for (let n = 0; n < 5; n += 1) {
          // eslint-disable-next-line no-await-in-loop
          expect((await report()).state).toBe('claimed');
        }
        expect((await report()).state).toBe('limit');
        expect((await report({ again: failed.id })).state).toBe('limit');
      });

      it('a note from before numbers has none, and later numbers count it', async () => {
        await pool.query(
          `INSERT INTO event_checkin_notes (event_id, kind, sent_by) VALUES ($1, 'not-on-list', $2)`,
          [EVENT, HOST],
        );
        const [old] = await repo.notesOf(EVENT);
        expect(old.sending).toBeUndefined();
        expect(old.person).toBeUndefined();
        expect((await add(old.id)).person).toBeUndefined();
        expect((await report()).person).toBe(2);
      });
    });

    it('notes 9 and 10 are in the right order: 10 is the newest, and takes the words', async () => {
      await pool.query(
        `SELECT setval(pg_get_serial_sequence('event_checkin_notes', 'id'), 8)`,
      );
      const nine = await report();
      const ten = await report({ sentBy: COHOST });
      expect([nine.id, ten.id]).toEqual(['9', '10']);
      expect((await repo.notesOf(EVENT)).map((n) => n.id)).toEqual(['9', '10']);
      expect((await add('9')).state).toBe('moved');
      expect((await add('10')).state).toBe('claimed');
    });

    describe('the same form sent twice', () => {
      it('is one note, whichever comes first, and the second is told which', async () => {
        const [a, b] = await Promise.all([
          report({ once: 'form-one1' }),
          report({ once: 'form-one1' }),
        ]);
        expect([a.state, b.state].sort()).toEqual(['claimed', 'sending']);
        expect(a.id).toBe(b.id);
        expect(a.person).toBe(b.person);
        await repo.noteSent(a.id ?? '');
        expect(await report({ once: 'form-one1' })).toMatchObject({
          state: 'already',
          id: a.id,
        });
        // Another form, or another host's, is another person.
        expect((await report({ once: 'form-two2' })).person).toBe(2);
        expect(
          (await report({ once: 'form-one1', sentBy: COHOST })).person,
        ).toBe(3);
      });

      it('added words too, also at the limit of three', async () => {
        const note = await report();
        await add(note.id, 'words-001');
        await add(note.id, 'words-002');
        const [a, b] = await Promise.all([
          add(note.id, 'words-003'),
          add(note.id, 'words-003'),
        ]);
        expect([a.state, b.state].sort()).toEqual(['claimed', 'sending']);
        expect((await add(note.id, 'words-004')).state).toBe('limit');
      });

      it('but a page the browser kept can report somebody else later', async () => {
        const first = await report({ once: 'form-one1' });
        await repo.noteSent(first.id ?? '');
        await pool.query(
          `UPDATE event_checkin_notes SET sent_at = sent_at - interval '11 seconds'`,
        );
        expect(await report({ once: 'form-one1' })).toMatchObject({
          state: 'claimed',
          person: 2,
        });
      });

      it('and one that failed goes out again, with its number', async () => {
        const first = await report({ once: 'form-one1' });
        await repo.releaseNote(first.id ?? '');
        expect(await repo.noteState(first.id ?? '')).toBe('failed');
        expect(await report({ once: 'form-one1' })).toMatchObject({
          state: 'claimed',
          person: 1,
        });
      });
    });

    describe('a note cut off by a site stop', () => {
      const later = (minutes: number) =>
        pool.query(
          `UPDATE event_checkin_notes SET sent_at = sent_at - make_interval(mins => $1)
            WHERE state = 'sending'`,
          [minutes],
        );

      it('counts as not sent after five minutes, and not before', async () => {
        const { id } = await report();
        await later(4);
        expect(await repo.notesOf(EVENT)).toEqual([
          {
            id,
            kind: 'not-on-list',
            memberId: null,
            person: 1,
            by: HOST,
            sending: true,
          },
        ]);
        await later(2);
        expect(await repo.notesOf(EVENT)).toEqual([
          {
            id,
            kind: 'not-on-list',
            memberId: null,
            person: 1,
            by: HOST,
            failed: true,
          },
        ]);
        expect(await repo.noteState(id ?? '')).toBe('failed');
      });

      it('uses up none of the five, takes no words, and can be sent again with its number', async () => {
        const cut = await report();
        await later(6);
        expect((await add(cut.id)).state).toBe('moved');
        for (let n = 0; n < 4; n += 1) {
          // eslint-disable-next-line no-await-in-loop
          expect((await report()).state).toBe('claimed');
        }
        expect(await report({ again: cut.id })).toMatchObject({
          state: 'claimed',
          person: 1,
        });
        expect((await report()).state).toBe('limit');
        expect((await repo.notesOf(EVENT)).map((n) => n.id)).not.toContain(
          cut.id,
        );
      });

      it('the same form, sent again after that, is the same person', async () => {
        await report({ once: 'form-one1' });
        await later(6);
        expect(await report({ once: 'form-one1' })).toMatchObject({
          state: 'claimed',
          person: 1,
        });
        expect(await repo.notesOf(EVENT)).toHaveLength(1);
      });

      it('added words cut off are not counted as one of the three', async () => {
        const note = await report();
        await repo.noteSent(note.id ?? '');
        await add(note.id);
        await later(6);
        for (let n = 0; n < 3; n += 1) {
          // eslint-disable-next-line no-await-in-loop
          expect((await add(note.id)).state).toBe('claimed');
        }
        expect((await add(note.id)).state).toBe('limit');
      });

      it('is posted after all when that is known late', async () => {
        const { id } = await report();
        await later(6);
        await repo.noteSent(id ?? '');
        expect(await repo.noteState(id ?? '')).toBe('sent');
      });
    });

    it('a note is given back by its own id: never the other one its host has under way', async () => {
      const first = await report();
      const second = await report();
      await repo.releaseNote(first.id ?? '');
      expect(
        (await repo.notesOf(EVENT)).map((n) => [n.id, n.failed === true]),
      ).toEqual([
        [first.id, true],
        [second.id, false],
      ]);
    });

    describe('a "not sure"', () => {
      const press = (
        answer: CheckinAnswer | null,
        seq: number,
        over: {
          by?: string;
          client?: string;
          seen?: CheckinAnswer | null;
          at?: number;
        } = {},
      ) =>
        repo
          .mark({
            eventId: EVENT,
            memberId: ANA,
            answer,
            markedBy: over.by ?? HOST,
            at: new Date(T + (over.at ?? seq) * 1000),
            queued: true,
            seen: over.seen,
            sent: { client: over.client ?? 'phone-a', seq },
          })
          .catch((error: Error) => error.name);
      const stands = (host = HOST) =>
        repo.doubtStands({ eventId: EVENT, memberId: ANA, host });
      const waiting = async () =>
        (await repo.waitingDoubts(new Date(0), 10)).map((d) => d.host);
      const cohost = (answer: CheckinAnswer | null, seq: number) =>
        press(answer, seq, { by: COHOST, client: 'phone-b' });

      it.each<[string, CheckinAnswer | null]>([
        ['matched', 'matched'],
        ['taken away', null],
      ])(
        'counts when its own later answer was refused, and a co-host has the person %s',
        async (_what, answer) => {
          if (answer === null) {
            await cohost('here', 1);
          }
          await cohost(answer, 2);
          // The later answer of this phone arrives first, and is refused.
          expect(
            await press('no-show', 9, {
              at: 9,
              seen: answer === null ? 'here' : null,
            }),
          ).toBe('CheckinUnseenError');
          expect(await stands()).toBe(false);
          await press('not-sure', 8);
          expect(await stands()).toBe(true);
          expect(await waiting()).toEqual([HOST]);
          // It changed no mark.
          expect((await repo.marksOf(EVENT)).map((m) => m.answer)).toEqual(
            answer === null ? [] : [answer],
          );
        },
      );

      it('counts when a co-host settled the person after its own later Here', async () => {
        await press('here', 9);
        await cohost('matched', 10);
        await press('not-sure', 8);
        expect(await stands()).toBe(true);
      });

      it('does not count when its own later answer took it back, even if one after that did not', async () => {
        for (const back of ['matched', null] as const) {
          // eslint-disable-next-line no-await-in-loop
          await press(back, 9);
          // eslint-disable-next-line no-await-in-loop
          await press('no-show', 10);
          // eslint-disable-next-line no-await-in-loop
          await press('not-sure', 8);
          // eslint-disable-next-line no-await-in-loop
          expect(await stands()).toBe(false);
          // eslint-disable-next-line no-await-in-loop
          await pool.query(
            'TRUNCATE event_checkin_marks, event_checkin_log, event_checkin_doubts',
          );
        }
      });

      it("its own host's later match takes it back, a co-host's does not", async () => {
        await press('not-sure', 1);
        await cohost('matched', 2);
        expect(await stands()).toBe(true);
        await press('not-sure', 3, { seen: 'matched' });
        await press('matched', 4);
        expect(await stands()).toBe(false);
        expect(await waiting()).toEqual([]);
        // Not sure again: it counts again.
        await press('not-sure', 5);
        expect(await stands()).toBe(true);
      });

      it('that cannot be a mark is kept as a doubt, and is never a mark, a match or a no-show', async () => {
        await repo.doubt({
          eventId: EVENT,
          memberId: ANA,
          host: HOST,
          at: new Date(T),
          sent: { client: 'phone-a', seq: 1 },
        });
        expect(await stands()).toBe(true);
        expect(await repo.marksOf(EVENT)).toEqual([]);
        expect(await repo.photoChecked([ANA])).toEqual(new Set());
        expect(await repo.logOf(EVENT)).toEqual([]);
      });

      it('nor is it kept once the same phone has taken it back', async () => {
        await press('matched', 9);
        await repo.doubt({
          eventId: EVENT,
          memberId: ANA,
          host: HOST,
          at: new Date(T),
          sent: { client: 'phone-a', seq: 8 },
        });
        expect(await stands()).toBe(false);
      });
    });

    describe('a "not sure" that arrives after leadership corrected the mark', () => {
      const phone = (seq: number) => ({
        eventId: EVENT,
        memberId: ANA,
        host: HOST,
        at: new Date(T + seq * 1000),
        sent: { client: 'phone-a', seq },
      });
      const mark = (
        answer: CheckinAnswer | null,
        over: Partial<Parameters<typeof repo.mark>[0]> = {},
      ) =>
        repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer,
          markedBy: COHOST,
          at: new Date(T),
          ...over,
        });
      const correct = (answer: CheckinAnswer | null, seen: CheckinAnswer) =>
        mark(answer, {
          markedBy: '8001',
          at: new Date(T + 60_000),
          seen,
          late: true,
        });
      const doubts = async () =>
        (
          await pool.query<{ doubted_at: Date; withdrawn: boolean }>(
            'SELECT doubted_at, withdrawn FROM event_checkin_doubts',
          )
        ).rows;
      const waiting = async () =>
        (await repo.waitingDoubts(new Date(0), 10)).map((d) => d.host);

      it.each(['here', 'no-show', null] as const)(
        'is kept with its own date and told; the correction to %s stands',
        async (answer) => {
          await mark('matched');
          await correct(answer, 'matched');
          await repo.doubt(phone(8));
          expect(await doubts()).toEqual([
            { doubted_at: new Date(T + 8000), withdrawn: false },
          ]);
          expect(await waiting()).toEqual([HOST]);
          expect((await repo.marksOf(EVENT)).map((m) => m.answer)).toEqual(
            answer === null ? [] : [answer],
          );
          expect(await repo.photoChecked([ANA])).toEqual(new Set());
        },
      );

      it('an older one that arrives last leaves the newer one waiting for its note', async () => {
        const press = (answer: CheckinAnswer, seq: number, seconds = seq) =>
          mark(answer, {
            markedBy: HOST,
            at: new Date(T + seconds * 1000),
            sent: { client: 'phone-a', seq },
          });
        await press('matched', 2);
        await press('not-sure', 3);
        expect(await waiting()).toEqual([HOST]);
        const before = await doubts();
        // Stuck on the way since before the match, so it has its arrival time.
        await press('not-sure', 1, 8);
        expect(await waiting()).toEqual([HOST]);
        expect(await doubts()).toEqual(before);
        expect((await repo.marksOf(EVENT)).map((m) => m.answer)).toEqual([
          'not-sure',
        ]);
      });

      it('settled by the same phone: counts for the photo again once leadership took that match back, and is no news', async () => {
        await mark('matched', {
          markedBy: HOST,
          at: new Date(T + 9000),
          queued: true,
          sent: { client: 'phone-a', seq: 9 },
        });
        // While the match stands it stays settled.
        await repo.doubt(phone(8));
        expect(await doubts()).toEqual([]);
        await correct('here', 'matched');
        await repo.doubt(phone(8));
        // As when it had arrived before the match.
        const kept = [{ doubted_at: new Date(T + 8000), withdrawn: true }];
        expect(await doubts()).toEqual(kept);
        expect(await waiting()).toEqual([]);
        // The same when it comes as a mark, before the phone hears of closing.
        await pool.query('TRUNCATE event_checkin_doubts');
        await mark('not-sure', {
          markedBy: HOST,
          at: phone(8).at,
          queued: true,
          sent: phone(8).sent,
        });
        expect(await doubts()).toEqual(kept);
        expect((await repo.marksOf(EVENT))[0].answer).toBe('here');
        // One of theirs that is newer than the match is news, and stays so.
        await repo.doubt(phone(12));
        await repo.doubt(phone(8));
        expect(await doubts()).toEqual([
          { doubted_at: new Date(T + 12_000), withdrawn: false },
        ]);
        expect(await waiting()).toEqual([HOST]);
      });

      it('taken back by the same phone removing the mark, it stays gone', async () => {
        await mark('here');
        await mark(null, {
          markedBy: HOST,
          at: new Date(T + 9000),
          queued: true,
          sent: { client: 'phone-a', seq: 9 },
        });
        await repo.doubt(phone(8));
        expect(await doubts()).toEqual([]);
      });
    });

    describe('what still has to reach leadership', () => {
      const about = {
        eventId: EVENT,
        kind: 'not-sure' as const,
        memberId: ANA,
        sentBy: HOST,
      };
      const doubt = (host = HOST) =>
        repo.doubt({
          eventId: EVENT,
          memberId: ANA,
          host,
          at: new Date(T),
        });
      const waiting = (since = new Date(0)) => repo.waitingDoubts(since, 10);

      it('is a doubt with no note, once per person, until its note is sent', async () => {
        await doubt();
        await doubt(COHOST);
        expect(await waiting()).toEqual([
          { eventId: EVENT, memberId: ANA, host: HOST, via: 'host' },
        ]);
        expect(await waiting(new Date(T + 1))).toEqual([]);
        const claim = await repo.claimNote(about);
        // Under way: nobody else sends it, and it is not said to be there.
        expect(await waiting()).toEqual([]);
        expect((await repo.claimNote(about)).state).toBe('sending');
        expect((await repo.notesOf(EVENT))[0].sending).toBe(true);
        await repo.noteSent(claim.id ?? '');
        expect((await repo.claimNote(about)).state).toBe('already');
        expect((await repo.notesOf(EVENT))[0].sending).toBeUndefined();
        expect(await waiting()).toEqual([]);
      });

      it('comes back when the note did not go, or the site stopped half way', async () => {
        await doubt();
        const first = await repo.claimNote(about);
        await repo.releaseNote(first.id ?? '');
        expect(await waiting()).toHaveLength(1);
        const second = await repo.claimNote(about);
        expect(second.state).toBe('claimed');
        await pool.query(
          `UPDATE event_checkin_notes SET sent_at = now() - interval '6 minutes'`,
        );
        expect(await waiting()).toHaveLength(1);
        // Two at once: one takes it over.
        const both = await Promise.all([
          repo.claimNote(about),
          repo.claimNote(about),
        ]);
        expect(both.map((c) => c.state).sort()).toEqual(['claimed', 'sending']);
      });

      it('says when it is from leadership looking in, a mark or not, as they said it last', async () => {
        const said = (via: 'host' | 'leadership', at: number) =>
          repo.doubt({
            eventId: EVENT,
            memberId: ANA,
            host: HOST,
            via,
            at: new Date(T + at),
          });
        const whose = async () => (await waiting()).map((d) => d.via);
        await said('leadership', 0);
        expect(await whose()).toEqual(['leadership']);
        await said('host', 2000);
        expect(await whose()).toEqual(['host']);
        // An older one that arrives later does not change it.
        await said('leadership', 1000);
        expect(await whose()).toEqual(['host']);
        await repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer: 'not-sure',
          markedBy: HOST,
          via: 'leadership',
          at: new Date(T + 3000),
        });
        expect(await whose()).toEqual(['leadership']);
        // Nor does what becomes of the mark.
        await repo.mark({
          eventId: EVENT,
          memberId: ANA,
          answer: 'here',
          markedBy: COHOST,
          at: new Date(T + 4000),
        });
        expect(await whose()).toEqual(['leadership']);
      });

      it('one cut off half way goes again with the 5-minute job, with its links and who it is from', async () => {
        await repo.doubt({
          eventId: EVENT,
          memberId: ANA,
          host: HOST,
          via: 'leadership',
          at: new Date(),
        });
        const alert = vi.fn(async (_entry: LogEntry) => true);
        const tick = () =>
          runDoubtTick({
            now: () => new Date(),
            active: async () => true,
            store: async () => repo,
            event: async () => sampleEvent(),
            alert,
          });
        await repo.claimNote(about);
        expect(await tick()).toBe(0);
        await pool.query(
          `UPDATE event_checkin_notes SET sent_at = now() - interval '6 minutes'`,
        );
        expect(await tick()).toBe(1);
        expect(await tick()).toBe(0);
        expect(alert).toHaveBeenCalledTimes(1);
        const [entry] = alert.mock.calls[0];
        expect(entry.title).toBe(
          'Check-in: leadership was not sure about a photo',
        );
        expect(entry.fields?.at(-1)).toEqual({
          name: 'Open',
          value: checkinNoteLinks({
            eventId: EVENT,
            memberId: ANA,
            sentBy: HOST,
            via: 'leadership',
          }),
        });
      });

      it('leaves out the events it is told to, so newer ones are reached', async () => {
        await doubt();
        await repo.doubt({
          eventId: '901',
          memberId: ANA,
          host: HOST,
          at: new Date(T + 1000),
        });
        const events = async (without?: string[]) =>
          (await repo.waitingDoubts(new Date(0), 1, without)).map(
            (d) => d.eventId,
          );
        expect(await events()).toEqual([EVENT]);
        expect(await events([EVENT])).toEqual(['901']);
        expect(await events([EVENT, '901'])).toEqual([]);
      });

      it('a note from before this was kept counts as sent', async () => {
        await doubt();
        await pool.query(
          `INSERT INTO event_checkin_notes (event_id, kind, member_id, sent_by)
           VALUES ($1, 'not-sure', $2, $3)`,
          [EVENT, ANA, HOST],
        );
        expect(await waiting()).toEqual([]);
        expect((await repo.claimNote(about)).state).toBe('already');
      });
    });

    it('tables made before this get the new columns, twice without harm', async () => {
      await pool.query(
        `ALTER TABLE event_checkin_notes DROP COLUMN state, DROP COLUMN person_no, DROP COLUMN once;
         ALTER TABLE event_checkin_doubts DROP COLUMN withdrawn, DROP COLUMN by_leadership`,
      );
      await Promise.all([ensureCheckinSchema(pool), ensureCheckinSchema(pool)]);
      expect((await report()).person).toBe(1);
    });
  },
);
