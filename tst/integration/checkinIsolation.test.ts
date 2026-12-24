import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Event, Rsvp } from '../../src/lib/client/meetup/types.js';
import {
  buildMonth,
  organizerMonthReports,
} from '../../src/lib/reports/buildJob.js';
import { MonthData } from '../../src/lib/reports/meetupMonth.js';
import {
  NoShowMeetup,
  buildNoShowReport,
} from '../../src/lib/reports/noShowReport.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import {
  PostgresNoShowWorkspaceRepository,
  ensureWorkspaceSchema,
} from '../../src/lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import { fakeSuspensionRepository } from '../fixtures/meetup/fakeSuspensions.js';
import {
  PINNED_SUSPENSIONS,
  SEPTEMBER_2026,
  pinnedWorld,
} from '../fixtures/meetup/noShowWorld.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The no-show report and the staff workspace, with and without check-in
// rows that disagree with Meetup: their numbers must be the same. (That
// they cannot even see check-in is tst/lib/checkin/isolation.test.ts.)
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const SEPTEMBER = { year: 2026, month: 9 };
const ASOF = new Date('2026-10-01T07:00:00.000Z');
const BUILT = new Date('2026-10-01T16:00:00.000Z');
const HOST = '4242';
/** Everything a report may only read with the switch on. */
const OUR_TABLES = /event_checkin_|member_photo_checks|no_show_decision/;

// Invented people and events.
const member = (id: string) => ({
  id,
  name: `Sample ${id}`,
  memberUrl: `https://www.meetup.com/members/${id}/`,
});
const event = (id: string, dateTime: string) =>
  ({
    id,
    title: `Sample event ${id}`,
    dateTime,
    eventUrl: `https://www.meetup.com/sample-group/events/${id}/`,
    maxTickets: 10,
    status: 'PAST',
    eventHosts: [{ member: member(HOST) }],
  }) as unknown as Event;
const rsvp = (memberId: string, status: string) =>
  ({ member: member(memberId), status }) as unknown as Rsvp;

const E1 = event('9005', '2026-09-05T19:00:00-07:00');
const E2 = event('9019', '2026-09-19T19:00:00-07:00');
// On Meetup: 1001 missed both, 1002 missed one, 1003 came to both.
const DATA: MonthData = {
  events: [E1, E2],
  rsvps: new Map([
    [
      E1.id,
      [
        rsvp('1001', 'NO_SHOW'),
        rsvp('1002', 'NO_SHOW'),
        rsvp('1003', 'ATTENDED'),
      ],
    ],
    [
      E2.id,
      [
        rsvp('1001', 'NO_SHOW'),
        rsvp('1002', 'ATTENDED'),
        rsvp('1003', 'ATTENDED'),
      ],
    ],
  ]),
};
const HISTORY: Record<string, Event[]> = {
  '1001': [E1, E2],
  '1002': [E1, E2],
};
const meetup = {
  getMemberRsvpEvents: vi.fn((memberId: string) =>
    Promise.resolve(HISTORY[memberId]),
  ),
  getGroupEvents: vi.fn(() =>
    Promise.resolve({
      groupByUrlname: {
        id: 'g',
        events: {
          pageInfo: { hasNextPage: false, endCursor: null },
          totalCount: 0,
          edges: [],
        },
      },
    }),
  ),
} as unknown as NoShowMeetup;

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'check-in rows never change the no-show report or the staff workspace',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;

    beforeAll(async () => {
      schema = await useIsolatedSchema('checkin_isolation');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureWorkspaceSchema(pool);
    });

    afterAll(async () => {
      await pool.end();
      await schema.drop();
    });

    /** The report built from Meetup, synced into the workspace, read back. */
    async function numbers() {
      await pool.query(
        `TRUNCATE noshow_workspace_events, noshow_workspace_rows,
           noshow_workspace_months RESTART IDENTITY CASCADE`,
      );
      const payload = await buildNoShowReport(meetup, SEPTEMBER, DATA, {
        asOf: ASOF,
        suspensionCutoff: new Date('2026-10-01T00:00:00.000Z'),
        resolveGroupId: async () => 'sample-group',
        suspensions: await PostgresSuspensionRepository.instance(),
      });
      const workspace = new PostgresNoShowWorkspaceRepository(pool);
      const sync = await workspace.syncFromSnapshot({
        period: SEPTEMBER,
        snapshotId: 1,
        snapshotBuiltAt: BUILT,
        cases: payload.cases.map((c) => ({
          memberId: c.member.id,
          memberName: c.member.name,
          classification: c.classification,
        })),
      });
      const rows = await workspace.listRows(SEPTEMBER, {
        offset: 0,
        limit: 100,
      });
      return {
        payload,
        sync,
        // When a row was written is the clock's, not a number.
        rows: rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).filter(([, value]) => !(value instanceof Date)),
          ),
        ),
        counts: [...(await workspace.statusCounts([SEPTEMBER])).entries()],
        total: await workspace.countRows(SEPTEMBER),
      };
    }

    it('the numbers are identical with and without check-in rows', async () => {
      const before = await numbers();
      // Sanity: the fixture produces real numbers to compare.
      expect(before.payload.summary.noShows).toBe(3);
      expect(before.payload.cases.map((c) => c.member.id).sort()).toEqual([
        '1001',
        '1002',
      ]);
      expect(before.rows).toHaveLength(2);

      // Check-in says the opposite of Meetup, for the same people and events.
      await ensureCheckinSchema(pool);
      const checkin = new PostgresCheckinRepository(pool);
      const at = new Date('2026-09-06T03:00:00Z');
      for (const [eventId, memberId, answer] of [
        [E1.id, '1001', 'here'],
        [E1.id, '1002', 'matched'],
        [E1.id, '1003', 'no-show'],
        [E2.id, '1001', 'not-sure'],
        [E2.id, '1002', 'no-show'],
        [E2.id, '1003', 'no-show'],
        [E2.id, '1004', 'no-show'],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        await checkin.mark({ eventId, memberId, answer, markedBy: HOST, at });
      }
      await checkin.finish(E1.id, HOST, at, []);
      await checkin.finish(E2.id, HOST, at, []);
      await checkin.claimNote({
        eventId: E2.id,
        kind: 'not-sure',
        memberId: '1001',
        sentBy: HOST,
      });
      expect(await checkin.marksOf(E2.id)).toHaveLength(4);

      const after = await numbers();
      expect(after).toEqual(before);
    });

    /**
     * The whole path a build takes, from the organizer read to the stored
     * row, and every statement it sent to Postgres on the way.
     */
    async function storedReport() {
      const query = vi.spyOn(pg.Client.prototype, 'query');
      let sent: string[] = [];
      const world = pinnedWorld();
      try {
        await buildMonth(
          {
            now: () => BUILT,
            snapshots: await PostgresReportSnapshotRepository.instance(),
            fetchMonthReports: organizerMonthReports(
              undefined,
              fakeSuspensionRepository(PINNED_SUSPENSIONS),
              {
                getToken: () => Promise.resolve('sample-token'),
                makeClient: () => world.client(),
              },
            ),
          },
          SEPTEMBER_2026,
          'job',
        );
      } finally {
        sent = (query.mock.calls as unknown[][]).map(([first]) => {
          if (typeof first === 'string') {
            return first;
          }
          return (first as { text?: string } | undefined)?.text ?? '';
        });
        query.mockRestore();
      }
      const { rows } = await pool.query<{ stored: string }>(
        `SELECT payload::text AS stored FROM report_snapshots
          WHERE report_type = 'no_show' AND superseded_by IS NULL`,
      );
      expect(rows).toHaveLength(1);
      return { stored: rows[0].stored, sent, calls: world.calls };
    }

    async function markPinnedMonth() {
      await ensureCheckinSchema(pool);
      // The test above marked the same events.
      await pool.query('TRUNCATE event_checkin_marks, event_checkin_log');
      const checkin = new PostgresCheckinRepository(pool);
      for (const [eventId, memberId, answer] of [
        ['9005', '1001', 'here'],
        ['9005', '1003', 'no-show'],
        ['9019', '1002', 'no-show'],
        ['9019', '1010', 'no-show'],
        ['8410', '1002', 'no-show'],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        await checkin.mark({
          eventId,
          memberId,
          answer,
          markedBy: HOST,
          at: new Date('2026-09-20T03:00:00Z'),
        });
      }
    }

    it('the stored report is the pinned one, and check-in is never read', async () => {
      await markPinnedMonth();
      const { stored, sent } = await storedReport();
      await expect(`${stored}\n`).toMatchFileSnapshot(
        './__goldens__/storedNoShowReport-2026-09.golden.txt',
      );
      // It did see the statements: the save is among them.
      expect(sent.join('\n')).toContain('INSERT INTO report_snapshots');
      expect(sent.filter((sql) => OUR_TABLES.test(sql))).toEqual([]);
    });

    it.each([
      ['no-shows-both-sources', 'off'],
      ['no-shows-both-sources', 'leadership'],
      ['no-shows-both-sources', 'on'],
    ] as const)(
      'the same with check-in on for everyone and %s stored as %s',
      async (key, stage) => {
        const flags = await PostgresFeatureFlagRepository.instance();
        const leader = '100000000000000001';
        const setTo = async (name: string, to: 'off' | 'leadership' | 'on') => {
          const { version } = await flags.get(name as never);
          await flags.set(
            name as never,
            { stage: to, percent: 0 },
            version,
            leader,
          );
        };
        await markPinnedMonth();
        await setTo('check-in', 'on');
        await setTo(key, stage);
        const { stored, sent } = await storedReport();
        await expect(`${stored}\n`).toMatchFileSnapshot(
          './__goldens__/storedNoShowReport-2026-09.golden.txt',
        );
        expect(sent.filter((sql) => OUR_TABLES.test(sql))).toEqual([]);
      },
    );
  },
);
