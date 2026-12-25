import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { CheckinAnswer } from '../../src/lib/checkin/types.js';
import { ensureBanSchema } from '../../src/lib/repositories/postgresBanRepository.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { ensureCohostSchema } from '../../src/lib/repositories/postgresCohostRepository.js';
import { ensureFeedbackSchema } from '../../src/lib/repositories/postgresFeedbackRepository.js';
import {
  PostgresNoShowSourcesRepository,
  ensureNoShowDecisionSchema,
} from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { ensurePhotoBackfillSchema } from '../../src/lib/repositories/postgresPhotoBackfillRepository.js';
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const LEAD = '223456789012345678';
const LEAD_2 = '323456789012345678';
const AT = new Date('2026-09-06T03:00:00Z');
const AUG = { year: 2026, month: 8 };
const SEPT = { year: 2026, month: 9 };
const OCT = { year: 2026, month: 10 };
const NOV = { year: 2026, month: 11 };

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresNoShowSourcesRepository',
  () => {
    let schema: { name: string; drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresNoShowSourcesRepository;
    let checkin: PostgresCheckinRepository;

    const mark = (
      eventId: string,
      memberId: string,
      at = AT,
      answer: CheckinAnswer | null = 'no-show',
    ) => checkin.mark({ eventId, memberId, answer, markedBy: HOST, at });
    /** Casey (1001) at 9005, unless told otherwise, seen as it is now. */
    const seen = async (eventId = '9005', memberId = '1001') => {
      const side = await repo.liveSide([eventId]);
      const theirs = <T extends { memberId: string }>(list: T[]) =>
        list.find((entry) => entry.memberId === memberId);
      return {
        eventId,
        memberId,
        siteSaid: theirs(side.marks)?.answer ?? ('unmarked' as const),
        version:
          (theirs(side.decisions)?.version ?? 0) +
          (theirs(side.forgiveness)?.version ?? 0),
      };
    };
    type Decide = Parameters<PostgresNoShowSourcesRepository['decide']>[0];
    type Forgive = Parameters<PostgresNoShowSourcesRepository['forgive']>[0];
    const decide = async (over: Partial<Decide> = {}) =>
      repo.decide({
        counts: true,
        meetupSaid: 'no-show',
        decidedBy: LEAD,
        ...(await seen(over.eventId, over.memberId)),
        ...over,
      });
    const forgive = async (over: Partial<Forgive> = {}) =>
      repo.forgive({
        forgiven: true,
        role: 'leadership',
        by: over.role === 'host' ? HOST : LEAD,
        ...(await seen(over.eventId, over.memberId)),
        ...over,
      });
    /** Our mark for Casey at 9005, and everything that ever changed it. */
    const record = async () => ({
      mark: (await checkin.marksOf('9005'))[0],
      log: (
        await pool.query<{ entry: string }>(
          `SELECT concat_ws(' ', actor, old_answer, '>', new_answer) AS entry
             FROM event_checkin_log WHERE event_id = '9005' ORDER BY id`,
        )
      ).rows.map((row) => row.entry),
    });

    beforeAll(async () => {
      schema = await useIsolatedSchema('noshowsources');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureCheckinSchema(pool);
      // Two processes starting together, then once more.
      await Promise.all([
        ensureNoShowDecisionSchema(pool),
        ensureNoShowDecisionSchema(pool),
      ]);
      await ensureNoShowDecisionSchema(pool);
      await PostgresReportSnapshotRepository.instance();
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_checkin_marks, event_checkin_log, event_checkin_state,
           no_show_decisions, no_show_decision_log, no_show_forgiveness,
           no_show_forgiveness_log, member_photo_checks, report_snapshots
           RESTART IDENTITY CASCADE`,
      );
      repo = new PostgresNoShowSourcesRepository(pool);
      checkin = new PostgresCheckinRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('reads marks and answers for many events, or many members', async () => {
      await mark('9005', '1001', AT, 'here');
      await mark('9019', '1001');
      await mark('9026', '1002', AT, 'here');
      expect(await decide()).toBe('saved');
      await decide({ eventId: '9026', memberId: '1002', counts: false });
      expect(await forgive({ eventId: '9019' })).toBe('saved');

      const events = await repo.forEvents(['9005', '9019']);
      expect(events.marks).toEqual([
        {
          eventId: '9005',
          memberId: '1001',
          answer: 'no-show',
          markedAt: expect.any(Date) as unknown,
        },
        { eventId: '9019', memberId: '1001', answer: 'no-show', markedAt: AT },
      ]);
      expect(events.decisions).toEqual([
        {
          eventId: '9005',
          memberId: '1001',
          counts: true,
          meetupSaid: 'no-show',
          siteSaid: 'here',
        },
      ]);
      expect(events.forgiveness).toEqual([
        {
          eventId: '9019',
          memberId: '1001',
          forgiven: true,
          role: 'leadership',
        },
      ]);
      expect(events.seen).toEqual({
        marks: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown,
        allDecisions: 2,
        allForgiveness: 1,
      });

      const members = await repo.forMembers(['1002']);
      expect(members.marks.map((m) => m.eventId)).toEqual(['9026']);
      expect(members.decisions.map((d) => d.counts)).toEqual([false]);
      expect(members.forgiveness).toEqual([]);

      const none = await repo.forEvents([]);
      expect(none.marks).toEqual([]);
      expect(none.seen.allDecisions).toBe(2);

      expect(await repo.liveSide(['9005', '9019'])).toMatchObject({
        decisions: [{ by: LEAD, at: expect.any(Date) as unknown, version: 1 }],
        forgiveness: [{ by: LEAD, role: 'leadership', version: 1 }],
      });
    });

    describe('counting a no-show corrects our own check-in record', () => {
      it('keeps who, when and the old value; "They were there" puts it back', async () => {
        await mark('9005', '1001', AT, 'matched');
        expect(await checkin.photoChecked(['1001'])).toEqual(new Set(['1001']));
        expect(await decide()).toBe('saved');

        const after = await record();
        // The host who marked is still named; the log says who corrected it.
        expect(after.mark).toMatchObject({ answer: 'no-show', markedBy: HOST });
        expect(after.mark.markedAt.getTime()).toBeGreaterThan(AT.getTime());
        expect(after.log).toEqual([
          `${HOST} > matched`,
          `leadership:${LEAD} matched > no-show`,
        ]);
        expect(await checkin.photoChecked(['1001'])).toEqual(new Set());
        expect((await repo.forEvents(['9005'])).decisions).toEqual([
          expect.objectContaining({ siteSaid: 'matched' }),
        ]);

        expect(await decide({ counts: false, decidedBy: LEAD_2 })).toBe(
          'saved',
        );
        const back = await record();
        expect(back.mark.answer).toBe('matched');
        expect(back.log[2]).toBe(`leadership:${LEAD_2} no-show > matched`);
        expect(await checkin.photoChecked(['1001'])).toEqual(new Set(['1001']));
        const { rows } = await pool.query<{ counts: boolean; by: string }>(
          'SELECT counts, site_said, decided_by AS by FROM no_show_decision_log ORDER BY id',
        );
        expect(rows).toEqual([
          { counts: true, site_said: 'matched', by: LEAD },
          { counts: false, site_said: 'matched', by: LEAD_2 },
        ]);
      });

      it.each(['attended', 'unmarked', 'excused'] as const)(
        'Meetup says %s since: "They were there" still puts it back',
        async (meetupSaid) => {
          await mark('9005', '1001', AT, 'here');
          await decide();
          expect(await decide({ counts: false, meetupSaid })).toBe('saved');
          const { mark: now, log } = await record();
          expect(now.answer).toBe('here');
          expect(log.at(-1)).toBe(`leadership:${LEAD} no-show > here`);
          expect((await repo.forEvents(['9005'])).decisions).toEqual([
            expect.objectContaining({
              counts: false,
              meetupSaid,
              siteSaid: 'here',
            }),
          ]);
        },
      );

      it('counted once more after Meetup changed: the old value is not lost', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide();
        expect(await decide({ meetupSaid: 'attended' })).toBe('saved');
        expect((await record()).log).toHaveLength(2);
        await decide({ counts: false, meetupSaid: 'attended' });
        expect((await record()).mark.answer).toBe('here');
      });

      it('a host said no-show again after it was counted: that stays', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide();
        const later = (seconds: number) =>
          new Date(Date.now() + seconds * 1000);
        await mark('9005', '1001', later(60), 'here');
        await mark('9005', '1001', later(61), 'no-show');
        expect(await decide({ counts: false, meetupSaid: 'attended' })).toBe(
          'saved',
        );
        expect((await record()).mark.answer).toBe('no-show');
      });

      it('a photo check that comes back keeps the day the host made it', async () => {
        const check = async () =>
          (
            await pool.query<{ checked_at: Date; checked_by: string }>(
              'SELECT checked_at, checked_by FROM member_photo_checks',
            )
          ).rows;
        await mark('9005', '1001', AT, 'matched');
        for (const _again of [1, 2]) {
          /* eslint-disable no-await-in-loop */
          await decide();
          expect(await check()).toEqual([]);
          await decide({ counts: false });
          expect(await check()).toEqual([{ checked_at: AT, checked_by: HOST }]);
          /* eslint-enable no-await-in-loop */
        }
      });

      it.each([
        ['forgiven', 'attended'],
        ['here', 'excused'],
      ] as const)(
        'a forgiveness taken back, %s here and %s on Meetup: both answers are taken',
        async (answer, meetupSaid) => {
          await mark('9005', '1001', AT, answer);
          // Without that there is nothing to decide.
          await expect(decide({ meetupSaid })).rejects.toThrow(RangeError);
          await forgive();
          await forgive({ forgiven: false });
          expect(await decide({ meetupSaid, counts: false })).toBe('saved');
          expect((await record()).mark.answer).toBe(answer);
          expect(await decide({ meetupSaid })).toBe('saved');
          expect((await record()).mark.answer).toBe('no-show');
          expect(await decide({ meetupSaid, counts: false })).toBe('saved');
          expect((await record()).mark.answer).toBe(answer);
        },
      );

      it('"They were there" alone changes no mark, and a late drop has none', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide({ counts: false });
        expect((await record()).log).toHaveLength(1);
        const late = {
          eventId: '9019',
          siteSaid: 'late-drop',
          meetupSaid: 'attended',
        } as const;
        expect(await decide(late)).toBe('saved');
        expect(await decide({ ...late, version: 0 })).toBe('same');
        expect((await repo.forEvents(['9019'])).marks).toEqual([]);
      });

      it('a host changes the mark afterwards: the answer stays, and can be given again', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide();
        // The database's clock can be a little ahead of this one.
        await mark('9005', '1001', new Date(Date.now() + 60_000), 'here');
        const { decisions } = await repo.forEvents(['9005']);
        expect(decisions).toEqual([
          expect.objectContaining({ counts: true, beforeMark: true }),
        ]);
        expect(await decide()).toBe('saved');
        const { mark: now, log } = await record();
        expect(now.answer).toBe('no-show');
        expect(log).toHaveLength(4);
      });

      it('nothing is half saved when the mark cannot be corrected', async () => {
        await mark('9005', '1001', AT, 'here');
        await pool.query(
          `ALTER TABLE event_checkin_log ADD CONSTRAINT refuse_it
             CHECK (actor NOT LIKE 'leadership:%')`,
        );
        try {
          await expect(decide()).rejects.toThrow('refuse_it');
        } finally {
          await pool.query(
            'ALTER TABLE event_checkin_log DROP CONSTRAINT refuse_it',
          );
        }
        expect((await record()).mark.answer).toBe('here');
        const { seen: read, decisions } = await repo.forEvents(['9005']);
        expect(decisions).toEqual([]);
        expect(read.allDecisions).toBe(0);
      });
    });

    describe('forgiving', () => {
      const standing = async () =>
        (await repo.forEvents(['9005'])).forgiveness.map(
          (f) => `${f.role} ${f.forgiven ? 'forgiven' : 'taken back'}`,
        );

      it('leadership forgives and takes back; each is kept, our mark is not touched', async () => {
        await mark('9005', '1001');
        expect(await forgive()).toBe('saved');
        // Pressed twice.
        expect(await forgive()).toBe('same');
        expect(await standing()).toEqual(['leadership forgiven']);
        expect(await forgive({ forgiven: false, by: LEAD_2 })).toBe('saved');
        expect(await standing()).toEqual(['leadership taken back']);
        expect((await record()).log).toHaveLength(1);
        const { rows } = await pool.query<{ entry: string }>(
          `SELECT concat_ws(' ', role, forgiven, changed_by) AS entry
             FROM no_show_forgiveness_log ORDER BY id`,
        );
        expect(rows.map((r) => r.entry)).toEqual([
          `leadership t ${LEAD}`,
          `leadership f ${LEAD_2}`,
        ]);
      });

      it('a host may forgive and change their mind, until leadership speaks', async () => {
        await mark('9005', '1001');
        expect(await forgive({ role: 'host', forgiven: false })).toBe('stale');
        expect(await forgive({ role: 'host' })).toBe('saved');
        expect(await forgive({ role: 'host', forgiven: false })).toBe('saved');
        expect(await forgive({ role: 'host' })).toBe('saved');
        expect(await forgive({ forgiven: false })).toBe('saved');
        expect(await forgive({ role: 'host' })).toBe('leadership');
        expect(await standing()).toEqual(['leadership taken back']);
      });

      it('leadership counted it: a host cannot forgive it, leadership can', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide();
        expect(await forgive({ role: 'host' })).toBe('leadership');
        // Not after changing the mark either.
        await mark('9005', '1001', new Date(), 'forgiven');
        expect(await forgive({ role: 'host' })).toBe('leadership');
        expect(await standing()).toEqual([]);
        expect(await forgive()).toBe('saved');
      });

      it('refuses what is not one', async () => {
        for (const bad of [
          { eventId: 'x' },
          { by: '12' },
          { version: -1 },
          { siteSaid: 'maybe' as never },
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await expect(
            repo.forgive({
              eventId: '9005',
              memberId: '1001',
              siteSaid: 'no-show',
              version: 0,
              forgiven: true,
              role: 'leadership',
              by: LEAD,
              ...bad,
            }),
          ).rejects.toThrow(RangeError);
        }
      });
    });

    describe("a host's reason", () => {
      const CAR = 'The car broke down.';
      const stored = async () =>
        (
          await pool.query<{ reason: string | null; standing: string }>(
            `SELECT reason, concat_ws(' ', role, forgiven) AS standing
               FROM no_show_forgiveness`,
          )
        ).rows[0];
      const forgiveWhy = (reason?: string) =>
        forgive({ role: 'host', ...(reason !== undefined && { reason }) });

      it('is kept with the forgiveness, and given only to the live pages', async () => {
        await mark('9005', '1001');
        expect(await forgiveWhy(CAR)).toBe('saved');
        const live = await repo.liveSide(['9005']);
        expect(live.forgiveness[0]).toMatchObject({
          role: 'host',
          forgiven: true,
          by: HOST,
          reason: CAR,
        });
        // Neither what a report is built from nor the log has it.
        const reads = [
          await repo.forEvents(['9005']),
          await repo.forMembers(['1001']),
          (await pool.query('SELECT * FROM no_show_forgiveness_log')).rows,
          (await pool.query('SELECT * FROM event_checkin_log')).rows,
        ];
        expect(JSON.stringify(reads)).not.toContain('car broke');
      });

      it('is optional, and the same press twice is one', async () => {
        await mark('9005', '1001');
        const page = await seen();
        const press = { ...page, role: 'host' as const, reason: CAR };
        expect(await forgive(press)).toBe('saved');
        expect(await forgive(press)).toBe('same');
        // Another reason, from an old page, is never dropped without a word.
        expect(await forgive({ ...press, reason: 'A sick cat.' })).toBe(
          'stale',
        );
        expect(await forgive({ ...page, role: 'host' })).toBe('same');
        expect((await stored()).reason).toBe(CAR);
        await forgive({ role: 'host', forgiven: false });
        expect(await forgiveWhy()).toBe('saved');
        const live = await repo.liveSide(['9005']);
        expect(live.forgiveness[0].reason).toBeUndefined();
      });

      it.each([
        [
          'a host takes it back',
          () => forgive({ role: 'host', forgiven: false }),
        ],
        ['leadership takes it back', () => forgive({ forgiven: false })],
        ['leadership forgives it too', () => forgive()],
      ])('is erased at once when %s', async (_what, act) => {
        await mark('9005', '1001');
        await forgiveWhy(CAR);
        expect(await act()).toBe('saved');
        expect((await stored()).reason).toBeNull();
      });

      it('is erased when leadership counts the no-show', async () => {
        await mark('9005', '1001', AT, 'here');
        await forgiveWhy(CAR);
        expect(await decide()).toBe('saved');
        expect((await stored()).reason).toBeNull();
      });

      it('one that is too long, not one line, or not a host’s is refused', async () => {
        await mark('9005', '1001');
        for (const over of [
          { role: 'host' as const, reason: 'x'.repeat(201) },
          { role: 'host' as const, reason: 'a\nb' },
          { role: 'host' as const, reason: '' },
          { role: 'host' as const, forgiven: false, reason: CAR },
          { role: 'leadership' as const, reason: CAR },
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await expect(forgive(over)).rejects.toThrow(RangeError);
        }
        expect(await stored()).toBeUndefined();
      });

      it('an earlier version still writes the table, and a reason it left behind is neither shown nor kept', async () => {
        await mark('9005', '1001');
        await forgiveWhy(CAR);
        // As the version before this one takes it back.
        await pool.query(
          `INSERT INTO no_show_forgiveness
             (event_id, member_id, forgiven, role, changed_by, changed_at)
           VALUES ('9005', '1001', false, 'leadership', '${LEAD}', now())
           ON CONFLICT (event_id, member_id) DO UPDATE
             SET forgiven = EXCLUDED.forgiven, role = EXCLUDED.role,
                 changed_by = EXCLUDED.changed_by`,
        );
        const live = await repo.liveSide(['9005']);
        expect(JSON.stringify(live)).not.toContain('car broke');
        await ensureNoShowDecisionSchema(pool);
        expect((await stored()).reason).toBeNull();
      });

      it('a table made before reasons gets the column, also with two starts together', async () => {
        await mark('9005', '1001');
        await pool.query('ALTER TABLE no_show_forgiveness DROP COLUMN reason');
        await Promise.all([
          ensureNoShowDecisionSchema(pool),
          ensureNoShowDecisionSchema(pool),
        ]);
        expect(await forgiveWhy(CAR)).toBe('saved');
      });
    });

    describe('a forgiven no-show whose mark changes', () => {
      const standing = async () =>
        (
          await pool.query<{ entry: string }>(
            `SELECT concat_ws(' ', role, forgiven, changed_by, reason) AS entry
               FROM no_show_forgiveness`,
          )
        ).rows.map((r) => r.entry);
      const logged = async () =>
        (
          await pool.query<{ entry: string }>(
            `SELECT concat_ws(' ', role, forgiven, changed_by) AS entry
               FROM no_show_forgiveness_log ORDER BY id`,
          )
        ).rows.map((r) => r.entry);
      const forgiven = () => forgive({ role: 'host', reason: 'Sample why.' });
      const later = () => new Date();

      it.each(['here', 'matched', 'not-sure', null] as const)(
        'to %s: the forgiveness goes in the same step, with its reason',
        async (answer) => {
          await mark('9005', '1001');
          await forgiven();
          await checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer,
            markedBy: '4343',
            at: later(),
          });
          expect(await standing()).toEqual(['host f 4343']);
          expect(await logged()).toEqual([`host t ${HOST}`, 'host f 4343']);
          // A no-show marked after that counts: nobody forgave it.
          await mark('9005', '1001', later());
          expect(await standing()).toEqual(['host f 4343']);
        },
      );

      it('marked only on Meetup, then here on our site: it goes too', async () => {
        await forgiven();
        await mark('9005', '1001', later(), 'here');
        expect(await standing()).toEqual([`host f ${HOST}`]);
      });

      it.each(['here', 'matched', 'not-sure', 'came-anyway', null] as const)(
        'to %s while Meetup may still say no-show: it stays, with its reason',
        async (answer) => {
          await mark('9005', '1001');
          await forgiven();
          await checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer,
            markedBy: '4343',
            at: later(),
            keepForgiveness: true,
          });
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
          expect(await logged()).toEqual([`host t ${HOST}`]);
          expect((await checkin.marksOf('9005'))[0]?.answer ?? null).toBe(
            answer,
          );
        },
      );

      describe('our mark goes from here to no-show', () => {
        const toNoShow = (keepForgiveness?: true) =>
          checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer: 'no-show',
            markedBy: '4343',
            at: later(),
            keepForgiveness,
          });

        it.each(['here', 'matched', 'not-sure', 'came-anyway'] as const)(
          'from %s: an older forgiveness is not about this one, and ends',
          async (answer) => {
            await mark('9005', '1001', AT, answer);
            await forgiven();
            await toNoShow();
            expect(await standing()).toEqual(['host f 4343']);
            expect(await logged()).toEqual([`host t ${HOST}`, 'host f 4343']);
            // Forgiven after that, it is about this one, and stays.
            expect(await forgiven()).toBe('saved');
            await toNoShow();
            expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
          },
        );

        it('Meetup says no-show all along: it stays', async () => {
          await mark('9005', '1001', AT, 'here');
          await forgiven();
          await toNoShow(true);
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
        });

        it("leadership's forgiveness stays", async () => {
          await mark('9005', '1001', AT, 'here');
          await forgive();
          await toNoShow();
          expect(await standing()).toEqual([`leadership t ${LEAD}`]);
        });

        it('kept through Here while Meetup could not be told: not forgiven again by itself', async () => {
          await mark('9005', '1001');
          await forgiven();
          await checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer: 'here',
            markedBy: '4343',
            at: later(),
            keepForgiveness: true,
          });
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
          await toNoShow();
          expect(await standing()).toEqual(['host f 4343']);
        });
      });

      it('no-show again, or no-show for the first time here: it stays', async () => {
        await forgiven();
        await mark('9005', '1001', later());
        await mark('9005', '1001', later());
        expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
      });

      it('a mark that is refused, or about someone else, changes nothing', async () => {
        await mark('9005', '1001');
        await forgiven();
        await expect(
          checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer: 'here',
            markedBy: HOST,
            at: later(),
            seen: null,
          }),
        ).rejects.toThrow();
        await mark('9005', '1002', later(), 'here');
        await mark('9019', '1001', later(), 'here');
        expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
      });

      it("leadership's forgiveness stays: only they change it", async () => {
        await mark('9005', '1001');
        await forgive();
        await mark('9005', '1001', later(), 'here');
        expect(await standing()).toEqual([`leadership t ${LEAD}`]);
      });

      describe('Meetup alone had the no-show, and has it no more', () => {
        const soon = () => new Date(Date.now() + 5 * 60_000);
        const gone = (readAt = soon()) =>
          repo.hostForgivenessOutlived({
            eventId: '9005',
            memberId: '1001',
            readAt,
          });

        it('the host’s forgiveness ends, with its reason, once', async () => {
          await forgiven();
          expect(await gone()).toBe(true);
          expect(await gone()).toBe(false);
          expect(await standing()).toEqual([`host f ${HOST}`]);
          expect(await logged()).toEqual([`host t ${HOST}`, `host f ${HOST}`]);
          // Marked there again, it counts until a host forgives it again.
          expect(await forgiven()).toBe('saved');
        });

        it('a forgiveness newer than the read stays, also by a clock a little apart', async () => {
          await forgiven();
          expect(await gone(new Date(Date.now() - 60_000))).toBe(false);
          expect(await gone(new Date(Date.now() + 30_000))).toBe(false);
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
        });

        it.each(['here', 'matched', 'not-sure', 'came-anyway'] as const)(
          'our mark says %s: it ends too',
          async (answer) => {
            await mark('9005', '1001', AT, answer);
            await forgiven();
            expect(await gone(new Date(Date.now() + 30_000))).toBe(false);
            expect(await gone()).toBe(true);
            expect(await standing()).toEqual([`host f ${HOST}`]);
          },
        );

        it('with a no-show of our own it stays', async () => {
          await mark('9005', '1001');
          await forgiven();
          expect(await gone()).toBe(false);
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
        });

        it("leadership's answer stays, and with none nothing is made", async () => {
          expect(await gone()).toBe(false);
          expect(await standing()).toEqual([]);
          await forgive();
          expect(await gone()).toBe(false);
          expect(await standing()).toEqual([`leadership t ${LEAD}`]);
        });
      });

      it.each([
        'here',
        'matched',
        'not-sure',
        'came-anyway',
        'no-show',
      ] as const)(
        'our mark %s, forgiven: starting again changes nothing',
        async (answer) => {
          // Meetup may say no-show, which a start cannot know.
          await mark('9005', '1001', AT, answer);
          await forgiven();
          await Promise.all([
            ensureNoShowDecisionSchema(pool),
            ensureNoShowDecisionSchema(pool),
          ]);
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
          expect(await logged()).toEqual([`host t ${HOST}`]);
        },
      );

      it('nothing is half saved', async () => {
        await mark('9005', '1001');
        await forgiven();
        await pool.query(
          `ALTER TABLE no_show_forgiveness_log ADD CONSTRAINT sample_stop CHECK (forgiven) NOT VALID`,
        );
        try {
          await expect(mark('9005', '1001', later(), 'here')).rejects.toThrow();
          expect((await record()).mark.answer).toBe('no-show');
          expect(await standing()).toEqual([`host t ${HOST} Sample why.`]);
        } finally {
          await pool.query(
            'ALTER TABLE no_show_forgiveness_log DROP CONSTRAINT sample_stop',
          );
        }
      });

      it('forgiven and marked here at the same moment: never both, and nobody waits for ever', async () => {
        for (let round = 0; round < 15; round += 1) {
          /* eslint-disable no-await-in-loop */
          await pool.query(
            'TRUNCATE event_checkin_marks, event_checkin_log, no_show_forgiveness, no_show_forgiveness_log',
          );
          await mark('9005', '1001');
          const page = await seen();
          await Promise.all([
            forgive({ ...page, role: 'host' }),
            mark('9005', '1001', later(), 'here'),
          ]);
          const now = (await standing())[0];
          expect([undefined, `host f ${HOST}`]).toContain(now);
          /* eslint-enable no-await-in-loop */
        }
      });

      it('before the no-show tables were ever made, marking works', async () => {
        await pool.query(
          'DROP TABLE no_show_forgiveness, no_show_forgiveness_log',
        );
        try {
          await mark('9005', '1001');
          await mark('9005', '1001', later(), 'here');
          expect((await record()).mark.answer).toBe('here');
        } finally {
          await ensureNoShowDecisionSchema(pool);
        }
      });
    });

    describe('two people at once', () => {
      it.each([
        ['the same answer', [true, true], 'same'],
        ['two answers', [true, false], 'stale'],
      ])('%s: one is saved, once', async (_what, answers, other) => {
        await mark('9005', '1001', AT, 'here');
        const page = await seen();
        const outcomes = await Promise.all(
          answers.map((counts, i) =>
            decide({ ...page, counts, decidedBy: i ? LEAD_2 : LEAD }),
          ),
        );
        expect([...outcomes].sort()).toEqual([other, 'saved'].sort());
        const { decisions, seen: read } = await repo.forEvents(['9005']);
        expect(read.allDecisions).toBe(1);
        expect(decisions[0].counts).toBe(answers[outcomes.indexOf('saved')]);
      });

      it('one forgives while the other counts: only the first is saved', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide();
        const page = await seen();
        const outcomes = await Promise.all([
          forgive(page),
          decide({ ...page, counts: false }),
        ]);
        expect([...outcomes].sort()).toEqual(['saved', 'stale']);
      });

      it('a host marks while leadership answers: the answer is about what was seen', async () => {
        await mark('9005', '1001', AT, 'here');
        const page = await seen();
        await mark('9005', '1001', new Date(), 'not-sure');
        expect(await decide(page)).toBe('stale');
        expect(await forgive(page)).toBe('stale');
        expect((await record()).mark.answer).toBe('not-sure');
        // Together, in either order: never an answer on a mark nobody saw.
        const again = await seen();
        const [outcome] = await Promise.all([
          decide(again),
          mark('9005', '1001', new Date(Date.now() + 1000), 'matched'),
        ]);
        const { decisions } = await repo.forEvents(['9005']);
        expect(decisions.map((d) => d.siteSaid)).toEqual(
          outcome === 'saved' ? ['not-sure'] : [],
        );
      });

      it('two different people do not get in each other’s way', async () => {
        for (const id of ['1001', '1002']) {
          // eslint-disable-next-line no-await-in-loop
          await mark('9005', id, AT, 'here');
        }
        expect(
          await Promise.all([
            decide(),
            decide({ memberId: '1002' }),
            forgive({ eventId: '9019' }),
          ]),
        ).toEqual(['saved', 'saved', 'saved']);
      });
    });

    it('the logs cannot be changed', async () => {
      await mark('9005', '1001', AT, 'here');
      await decide();
      await forgive();
      for (const log of ['no_show_decision_log', 'no_show_forgiveness_log']) {
        for (const change of [
          `UPDATE ${log} SET member_id = '1'`,
          `DELETE FROM ${log}`,
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await expect(pool.query(change)).rejects.toThrow('append-only');
        }
      }
    });

    describe('our mark is made again after the answer', () => {
      const LATER = new Date('2099-01-01T00:00:00Z');
      const again = async () => {
        await mark('9005', '1001', LATER);
        await mark('9005', '1001', LATER, 'here');
      };
      const read = async () => {
        const [byEvent, byMember] = [
          await repo.forEvents(['9005']),
          await repo.forMembers(['1001']),
        ];
        expect(byMember.decisions).toEqual(byEvent.decisions);
        return { print: byEvent.seen.marks, decision: byEvent.decisions[0] };
      };

      it('every read says the answer is older, and the marks are not the same', async () => {
        await mark('9005', '1001', AT, 'here');
        await decide({ counts: false });
        const before = await read();
        expect(before.decision).not.toHaveProperty('beforeMark');
        await again();
        const after = await read();
        expect(after.decision).toMatchObject({
          siteSaid: 'here',
          beforeMark: true,
        });
        // So the month is built again.
        expect(after.print).not.toBe(before.print);
      });

      it('a new answer holds, also when the clock that made the mark runs ahead', async () => {
        await again();
        await decide({ counts: false });
        expect((await read()).decision).not.toHaveProperty('beforeMark');
      });
    });

    it('tables made by an earlier version take every answer after the next start', async () => {
      await pool.query(
        `ALTER TABLE no_show_decisions
           DROP CONSTRAINT no_show_decisions_site_said_check,
           ADD CONSTRAINT no_show_decisions_site_said_check
             CHECK (site_said IN ('matched', 'not-sure', 'no-show', 'forgiven', 'here', 'came-anyway', 'late-drop'));
         ALTER TABLE no_show_decision_log
           DROP CONSTRAINT no_show_decision_log_site_said_check,
           ADD CONSTRAINT no_show_decision_log_site_said_check
             CHECK (site_said IN ('matched', 'not-sure', 'no-show', 'forgiven', 'here', 'came-anyway', 'late-drop'));
         DROP TABLE no_show_forgiveness, no_show_forgiveness_log`,
      );
      await Promise.all([
        ensureNoShowDecisionSchema(pool),
        ensureNoShowDecisionSchema(pool),
      ]);
      // Decided, our mark taken away since, and answered again.
      await mark('9005', '1001', AT, 'here');
      await decide({ counts: false });
      await mark('9005', '1001', new Date(), null);
      expect(await decide()).toBe('saved');
      expect((await repo.forEvents(['9005'])).decisions).toEqual([
        expect.objectContaining({ counts: true, siteSaid: 'unmarked' }),
      ]);
      expect(await forgive()).toBe('saved');
    });

    it('tables that are up to date are only read: a start waits for nobody', async () => {
      await ensurePhotoBackfillSchema(pool);
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        // Someone in the middle of saving holds these.
        await reader.query(
          `LOCK TABLE no_show_decisions, no_show_decision_log,
             no_show_forgiveness, no_show_forgiveness_log,
             event_checkin_marks, event_checkin_log, event_checkin_state,
             event_checkin_notes, event_checkin_doubts, member_photo_checks,
             photo_check_batches, photo_check_log, photo_check_left_out
             IN ROW EXCLUSIVE MODE`,
        );
        // The schema lock is database-wide: other test files may hold it for a
        // moment. A wait for the tables themselves would still run into this.
        await ensureCheckinSchema(pool, { lockTimeoutMs: 10_000 });
        await ensurePhotoBackfillSchema(pool, { lockTimeoutMs: 10_000 });
        await ensureNoShowDecisionSchema(pool, { lockTimeoutMs: 10_000 });
      } finally {
        await reader.query('ROLLBACK');
        reader.release();
      }
    });

    it('a start does not look at tables of the same name that are being dropped', async () => {
      const other = `${schema.name}_other`;
      await pool.query(`CREATE SCHEMA ${other}`);
      const dropping = await pool.connect();
      // Without an index the server tries the cheaper condition first, for
      // every table that has a check of that name. Which way it reads
      // otherwise changes with its statistics.
      const starting = new pg.Pool({
        connectionString: `${process.env.DATABASE_URL}${encodeURIComponent(
          ' -c enable_indexscan=off -c enable_bitmapscan=off',
        )}`,
        max: 1,
        application_name: other,
      });
      try {
        for (const [ensure, table, column] of [
          [ensureCheckinSchema, 'event_checkin_notes', 'kind'],
          [ensureNoShowDecisionSchema, 'no_show_decisions', 'site_said'],
          [ensureCohostSchema, 'cohost_requests', 'status'],
          [ensureFeedbackSchema, 'cohost_steps_done', 'step'],
          [ensureBanSchema, 'member_ban_watch_state', 'name'],
        ] as const) {
          /* eslint-disable no-await-in-loop */
          await ensure(pool);
          // The other one has its checks under the same names; ours is from
          // before a value was added, so the start has to look further.
          await pool.query(
            `CREATE TABLE ${other}.${table} (LIKE ${table} INCLUDING CONSTRAINTS);
             ALTER TABLE ${table}
               DROP CONSTRAINT ${table}_${column}_check,
               ADD CONSTRAINT ${table}_${column}_check CHECK (${column} <> '')`,
          );
          await dropping.query('BEGIN');
          await dropping.query(`DROP TABLE ${other}.${table}`);
          let done = false;
          const start = ensure(starting).finally(() => {
            done = true;
          });
          // Handled below; the drop ends first.
          start.catch(() => undefined);
          const { rows } = await dropping.query<{ pid: number }>(
            'SELECT pg_backend_pid() AS pid',
          );
          const waits = async () =>
            (
              await pool.query(
                `SELECT 1 FROM pg_stat_activity
                  WHERE $1 = ANY(pg_blocking_pids(pid)) AND application_name = $2`,
                [rows[0].pid, other],
              )
            ).rowCount;
          while (!done && !(await waits())) {
            await new Promise((resolve) => {
              setTimeout(resolve, 20);
            });
          }
          await dropping.query('COMMIT');
          await start;
          /* eslint-enable no-await-in-loop */
        }
      } finally {
        await dropping.query('ROLLBACK');
        dropping.release();
        await starting.end();
        await pool.query(`DROP SCHEMA ${other} CASCADE`);
      }
    });

    it('refuses what is not a decision', async () => {
      await expect(
        decide({ eventId: 'x', siteSaid: 'here', version: 0 }),
      ).rejects.toThrow(RangeError);
      await expect(decide({ siteSaid: 'maybe' as never })).rejects.toThrow(
        RangeError,
      );
      // Two marks that do not contradict each other.
      await mark('9005', '1001');
      for (const meetupSaid of ['yes', 'no-show', 'excused'] as const) {
        // eslint-disable-next-line no-await-in-loop
        await expect(decide({ meetupSaid, counts: false })).rejects.toThrow(
          RangeError,
        );
      }
      expect((await repo.forEvents(['9005'])).seen.allDecisions).toBe(0);
    });

    describe('reports that changed since they were built', () => {
      /** Stores a report as a build does, with what it read of our side. */
      async function stored(
        period: typeof SEPT,
        eventIds: string[],
        withSiteRead = true,
        lists: Record<string, unknown> = {},
        builtAt = new Date('2026-11-05T16:00:00Z'),
      ) {
        const { seen: read } = await repo.forEvents(eventIds);
        const snapshots = await PostgresReportSnapshotRepository.instance();
        await snapshots.save({
          reportType: 'no_show',
          period,
          builtAt,
          builtBy: 'job',
          sourceComplete: true,
          mode: 'supersede',
          payload: {
            reportType: 'no_show',
            summary: {},
            ...(withSiteRead && { siteRead: { eventIds, ...read } }),
            ...lists,
          } as never,
        });
      }
      const differ = (eventId: string) => mark(eventId, '1001', AT, 'here');
      const decided = async () =>
        (
          await repo.monthsDecidedSince({
            first: SEPT,
            previous: OCT,
            current: NOV,
          })
        ).map((p) => p.month);

      it('a decision makes its own month, last month and this month due, once', async () => {
        const months = [
          [AUG, '8001'],
          [SEPT, '9005'],
          [OCT, '9105'],
          [NOV, '9205'],
        ] as const;
        for (const [period, id] of months) {
          // eslint-disable-next-line no-await-in-loop
          await stored(period, [id]);
        }
        expect(await decided()).toEqual([]);
        await differ('9005');
        await decide();
        expect(await decided()).toEqual([11, 10, 9]);
        for (const [period, id] of months.slice(1)) {
          // eslint-disable-next-line no-await-in-loop
          await stored(period, [id]);
        }
        expect(await decided()).toEqual([]);
        // About another month's event: September's own report is untouched.
        await forgive({ eventId: '9105' });
        expect(await decided()).toEqual([11, 10]);
        // August is before the first workspace month.
        await forgive({ eventId: '8001' });
        expect(await decided()).toEqual([11, 10]);
      });

      it('a report built from Meetup alone: only the last two months are looked at', async () => {
        await stored(SEPT, ['9005'], false);
        await stored(OCT, ['9105'], false);
        expect(await decided()).toEqual([]);
        await forgive();
        expect(await decided()).toEqual([10]);
      });

      it('an older month that names the person at that event is due too', async () => {
        const event = { id: '8001', title: 'Sample' };
        const about = { event, member: { id: '1001', name: 'Sample Casey' } };
        for (const lists of [
          { differences: [about] },
          { forgiven: [about] },
          { cases: [{ member: about.member, counted: [event] }] },
        ]) {
          /* eslint-disable no-await-in-loop */
          await stored(SEPT, ['9005'], true, lists);
          expect(await decided()).toEqual([]);
          // Somebody else there, then the person elsewhere.
          await forgive({ eventId: '8001', memberId: '1002' });
          await forgive({ eventId: '8002' });
          expect(await decided()).toEqual([]);
          const { forgiven } = (await repo.liveSide(['8001'])).forgiveness.find(
            (f) => f.memberId === '1001',
          ) ?? { forgiven: false };
          await forgive({ eventId: '8001', forgiven: !forgiven });
          expect(await decided()).toEqual([9]);
          /* eslint-enable no-await-in-loop */
        }
      });

      it('gives back the differences as they were stored', async () => {
        const differences = [{ event: { id: '9005' }, member: { id: '1001' } }];
        await stored(SEPT, ['9005'], true, { differences });
        await stored(OCT, ['9105'], true, { differences: [] });
        expect(await repo.storedDifferences([SEPT, OCT, NOV])).toEqual([
          { period: SEPT, differences },
        ]);
      });

      it('a mark, an undo, a changed answer and a late mark each make the month due; another month does not', async () => {
        await mark('9105', '1001');
        await stored(OCT, ['9105']);
        expect(await repo.marksChangedSince(OCT)).toBe(false);
        await mark('9205', '1001');
        expect(await repo.marksChangedSince(OCT)).toBe(false);

        await checkin.mark({
          eventId: '9105',
          memberId: '1001',
          answer: null,
          markedBy: HOST,
          at: AT,
        });
        expect((await repo.forEvents(['9105'])).marks).toEqual([]);
        expect(await repo.marksChangedSince(OCT)).toBe(true);

        await stored(OCT, ['9105']);
        expect(await repo.marksChangedSince(OCT)).toBe(false);
        await mark('9105', '1003');
        await stored(OCT, ['9105']);
        await checkin.mark({
          eventId: '9105',
          memberId: '1003',
          answer: 'here',
          markedBy: HOST,
          at: AT,
        });
        expect(await repo.marksChangedSince(OCT)).toBe(true);

        await stored(OCT, ['9105']);
        // It carries a time from before the build.
        await mark('9105', '1002', new Date('2026-10-02T03:00:00Z'));
        expect(await repo.marksChangedSince(OCT)).toBe(true);
      });

      it('log lines that change no mark do not make the month due', async () => {
        await mark('9105', '1001');
        await stored(OCT, ['9105']);
        // A refused mark, as a line that says what was asked for, or not.
        await pool.query(
          `INSERT INTO event_checkin_log
             (event_id, member_id, old_answer, new_answer, actor)
           VALUES ('9105', '1001', 'no-show', 'here', '4242'),
                  ('9105', '1001', 'no-show', 'no-show', '4242')`,
        );
        expect(await repo.marksChangedSince(OCT)).toBe(false);
        // Nor does a mark that was changed and put back.
        await mark('9105', '1002');
        expect(await repo.marksChangedSince(OCT)).toBe(true);
        await checkin.mark({
          eventId: '9105',
          memberId: '1002',
          answer: null,
          markedBy: HOST,
          at: AT,
        });
        expect(await repo.marksChangedSince(OCT)).toBe(false);
      });

      it('a mark corrected late makes its own older month due, and last month, once', async () => {
        const due = () => repo.lateCorrections({ first: SEPT, previous: NOV });
        const build = async (builtAt?: Date) => {
          await stored(AUG, ['8001'], true, {}, builtAt);
          await stored(SEPT, ['9005'], true, {}, builtAt);
          await stored(OCT, ['9105'], true, {}, builtAt);
          await stored(NOV, ['9205'], true, {}, builtAt);
        };
        await mark('9005', '1001');
        await mark('8001', '1001');
        await build();
        expect(await due()).toEqual({ months: [], previous: false });

        const LATER = new Date('2026-12-10T17:00:00Z');
        const correct = (eventId: string, at = LATER) =>
          checkin.mark({
            eventId,
            memberId: '1001',
            answer: 'here',
            seen: 'no-show',
            markedBy: '8001',
            at,
            late: true,
          });
        await correct('9005');
        expect(await due()).toEqual({ months: [SEPT], previous: true });
        await build(new Date('2026-12-11T16:00:00Z'));
        expect(await due()).toEqual({ months: [], previous: false });

        // Last month's own marks are marksChangedSince's to see, this
        // month's are in no older report, and August is before the first.
        await mark('9205', '1001', new Date('2026-12-12T17:00:00Z'));
        await mark('9305', '1001', new Date('2026-12-12T17:00:00Z'));
        await correct('8001', new Date('2026-12-12T17:00:00Z'));
        expect(await due()).toEqual({ months: [], previous: false });
      });

      it('a refused line, or the same answer again, at an older event changes no report', async () => {
        const event = { id: '9005', title: 'Sample' };
        const member = { id: '1001', name: 'Sample Casey' };
        const due = () => repo.lateCorrections({ first: SEPT, previous: NOV });
        await mark('9005', '1001');
        await stored(SEPT, ['9005']);
        // October's report counts the older one too.
        await stored(OCT, ['9105'], true, {
          cases: [{ member, counted: [event] }],
        });
        await stored(NOV, ['9205']);
        // Each on its own, after the reports were built.
        const line = (to: string, refused: boolean) =>
          pool.query(
            `INSERT INTO event_checkin_log
               (event_id, member_id, old_answer, new_answer, actor, at, refused)
             VALUES ('9005', '1001', 'no-show', $1, '8001', '2026-12-10T17:00:00Z', $2)`,
            [to, refused],
          );
        await line('here', true);
        expect(await due()).toEqual({ months: [], previous: false });
        await line('no-show', false);
        expect(await due()).toEqual({ months: [], previous: false });
        // The same line about a change that was made does count.
        await line('here', false);
        expect(await due()).toEqual({ months: [OCT], previous: true });
      });

      it('no report, or one from Meetup alone, has no marks to compare', async () => {
        await mark('9105', '1001');
        expect(await repo.marksChangedSince(OCT)).toBe(false);
        await stored(OCT, ['9105'], false);
        expect(await repo.marksChangedSince(OCT)).toBe(false);
      });
    });
  },
);
