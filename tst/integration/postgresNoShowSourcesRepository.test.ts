import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { NoShowDecision } from '../../src/lib/noShows/merge.js';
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
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const LEAD = '223456789012345678';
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

    const mark = (eventId: string, memberId: string, at = AT) =>
      checkin.mark({
        eventId,
        memberId,
        answer: 'no-show',
        markedBy: HOST,
        at,
      });
    const decide = (over: Partial<NoShowDecision> = {}) =>
      repo.decide({
        eventId: '9005',
        memberId: '1001',
        counts: true,
        meetupSaid: 'no-show',
        siteSaid: 'here',
        decidedBy: LEAD,
        ...over,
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
           no_show_decisions, no_show_decision_log, report_snapshots
           RESTART IDENTITY CASCADE`,
      );
      repo = new PostgresNoShowSourcesRepository(pool);
      checkin = new PostgresCheckinRepository(pool);
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    it('reads marks and decisions for many events, or many members', async () => {
      await mark('9005', '1001');
      await mark('9019', '1001');
      await mark('9026', '1002');
      await decide();
      await decide({ eventId: '9026', memberId: '1002', counts: false });

      const events = await repo.forEvents(['9005', '9019']);
      expect(events.marks).toEqual([
        { eventId: '9005', memberId: '1001', answer: 'no-show', markedAt: AT },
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
      expect(events.seen).toEqual({
        marks: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown,
        decisions: 1,
        allDecisions: 2,
      });

      const members = await repo.forMembers(['1002']);
      expect(members.marks.map((m) => m.eventId)).toEqual(['9026']);
      expect(members.decisions.map((d) => d.counts)).toEqual([false]);

      const none = await repo.forEvents([]);
      expect(none.marks).toEqual([]);
      expect(none.seen.allDecisions).toBe(2);
    });

    it('a second answer replaces the first, and the log keeps both and cannot be changed', async () => {
      await decide();
      await decide({ counts: false });
      const { decisions, seen } = await repo.forEvents(['9005']);
      expect(decisions.map((d) => d.counts)).toEqual([false]);
      expect(seen.decisions).toBe(2);
      const { rows } = await pool.query<{ counts: boolean; by: string }>(
        'SELECT counts, decided_by AS by FROM no_show_decision_log ORDER BY id',
      );
      expect(rows).toEqual([
        { counts: true, by: LEAD },
        { counts: false, by: LEAD },
      ]);
      await expect(
        pool.query('UPDATE no_show_decision_log SET counts = true'),
      ).rejects.toThrow('append-only');
      await expect(
        pool.query('DELETE FROM no_show_decision_log'),
      ).rejects.toThrow('append-only');
    });

    it('two answers at once: the log ends with the one that stands', async () => {
      await Promise.all(
        [true, false, true, false].map((counts) => decide({ counts })),
      );
      const { decisions } = await repo.forEvents(['9005']);
      const { rows } = await pool.query<{ counts: boolean }>(
        'SELECT counts FROM no_show_decision_log ORDER BY id',
      );
      expect(rows).toHaveLength(4);
      expect(rows[3].counts).toBe(decisions[0].counts);
    });

    describe('our mark is made again after the answer', () => {
      const LATER = new Date('2099-01-01T00:00:00Z');
      const again = async () => {
        for (const answer of ['no-show', 'here'] as const) {
          // eslint-disable-next-line no-await-in-loop
          await checkin.mark({
            eventId: '9005',
            memberId: '1001',
            answer,
            markedBy: HOST,
            at: LATER,
          });
        }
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
        await checkin.mark({
          eventId: '9005',
          memberId: '1001',
          answer: 'here',
          markedBy: HOST,
          at: AT,
        });
        await decide();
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
        await decide();
        await decide({ counts: false });
        expect((await read()).decision).not.toHaveProperty('beforeMark');
      });
    });

    it('a table made before a no-show could be set aside takes one after the next start', async () => {
      await pool.query(
        `ALTER TABLE no_show_decisions
           DROP CONSTRAINT no_show_decisions_meetup_said_check,
           ADD CONSTRAINT no_show_decisions_meetup_said_check
             CHECK (meetup_said IN ('no-show', 'attended', 'yes', 'excused'));
         ALTER TABLE no_show_decision_log
           DROP CONSTRAINT no_show_decision_log_meetup_said_check,
           ADD CONSTRAINT no_show_decision_log_meetup_said_check
             CHECK (meetup_said IN ('no-show', 'attended', 'yes', 'excused'))`,
      );
      const setAside = () =>
        decide({ counts: false, meetupSaid: 'unmarked', siteSaid: 'no-show' });
      await expect(setAside()).rejects.toThrow('meetup_said_check');
      await Promise.all([
        ensureNoShowDecisionSchema(pool),
        ensureNoShowDecisionSchema(pool),
      ]);
      await setAside();
      expect((await repo.forEvents(['9005'])).decisions).toEqual([
        expect.objectContaining({ counts: false, meetupSaid: 'unmarked' }),
      ]);
    });

    it('tables that are up to date are only read: a start waits for nobody', async () => {
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query(
          'SELECT (SELECT count(*) FROM no_show_decisions), (SELECT count(*) FROM no_show_decision_log)',
        );
        // Someone in the middle of saving holds this one.
        await reader.query(
          'LOCK TABLE no_show_decisions, no_show_decision_log IN ROW EXCLUSIVE MODE',
        );
        await ensureNoShowDecisionSchema(pool, { lockTimeoutMs: 1000 });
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
          [ensureNoShowDecisionSchema, 'no_show_decisions', 'meetup_said'],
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
      await expect(decide({ eventId: 'x' })).rejects.toThrow(RangeError);
      await expect(decide({ siteSaid: 'maybe' as never })).rejects.toThrow(
        RangeError,
      );
      // Saved, these would look settled and never apply.
      for (const meetupSaid of ['yes', 'no-show', 'excused'] as const) {
        // eslint-disable-next-line no-await-in-loop
        await expect(
          decide({ siteSaid: 'no-show', meetupSaid, counts: false }),
        ).rejects.toThrow(RangeError);
      }
      expect((await repo.forEvents(['9005'])).seen.allDecisions).toBe(0);
    });

    describe('reports that changed since they were built', () => {
      /** Stores a report as a build does, with what it read of our side. */
      async function stored(
        period: typeof SEPT,
        eventIds: string[],
        withSiteRead = true,
        builtAt = new Date('2026-11-05T16:00:00Z'),
      ) {
        const { seen } = await repo.forEvents(eventIds);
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
            ...(withSiteRead && { siteRead: { eventIds, ...seen } }),
          } as never,
        });
      }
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
        await decide();
        expect(await decided()).toEqual([11, 10, 9]);
        for (const [period, id] of months.slice(1)) {
          // eslint-disable-next-line no-await-in-loop
          await stored(period, [id]);
        }
        expect(await decided()).toEqual([]);
        // About another month's event: September's own report is untouched.
        await decide({ eventId: '9105' });
        expect(await decided()).toEqual([11, 10]);
        // August is before the first workspace month.
        await decide({ eventId: '8001' });
        expect(await decided()).toEqual([11, 10]);
      });

      it('a report built from Meetup alone: only the last two months are looked at', async () => {
        await stored(SEPT, ['9005'], false);
        await stored(OCT, ['9105'], false);
        expect(await decided()).toEqual([]);
        await decide();
        expect(await decided()).toEqual([10]);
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
          await stored(AUG, ['8001'], true, builtAt);
          await stored(SEPT, ['9005'], true, builtAt);
          await stored(OCT, ['9105'], true, builtAt);
          await stored(NOV, ['9205'], true, builtAt);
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

      it('no report, or one from Meetup alone, has no marks to compare', async () => {
        await mark('9105', '1001');
        expect(await repo.marksChangedSince(OCT)).toBe(false);
        await stored(OCT, ['9105'], false);
        expect(await repo.marksChangedSince(OCT)).toBe(false);
      });
    });
  },
);
