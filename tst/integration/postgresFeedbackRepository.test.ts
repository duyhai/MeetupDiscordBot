import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  coHostsAmong,
  feedbackGoneBefore,
} from '../../src/lib/hostingPath/feedbackKept.js';
import {
  DASHBOARD_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
  ensureDashboardSchema,
} from '../../src/lib/repositories/dashboardPool.js';
import {
  COMFORTS,
  FEEDBACK_KEPT_MONTHS,
  NewAsk,
  PostgresFeedbackRepository,
  ensureFeedbackSchema,
} from '../../src/lib/repositories/postgresFeedbackRepository.js';
import { feedbackOf } from '../../src/lib/hostingPath/progress.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-23T20:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * DAY);
const ask = (over: Partial<NewAsk> = {}): NewAsk => ({
  eventId: '900',
  eventTitle: 'Sample noodle night',
  eventAt: days(-1),
  aboutId: '111',
  askedId: '5151',
  closesAt: days(13),
  ...over,
});

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresFeedbackRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresFeedbackRepository;
    const only = async () => (await repo.about(['111']))[0];

    beforeAll(async () => {
      schema = await useIsolatedSchema('cohost_feedback');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureFeedbackSchema(pool);
    });

    beforeEach(async () => {
      await pool.query(
        'TRUNCATE cohost_feedback, cohost_steps_done RESTART IDENTITY',
      );
      repo = new PostgresFeedbackRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('keeps its start date when the schema runs again', async () => {
      const first = await repo.startedAt();
      await ensureFeedbackSchema(pool);
      expect(await repo.startedAt()).toEqual(first);
      expect(Date.now() - first.getTime()).toBeLessThan(60 * 60 * 1000);
    });

    it('makes its tables only while it holds the schema lock', async () => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [
          DASHBOARD_LOCK_CLASS,
          SCHEMA_LOCK_KEY,
        ]);
        await expect(
          ensureFeedbackSchema(pool, { lockTimeoutMs: 100 }),
        ).rejects.toThrow('lock timeout');
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      await ensureFeedbackSchema(pool);
    });

    it('adds the asked-again count to a table made before it had one', async () => {
      await pool.query('ALTER TABLE cohost_feedback DROP COLUMN asked_again');
      await expect(repo.about(['111'])).rejects.toThrow('asked_again');
      await repo.add([ask()]);
      await ensureFeedbackSchema(pool);
      expect(await only()).toMatchObject({ askedId: '5151', askedAgain: 0 });
      expect(await repo.askAgain((await only()).id, NOW)).toBe('asked');
      // Running it again changes nothing.
      await ensureFeedbackSchema(pool);
      expect((await only()).askedAgain).toBe(1);
      await expect(
        pool.query('UPDATE cohost_feedback SET asked_again = -1'),
      ).rejects.toThrow();
    });

    it('lists what is not told yet oldest first', async () => {
      await repo.add([
        ask({ askedId: '5151' }),
        ask({ askedId: '6161' }),
        ask({ askedId: '7171' }),
      ]);
      const first = (await repo.untold(NOW))[0];
      // An update moves the row to the end of the table on disk.
      await repo.askAgain(first.id, NOW);
      expect((await repo.untold(NOW)).map((a) => a.askedId)).toEqual([
        '5151',
        '6161',
        '7171',
      ]);
    });

    it('adds each ask once', async () => {
      expect(await repo.add([ask(), ask({ askedId: '6161' })])).toBe(2);
      expect(await repo.add([ask(), ask({ aboutId: '222' })])).toBe(1);
      expect(await repo.add([])).toBe(0);
      const row = await only();
      expect(row).toMatchObject({
        ...ask(),
        toldAt: null,
        remindedAt: null,
        answer: null,
        privateNote: null,
        sharedNote: null,
        answeredAt: null,
        version: 1,
      });
    });

    it('refuses an ask of someone about themselves', async () => {
      await expect(repo.add([ask({ askedId: '111' })])).rejects.toThrow();
    });

    it('gives a claim to one of two callers', async () => {
      await repo.add([ask()]);
      const { id } = await only();
      const [a, b] = await Promise.all([
        repo.claim([id], 'told', NOW),
        repo.claim([id], 'told', NOW),
      ]);
      expect([a, b].sort((x, y) => x.length - y.length)).toEqual([[], [id]]);
      expect((await only()).toldAt).toEqual(NOW);
      expect(await repo.untold(NOW)).toEqual([]);
    });

    it('lists what is untold, and what is due a reminder, only while open and unanswered', async () => {
      await repo.add([
        ask(),
        ask({ eventId: '901', closesAt: days(-1) }),
        ask({ eventId: '902' }),
      ]);
      const untold = await repo.untold(NOW);
      expect(untold.map((a) => a.eventId).sort()).toEqual(['900', '902']);
      const ids = untold.map((a) => a.id);
      await repo.claim(ids, 'told', days(-4));
      expect(await repo.dueReminders(NOW, days(-5))).toEqual([]);
      const due = await repo.dueReminders(NOW, days(-3));
      expect(due.map((a) => a.id).sort()).toEqual(ids.sort());
      // One is answered, the other reminded: neither is due again.
      const answered = due[0];
      await repo.answer(
        answered.id,
        answered.askedId,
        answered.version,
        { answer: 'yes', privateNote: null, sharedNote: null },
        NOW,
      );
      expect(await repo.claim(ids, 'reminded', NOW)).toEqual([due[1].id]);
      expect(await repo.dueReminders(NOW, days(-3))).toEqual([]);
      // A reminder is never claimed before the telling.
      await repo.add([ask({ eventId: '903' })]);
      const fresh = (await repo.untold(NOW))[0];
      expect(await repo.claim([fresh.id], 'reminded', NOW)).toEqual([]);
    });

    it('lets only the person asked answer', async () => {
      await repo.add([ask()]);
      const row = await only();
      expect(
        await repo.answer(
          row.id,
          '111',
          row.version,
          { answer: 'yes', privateNote: 'mine', sharedNote: null },
          NOW,
        ),
      ).toBe('closed');
      expect(await only()).toEqual(row);
      expect(await repo.openFor('111', NOW)).toEqual([]);
      expect((await repo.openFor('5151', NOW)).map((a) => a.id)).toEqual([
        row.id,
      ]);
    });

    it('lets an answer change until it closes, and refuses an old version', async () => {
      await repo.add([ask()]);
      const row = await only();
      const input = {
        answer: 'support' as const,
        privateNote: 'Needed help with the list.',
        sharedNote: null,
      };
      expect(await repo.answer(row.id, '5151', 1, input, NOW)).toBe('saved');
      expect(await repo.answer(row.id, '5151', 1, input, NOW)).toBe('stale');
      expect(
        await repo.answer(
          row.id,
          '5151',
          2,
          { ...input, answer: 'absent', privateNote: null },
          days(1),
        ),
      ).toBe('saved');
      expect(await only()).toMatchObject({
        answer: 'absent',
        privateNote: null,
        answeredAt: days(1),
        version: 3,
      });
      // Still on Home, so it can be changed.
      expect(await repo.openFor('5151', days(1))).toHaveLength(1);
      expect(await repo.answer(row.id, '5151', 3, input, days(13))).toBe(
        'closed',
      );
      expect(await repo.openFor('5151', days(13))).toEqual([]);
    });

    it('keeps the first note for the co-host when the answer changes later', async () => {
      await repo.add([ask()]);
      const row = await only();
      await repo.answer(
        row.id,
        '5151',
        1,
        { answer: 'yes', privateNote: null, sharedNote: 'Thank you!' },
        NOW,
      );
      await repo.answer(
        row.id,
        '5151',
        2,
        { answer: 'not-yet', privateNote: null, sharedNote: 'Changed' },
        days(1),
      );
      expect(await only()).toMatchObject({
        answer: 'not-yet',
        sharedNote: 'Thank you!',
        sharedAt: NOW,
      });
    });

    it('reopens a closed ask for 7 days, once a day', async () => {
      await repo.add([ask({ closesAt: days(-1) })]);
      const row = await only();
      await repo.claim([row.id], 'told', days(-10));
      expect(await repo.askAgain(row.id, NOW)).toBe('asked');
      expect(await only()).toMatchObject({
        toldAt: null,
        remindedAt: null,
        closesAt: days(7),
      });
      expect((await repo.untold(NOW)).map((a) => a.id)).toEqual([row.id]);
      expect(await repo.askAgain(row.id, days(0.5))).toBe('too-soon');
      expect(await repo.askAgain(row.id, days(1))).toBe('asked');
      expect((await only()).askedAgain).toBe(2);
      expect(await repo.askAgain('99999', NOW)).toBe('answered');
    });

    it('asks again twice at most, and changes nothing the third time', async () => {
      await repo.add([ask({ closesAt: days(-1) })]);
      const row = await only();
      expect(await repo.askAgain(row.id, NOW)).toBe('asked');
      expect(await repo.askAgain(row.id, days(2))).toBe('asked');
      await repo.claim([row.id], 'told', days(2));
      const before = await only();
      expect(before.closesAt).toEqual(days(9));
      expect(await repo.askAgain(row.id, days(4))).toBe('limit');
      expect(await only()).toEqual(before);
    });

    it('never shortens how long an ask stays open', async () => {
      await repo.add([ask({ closesAt: days(13) })]);
      const row = await only();
      expect(await repo.askAgain(row.id, NOW)).toBe('asked');
      expect((await only()).closesAt).toEqual(days(13));
    });

    it('will not ask again once answered', async () => {
      await repo.add([ask()]);
      const row = await only();
      await repo.answer(
        row.id,
        '5151',
        1,
        { answer: 'yes', privateNote: null, sharedNote: null },
        NOW,
      );
      expect(await repo.askAgain(row.id, NOW)).toBe('answered');
    });

    it('tells someone how far their asks are, and nothing of what was said', async () => {
      await repo.add([
        ask({ eventId: '900', eventTitle: 'Sample noodle night' }),
        ask({
          eventId: '901',
          eventTitle: 'Sample hike',
          eventAt: days(-3),
          askedId: '6161',
        }),
        ask({ eventId: '902', aboutId: '222' }),
      ]);
      const [first] = await repo.about(['111']);
      await repo.answer(
        first.id,
        first.askedId,
        1,
        { answer: 'not-yet', privateNote: 'PRIVATE words', sharedNote: null },
        NOW,
      );
      const progress = await repo.progressOf('111');
      // Newest event first.
      expect(progress).toEqual([
        {
          eventTitle: 'Sample noodle night',
          answered: true,
          closesAt: days(13),
        },
        { eventTitle: 'Sample hike', answered: false, closesAt: days(13) },
      ]);
      expect(JSON.stringify(progress)).not.toMatch(/not-yet|PRIVATE|5151|6161/);
      expect(await repo.progressOf('999')).toEqual([]);
    });

    it('gives someone the notes left for them, newest first, and only the notes', async () => {
      await repo.add([
        ask({ eventId: '900', eventTitle: 'Sample noodle night' }),
        ask({ eventId: '901', eventTitle: 'Sample hike', askedId: '6161' }),
        ask({ eventId: '902', eventTitle: 'Sample tea', askedId: '7171' }),
        ask({ eventId: '903', aboutId: '222' }),
      ]);
      const asks = await repo.about(['111', '222']);
      const by = (eventId: string) => asks.find((a) => a.eventId === eventId);
      const say = (eventId: string, sharedNote: string | null, at: Date) =>
        repo.answer(
          by(eventId).id,
          by(eventId).askedId,
          1,
          { answer: 'support', privateNote: 'PRIVATE words', sharedNote },
          at,
        );
      await say('900', 'Thanks for greeting everyone!', days(0));
      await say('901', 'You were great with the list.', days(1));
      await say('902', null, days(1));
      await say('903', 'For someone else.', days(1));
      const notes = await repo.notesFor('111');
      expect(notes).toEqual([
        {
          eventTitle: 'Sample hike',
          eventAt: days(-1),
          askedId: '6161',
          sharedNote: 'You were great with the list.',
          sharedAt: days(1),
        },
        {
          eventTitle: 'Sample noodle night',
          eventAt: days(-1),
          askedId: '5151',
          sharedNote: 'Thanks for greeting everyone!',
          sharedAt: days(0),
        },
      ]);
      expect(JSON.stringify(notes)).not.toMatch(/support|PRIVATE/);
      expect(await repo.notesFor('5151')).toEqual([]);
    });

    it('gives the same notes and the same progress whatever the answer was', async () => {
      const seen: { notes: unknown[]; progress: unknown[] }[] = [];
      for (const [i, answer] of COMFORTS.entries()) {
        const aboutId = `30${i}`;
        // eslint-disable-next-line no-await-in-loop -- one person at a time
        await repo.add([ask({ eventId: '900', aboutId })]);
        // eslint-disable-next-line no-await-in-loop -- one person at a time
        const [asked] = await repo.about([aboutId]);
        // eslint-disable-next-line no-await-in-loop -- one person at a time
        await repo.answer(
          asked.id,
          asked.askedId,
          1,
          { answer, privateNote: 'PRIVATE words', sharedNote: 'Thanks!' },
          days(0),
        );
        seen.push({
          // eslint-disable-next-line no-await-in-loop -- one person at a time
          notes: await repo.notesFor(aboutId),
          // eslint-disable-next-line no-await-in-loop -- one person at a time
          progress: await repo.progressOf(aboutId),
        });
      }
      expect(seen).toHaveLength(4);
      expect(seen[0].notes).toHaveLength(1);
      expect(seen[0].notes[0]).toMatchObject({ sharedNote: 'Thanks!' });
      expect(seen[0].progress).toEqual([
        expect.objectContaining({ answered: true }),
      ]);
      // "They didn't come" reads exactly as "Yes" does.
      seen.forEach((one) => expect(one).toEqual(seen[0]));
    });

    it('lists what was asked about people, newest event first', async () => {
      await repo.add([
        ask({ eventId: '900', eventAt: days(-9) }),
        ask({ eventId: '901', eventAt: days(-2) }),
        ask({ eventId: '902', aboutId: '222' }),
      ]);
      expect((await repo.about(['111'])).map((a) => a.eventId)).toEqual([
        '901',
        '900',
      ]);
      expect(await repo.about([])).toEqual([]);
      expect(await repo.get('not-a-number')).toBeUndefined();
    });

    describe('welcomes', () => {
      beforeEach(async () => {
        await pool.query('TRUNCATE cohost_welcomes, cohost_welcome_start');
      });

      it('gives a claim once per person, ever, and to one of two callers', async () => {
        const both = await Promise.all([
          repo.claimWelcome('111', NOW),
          repo.claimWelcome('111', NOW),
        ]);
        expect(both.sort()).toEqual([false, true]);
        expect(await repo.claimWelcome('111', days(400))).toBe(false);
        expect(await repo.claimWelcome('222', NOW)).toBe(true);
        // Still taken after a restart, and after old feedback is deleted.
        await ensureFeedbackSchema(pool);
        await repo.purge(days(800), async () => []);
        expect(
          await new PostgresFeedbackRepository(pool).claimWelcome('111', NOW),
        ).toBe(false);
        await expect(repo.claimWelcome('not-an-id', NOW)).rejects.toThrow();
      });

      it('starts the first time it is asked, and never moves', async () => {
        // Making the tables does not start it.
        await ensureFeedbackSchema(pool);
        const { rows } = await pool.query('SELECT 1 FROM cohost_welcome_start');
        expect(rows).toEqual([]);
        expect(await repo.welcomeStartedAt(NOW)).toEqual(NOW);
        expect(await repo.welcomeStartedAt(days(3))).toEqual(NOW);
        await ensureFeedbackSchema(pool);
        expect(await repo.welcomeStartedAt(days(4))).toEqual(NOW);
      });

      it('adds its tables to a database that has only the feedback ones', async () => {
        await pool.query('DROP TABLE cohost_welcomes, cohost_welcome_start');
        await repo.add([ask()]);
        await ensureFeedbackSchema(pool);
        expect(await repo.claimWelcome('111', NOW)).toBe(true);
        expect(await only()).toMatchObject({ askedId: '5151' });
      });
    });

    describe('purge', () => {
      const OLD = new Date('2025-12-01T03:00:00Z');
      const nobody = async () => [];
      const kept = async () =>
        (
          await pool.query<Record<string, unknown>>(
            'SELECT * FROM cohost_steps_done ORDER BY member_id, step',
          )
        ).rows;
      const left = async () => {
        const { rows } = await pool.query<{ meetup_event_id: string }>(
          'SELECT meetup_event_id FROM cohost_feedback ORDER BY meetup_event_id',
        );
        return rows.map((r) => r.meetup_event_id);
      };
      /** Rows for events at these moments, then the ids left after a purge. */
      const keptOf = async (now: string, events: Record<string, string>) => {
        await repo.add(
          Object.entries(events).map(([eventId, eventAt]) =>
            ask({ eventId, eventAt: new Date(eventAt) }),
          ),
        );
        await repo.purge(new Date(now), nobody);
        return left();
      };

      it('keeps a row for exactly 12 months, and deletes it a minute later', async () => {
        expect(FEEDBACK_KEPT_MONTHS).toBe(12);
        await repo.add([
          ask({ eventId: '1', eventAt: new Date('2025-12-23T20:00:00Z') }),
          ask({ eventId: '2', eventAt: new Date('2025-12-23T19:59:00Z') }),
          ask({ eventId: '3' }),
        ]);
        expect(await repo.purge(NOW, nobody)).toBe(1);
        expect(await left()).toEqual(['1', '3']);
        expect(await repo.purge(NOW, nobody)).toBe(0);
        expect(await repo.purge(new Date(NOW.getTime() + 60_000), nobody)).toBe(
          1,
        );
        expect(await left()).toEqual(['3']);
      });

      it('deletes the whole row, answered or not, open or closed', async () => {
        const old = { eventAt: new Date('2025-12-01T03:00:00Z') };
        await repo.add([
          ask({ ...old, eventId: '1' }),
          ask({ ...old, eventId: '2', closesAt: days(-300) }),
          ask({ ...old, eventId: '3', closesAt: days(5) }),
          ask({ eventId: '4', aboutId: '222' }),
        ]);
        const answered = (await repo.about(['111'])).find(
          (a) => a.eventId === '1',
        );
        await repo.answer(
          answered.id,
          '5151',
          1,
          {
            answer: 'yes',
            privateNote: 'PRIVATE words',
            sharedNote: 'Thanks!',
          },
          NOW,
        );
        expect(await repo.purge(NOW, nobody)).toBe(3);
        expect(await repo.get(answered.id)).toBeUndefined();
        expect(await repo.notesFor('111')).toEqual([]);
        expect(await left()).toEqual(['4']);
      });

      // Past dates only: the database's own clock caps the cutoff.
      it('keeps feedback about a 29 February event until 1 March', async () => {
        // 7 PM Pacific on 2024-02-29. The next year has no such day.
        const event = { leap: '2024-03-01T03:00:00Z' };
        expect(await keptOf('2025-03-01T07:59:00Z', event)).toEqual(['leap']);
        expect(await keptOf('2025-03-01T08:01:00Z', event)).toEqual([]);
      });

      it('on 29 February goes back to 28 February of the year before', async () => {
        // Noon Pacific on both days.
        expect(
          await keptOf('2024-02-29T20:00:00Z', {
            before: '2023-02-28T19:59:00Z',
            same: '2023-02-28T20:00:00Z',
          }),
        ).toEqual(['same']);
      });

      it('goes by the Pacific clock when daylight saving differs a year apart', async () => {
        // Noon on 2024-03-11 is daylight time; noon on 2023-03-11 was not.
        expect(
          await keptOf('2024-03-11T19:00:00Z', {
            '1159': '2023-03-11T19:59:00Z',
            '1200': '2023-03-11T20:00:00Z',
          }),
        ).toEqual(['1200']);
        await pool.query('TRUNCATE cohost_feedback');
        // Noon on 2023-11-05 is standard time; noon on 2022-11-05 was not.
        expect(
          await keptOf('2023-11-05T20:00:00Z', {
            '1159': '2022-11-05T18:59:00Z',
            '1200': '2022-11-05T19:00:00Z',
          }),
        ).toEqual(['1200']);
      });

      it('goes back to the same moment as the pages do', async () => {
        for (const now of [
          '2025-03-01T07:59:00Z',
          '2024-02-29T20:00:00Z',
          '2024-03-11T19:00:00Z',
          '2023-11-05T20:00:00Z',
          '2025-07-04T06:30:00Z',
        ]) {
          const cutoff = feedbackGoneBefore(new Date(now)).getTime();
          // eslint-disable-next-line no-await-in-loop -- one date at a time
          const kept = await keptOf(now, {
            earlier: new Date(cutoff - 1).toISOString(),
            same: new Date(cutoff).toISOString(),
          });
          expect(kept, now).toEqual(['same']);
          // eslint-disable-next-line no-await-in-loop -- one date at a time
          await pool.query('TRUNCATE cohost_feedback');
        }
      });

      it("never deletes early for a fast server clock: the database's own time is the limit", async () => {
        const eventAt = new Date(Date.now() - 300 * DAY);
        await repo.add([ask({ eventAt })]);
        expect(await repo.purge(new Date(Date.now() + 200 * DAY), nobody)).toBe(
          0,
        );
        expect(await left()).toEqual(['900']);
      });

      it('keeps only the member and the step, answered about or not', async () => {
        const old = { eventAt: new Date('2025-12-01T03:00:00Z') };
        await repo.add([
          ask({ ...old, eventId: '1', aboutId: '111' }),
          ask({ ...old, eventId: '1', aboutId: '111', askedId: '6161' }),
          ask({ ...old, eventId: '2', aboutId: '222' }),
        ]);
        const answers = await repo.about(['111']);
        for (const row of answers) {
          // eslint-disable-next-line no-await-in-loop -- in order
          await repo.answer(
            row.id,
            row.askedId,
            1,
            { answer: 'absent', privateNote: 'PRIVATE', sharedNote: 'SHARED' },
            NOW,
          );
        }
        expect(await repo.stepsKept('111')).toEqual([]);
        // Whether they co-hosted is asked only about the unanswered one.
        const asked: string[][] = [];
        const coHosts = async (ids: string[]) => {
          asked.push(ids);
          return ids;
        };
        expect(await repo.purge(NOW, coHosts)).toBe(3);
        expect(asked).toEqual([['222']]);
        expect(await repo.stepsKept('111')).toEqual(['feedback']);
        expect(await repo.stepsKept('222')).toEqual(['cohost']);
        // The whole table: no event, name, answer or date.
        expect(await kept()).toEqual([
          { member_id: '111', step: 'feedback' },
          { member_id: '222', step: 'cohost' },
        ]);
        // A second year changes nothing.
        await repo.add([ask({ ...old, eventId: '3' })]);
        const [again] = await repo.about(['111']);
        await repo.answer(
          again.id,
          '5151',
          1,
          { answer: 'yes', privateNote: null, sharedNote: null },
          NOW,
        );
        expect(await repo.purge(NOW, nobody)).toBe(1);
        expect(await repo.stepsKept('111')).toEqual(['feedback']);
      });

      it('deletes no feedback when the step cannot be kept', async () => {
        await repo.add([ask({ eventAt: new Date('2025-12-01T03:00:00Z') })]);
        const row = await only();
        await repo.answer(
          row.id,
          '5151',
          1,
          { answer: 'yes', privateNote: null, sharedNote: null },
          NOW,
        );
        await pool.query(
          'ALTER TABLE cohost_steps_done ADD CONSTRAINT broken CHECK (false)',
        );
        try {
          await expect(repo.purge(NOW, nobody)).rejects.toThrow('broken');
          expect(await left()).toEqual(['900']);
        } finally {
          await pool.query(
            'ALTER TABLE cohost_steps_done DROP CONSTRAINT broken',
          );
        }
      });

      it('keeps nothing about someone who did not co-host', async () => {
        await repo.add([ask({ eventAt: OLD })]);
        expect(await repo.purge(NOW, nobody)).toBe(1);
        expect(await kept()).toEqual([]);
      });

      it('deletes nothing when it cannot be read who co-hosted', async () => {
        await repo.add([ask({ eventAt: OLD })]);
        await expect(
          repo.purge(NOW, async () => {
            throw new Error('the event snapshot is not ready');
          }),
        ).rejects.toThrow('not ready');
        expect(await left()).toEqual(['900']);
        expect(await kept()).toEqual([]);
      });

      it('asks who co-hosted only when it matters', async () => {
        const never = async (): Promise<string[]> => {
          throw new Error('read');
        };
        const say = async (eventId: string) => {
          const row = (await repo.about(['111'])).find(
            (a) => a.eventId === eventId,
          );
          await repo.answer(
            row.id,
            '5151',
            1,
            { answer: 'yes', privateNote: null, sharedNote: null },
            NOW,
          );
        };
        expect(await repo.purge(NOW, never)).toBe(0);
        // Unanswered, and not due yet: nothing would be deleted.
        await repo.add([ask({ eventId: '899' })]);
        expect(await repo.purge(NOW, never)).toBe(0);
        await pool.query('TRUNCATE cohost_feedback');
        // Unanswered long ago, and answered about lately: the answer counts.
        await repo.add([ask({ eventAt: OLD }), ask({ eventId: '901' })]);
        await say('901');
        expect(await repo.purge(NOW, never)).toBe(1);
        expect(await kept()).toEqual([]);
        // Already kept from an earlier year.
        await pool.query('TRUNCATE cohost_feedback');
        await repo.add([ask({ eventAt: OLD })]);
        await repo.purge(NOW, async (ids) => ids);
        await repo.add([ask({ eventId: '902', eventAt: OLD })]);
        expect(await repo.purge(NOW, never)).toBe(1);
        expect(await kept()).toEqual([{ member_id: '111', step: 'cohost' }]);
      });

      it('takes the new step in a table made when only answers were kept', async () => {
        await pool.query(
          `DROP TABLE cohost_steps_done;
           CREATE TABLE cohost_steps_done (
             member_id TEXT NOT NULL CHECK (member_id ~ '^[1-9][0-9]{0,19}$'),
             step      TEXT NOT NULL CHECK (step IN ('feedback')),
             PRIMARY KEY (member_id, step)
           );
           INSERT INTO cohost_steps_done VALUES ('222', 'feedback');`,
        );
        await repo.add([ask({ eventAt: OLD })]);
        // Two processes starting together, then the delete.
        await Promise.all([
          ensureFeedbackSchema(pool),
          ensureFeedbackSchema(pool),
        ]);
        expect(await repo.purge(NOW, async (ids) => ids)).toBe(1);
        expect(await kept()).toEqual([
          { member_id: '111', step: 'cohost' },
          { member_id: '222', step: 'feedback' },
        ]);
        await expect(
          pool.query("INSERT INTO cohost_steps_done VALUES ('333', 'other')"),
        ).rejects.toThrow('step_check');
      });

      describe('with the real event snapshot', () => {
        const events = () => new PostgresSnapshotRepository(pool);
        const purge = () =>
          repo.purge(NOW, (ids) =>
            coHostsAmong(
              {
                isReady: async () => true,
                hostedWith: (of) => events().hostedWith(of),
              },
              ids,
            ),
          );

        beforeAll(async () => {
          await ensureDashboardSchema(pool);
        });

        beforeEach(async () => {
          await pool.query('DELETE FROM meetup_events');
          await pool.query(
            `INSERT INTO meetup_events
               (event_id, title, date_time, status, host_ids, listed_at)
             VALUES ('900', 'Sample noodle night', $1, 'PAST', '{111,5151}', now())`,
            [OLD],
          );
          await repo.add([ask({ eventAt: OLD, closesAt: days(-300) })]);
        });

        it.each([
          [
            'renamed as cancelled',
            "UPDATE meetup_events SET title = 'CANCELLED: Sample noodle night'",
          ],
          ['cancelled', "UPDATE meetup_events SET status = 'CANCELLED'"],
          ['removed', 'UPDATE meetup_events SET deleted_at = now()'],
          ['without them', "UPDATE meetup_events SET host_ids = '{5151}'"],
        ])(
          'the co-hosting step stays when the event is later %s',
          async (_what, change) => {
            expect(await feedbackOf(repo, '111', NOW)).toEqual({
              step: 'passed',
            });
            expect(await purge()).toBe(1);
            await pool.query(change);
            expect(await events().hostedWith(['111'])).not.toContainEqual(
              expect.objectContaining({
                title: 'Sample noodle night',
                hostIds: ['111', '5151'],
              }),
            );
            expect(await feedbackOf(repo, '111', NOW)).toEqual({
              step: 'passed',
            });
          },
        );
      });

      it('works, with the flag Off, on tables made before the step was kept', async () => {
        await pool.query('DROP TABLE cohost_steps_done');
        await repo.add([ask({ eventAt: new Date('2025-12-01T03:00:00Z') })]);
        const start = await repo.startedAt();
        expect(await repo.purge(NOW, nobody)).toBe(1);
        expect(await repo.startedAt()).toEqual(start);
      });

      it('deletes from its own table only', async () => {
        await repo.claimWelcome('111', new Date('2020-01-01T00:00:00Z'));
        await repo.add([ask({ eventAt: new Date('2025-12-01T03:00:00Z') })]);
        expect(await repo.purge(NOW, nobody)).toBe(1);
        expect(await repo.claimWelcome('111', NOW)).toBe(false);
      });

      it('deletes nothing, and makes nothing, where the feature never ran', async () => {
        const empty = await useIsolatedSchema('no_feedback');
        const other = new pg.Pool({
          connectionString: process.env.DATABASE_URL,
          max: 1,
        });
        try {
          expect(
            await new PostgresFeedbackRepository(other).purge(NOW, nobody),
          ).toBe(0);
          const { rows } = await other.query(
            "SELECT to_regclass('cohost_feedback_start') AS made",
          );
          expect(rows).toEqual([{ made: null }]);
        } finally {
          await other.end();
          await empty.drop();
        }
      });
    });

    describe('answeredSince', () => {
      it('gives who answered about whom after a moment, without what was said', async () => {
        await repo.add([
          ask({ eventId: '910' }),
          ask({ eventId: '911', aboutId: '222' }),
          ask({ eventId: '912', aboutId: '333' }),
        ]);
        const give = async (aboutId: string, at: Date) => {
          const [found] = await repo.about([aboutId]);
          await repo.answer(
            found.id,
            found.askedId,
            found.version,
            { answer: 'yes', privateNote: 'PRIVATE words', sharedNote: null },
            at,
          );
        };
        await give('111', days(-3));
        await give('222', days(-8));
        const found = await repo.answeredSince(days(-7));
        // Not 222 (answered before it) and not 333 (never answered); and
        // only these three fields, so no note can ride along.
        expect(found).toEqual([
          { aboutId: '111', askedId: '5151', answeredAt: days(-3) },
        ]);
        // Strictly after: an answer at the moment itself is not new.
        expect(await repo.answeredSince(days(-3))).toEqual([]);
      });
    });
  },
);
