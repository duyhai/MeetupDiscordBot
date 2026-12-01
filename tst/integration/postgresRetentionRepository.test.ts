import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { countsAsHosted } from '../../src/lib/helpers/countedEvents.js';
import { ensureDashboardSchema } from '../../src/lib/repositories/dashboardPool.js';
import { PostgresRetentionRepository } from '../../src/lib/repositories/postgresRetentionRepository.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import {
  CohortMonth,
  createRetentionLoader,
  headlines,
} from '../../src/lib/retention/retention.js';
import { SnapshotEvent } from '../../src/lib/snapshot/meetup.js';
import { useIsolatedSchema } from './isolatedSchema.js';

const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping PostgresRetentionRepository integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

const LISTED = new Date('2026-11-01T00:00:00Z');

/** Noon-ish Pacific on `day` (YYYY-MM-DD) plus `plus` days: the same Pacific date all year. */
const at = (day: string, plus = 0): Date =>
  new Date(Date.parse(`${day}T20:00:00Z`) + plus * 86_400_000);

interface Fixture {
  id: string;
  at: Date;
  /** Member ids who said yes. */
  yes?: string[];
  attended?: string[];
  waitlist?: string[];
  title?: string;
  status?: SnapshotEvent['status'];
  deleted?: boolean;
  /** Host ids, as listed (a repeat is kept). */
  hosts?: string[];
}

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresRetentionRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let snapshot: PostgresSnapshotRepository;
    let repo: PostgresRetentionRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('retention');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
    });

    beforeEach(async () => {
      await pool.query(
        `DROP TABLE IF EXISTS meetup_host_names, meetup_event_rsvps, meetup_events,
           meetup_snapshot_runs CASCADE`,
      );
      await ensureDashboardSchema(pool);
      snapshot = new PostgresSnapshotRepository(pool);
      repo = new PostgresRetentionRepository(pool);
    });

    afterAll(async () => {
      await pool.end();
      await schema.drop();
    });

    async function seed(fixtures: Fixture[]): Promise<void> {
      await snapshot.upsertEvents(
        fixtures.map((f) => ({
          eventId: f.id,
          title: f.title ?? `Event ${f.id}`,
          dateTime: f.at,
          eventUrl: null,
          status: f.status ?? 'PAST',
          hostIds: f.hosts ?? [],
          yesCount: null,
          waitlistCount: null,
        })),
        LISTED,
      );
      for (const f of fixtures) {
        // eslint-disable-next-line no-await-in-loop
        await snapshot.replaceRsvps(
          f.id,
          [
            ...(f.yes ?? []).map((memberId) => ({
              memberId,
              status: 'YES' as const,
            })),
            ...(f.attended ?? []).map((memberId) => ({
              memberId,
              status: 'ATTENDED' as const,
            })),
            ...(f.waitlist ?? []).map((memberId) => ({
              memberId,
              status: 'WAITLIST' as const,
            })),
          ],
          LISTED,
        );
        if (f.deleted) {
          // eslint-disable-next-line no-await-in-loop
          await snapshot.markDeleted(f.id, LISTED);
        }
      }
    }

    const cohort = (rows: CohortMonth[], month: string) =>
      rows.find((r) => r.month === month);

    it('answers empty lists with nothing stored', async () => {
      expect(await repo.aggregates()).toEqual({
        cohorts: [],
        months: [],
        years: [],
        dormancy: [],
        hosts: [],
        hostsOutside: 0,
      });
    });

    it("puts a member in the Pacific month of their first event, not the UTC one's", async () => {
      await seed([
        // 05:00 UTC on Feb 1 is 9 pm on Jan 31 in Seattle.
        { id: '1', at: new Date('2025-02-01T05:00:00Z'), yes: ['10'] },
        // 08:00 UTC on Feb 1 is midnight Pacific: February.
        { id: '2', at: new Date('2025-02-01T08:00:00Z'), yes: ['11'] },
        // Dec 31, 11 pm Pacific is Jan 1 UTC: the 2024 cohort year.
        { id: '3', at: new Date('2025-01-01T07:00:00Z'), yes: ['12'] },
      ]);
      const { cohorts, months, years } = await repo.aggregates();
      expect(cohorts.map((c) => [c.month, c.members])).toEqual([
        ['2024-12', 1],
        ['2025-01', 1],
        ['2025-02', 1],
      ]);
      expect(months.map((m) => [m.month, m.active, m.firstTimers])).toEqual([
        ['2024-12', 1, 1],
        ['2025-01', 1, 1],
        ['2025-02', 1, 1],
      ]);
      expect(years).toEqual([
        { cohort: 2024, year: 2024, members: 1, five: 0, twenty: 0 },
        { cohort: 2025, year: 2025, members: 2, five: 0, twenty: 0 },
      ]);
    });

    it('counts YES and ATTENDED at live past events only', async () => {
      await seed([
        { id: '1', at: at('2025-03-05'), yes: ['10'], attended: ['11'] },
        // None of these is an attended event.
        { id: '2', at: at('2025-03-06'), waitlist: ['10', '20'] },
        { id: '3', at: at('2025-03-07'), yes: ['10', '21'], deleted: true },
        {
          id: '4',
          at: at('2025-03-08'),
          yes: ['10', '22'],
          status: 'CANCELLED',
        },
        { id: '5', at: at('2025-03-09'), yes: ['10', '23'], status: 'ACTIVE' },
        {
          id: '6',
          at: at('2025-03-10'),
          yes: ['10', '24'],
          title: 'CANCELED: Hike',
        },
        {
          id: '7',
          at: at('2025-03-11'),
          yes: ['10', '25'],
          title: 'Picnic (Cancelled)',
        },
      ]);
      const { cohorts, months } = await repo.aggregates();
      expect(cohorts).toHaveLength(1);
      expect(cohorts[0]).toMatchObject({
        month: '2025-03',
        members: 2,
        reached2: 0,
        second90: 0,
      });
      expect(months).toEqual([{ month: '2025-03', active: 2, firstTimers: 2 }]);
    });

    it('counts an Open House as attended, as Wrapped does', async () => {
      await seed([
        { id: '1', at: at('2025-03-05'), yes: ['10'] },
        {
          id: '2',
          at: at('2025-03-12'),
          yes: ['10'],
          title: '[Open House] Board games',
        },
      ]);
      const { cohorts } = await repo.aggregates();
      expect(cohorts[0]).toMatchObject({ members: 1, reached2: 1 });
    });

    it('the 90-day window includes day 90 and not day 91', async () => {
      const first = '2025-01-10';
      await seed([
        { id: '1', at: at(first), yes: ['10', '11', '12', '13', '14'] },
        // 10: second on day 90, third on day 90 too (two events that day).
        { id: '2', at: at(first, 90), yes: ['10'] },
        {
          id: '3',
          at: new Date(at(first, 90).getTime() + 3_600_000),
          yes: ['10'],
        },
        // 11: second on day 91.
        { id: '4', at: at(first, 91), yes: ['11'] },
        // 12: second on day 1, third on day 91.
        { id: '5', at: at(first, 1), yes: ['12'] },
        { id: '6', at: at(first, 91), yes: ['12'] },
        // 13: a second event the same day as the first counts (day 0).
        {
          id: '7',
          at: new Date(at(first).getTime() + 3_600_000),
          yes: ['13'],
        },
        // 14: one event only.
      ]);
      const { cohorts } = await repo.aggregates();
      expect(cohort(cohorts, '2025-01')).toMatchObject({
        members: 5,
        second90: 3,
        third90: 1,
        reached2: 4,
        reached3: 2,
        reached4: 0,
      });
    });

    it('still coming a year on: an event on days 271 to 365 after the first', async () => {
      const first = '2024-02-01';
      await seed([
        { id: '1', at: at(first), yes: ['10', '11', '12', '13', '14'] },
        { id: '2', at: at(first, 270), yes: ['10'] },
        { id: '3', at: at(first, 271), yes: ['11'] },
        { id: '4', at: at(first, 365), yes: ['12'] },
        { id: '5', at: at(first, 366), yes: ['13'] },
        // Two events in the window are one member.
        { id: '6', at: at(first, 300), yes: ['11'] },
      ]);
      const { cohorts } = await repo.aggregates();
      expect(cohort(cohorts, '2024-02')).toMatchObject({
        members: 5,
        yearOn: 2,
      });
    });

    it('the ladder counts members who reached each event, up to a seventh', async () => {
      // 10 attends eight events, 11 six, 12 two, 13 one; all first in 2025-04.
      const eight = Array.from({ length: 8 }, (_unused, i) => ({
        id: String(i + 1),
        at: at('2025-04-01', i * 7),
        yes: [
          '10',
          ...(i < 6 ? ['11'] : []),
          ...(i < 2 ? ['12'] : []),
          ...(i < 1 ? ['13'] : []),
        ],
      }));
      await seed(eight);
      const { cohorts } = await repo.aggregates();
      expect(cohorts).toHaveLength(1);
      expect(cohorts[0]).toEqual({
        month: '2025-04',
        members: 4,
        second90: 3,
        third90: 2,
        yearOn: 0,
        reached2: 3,
        reached3: 2,
        reached4: 2,
        reached5: 2,
        reached6: 2,
        // Members, not attendances: 10 and 11 reached a sixth, only 10 a seventh.
        reached7: 1,
        reached20: 0,
        laterThird90: 0,
        laterTwo90: 0,
      });
    });

    it('after the first 90 days: an event on days 91 to 270, among members who came back within 90 days', async () => {
      const first = '2024-03-01';
      await seed([
        {
          id: '1',
          at: at(first),
          yes: ['20', '21', '22', '23', '24', '25', '26', '27'],
        },
        { id: '2', at: at(first, 10), yes: ['20', '21', '25'] },
        // Third within 90 days: 20 and 21 on day 20, 25 on day 90 (the last
        // day in).
        { id: '3', at: at(first, 20), yes: ['20', '21'] },
        { id: '4', at: at(first, 90), yes: ['25', '24'] },
        // Third in 90 days and back later: 20, on day 91. 21 only comes on
        // day 271, outside the window; 25 never again.
        { id: '5', at: at(first, 91), yes: ['20', '23', '27'] },
        { id: '6', at: at(first, 271), yes: ['21'] },
        // Stopped at two in 90 days and back later: 23 (days 0, 5, then 91).
        { id: '8', at: at(first, 5), yes: ['23'] },
        // Stopped at two and not back: 24 (days 0 and 90).
        // In neither group, whatever they did later: 22 (second event on day
        // 270), 27 (second on day 91, third on day 100) and 26 (one event).
        { id: '7', at: at(first, 270), yes: ['22'] },
        { id: '9', at: at(first, 100), yes: ['27'] },
      ]);
      const { cohorts } = await repo.aggregates();
      expect(cohort(cohorts, '2024-03')).toMatchObject({
        members: 8,
        second90: 5,
        third90: 3,
        laterThird90: 1,
        laterTwo90: 1,
      });
    });

    it('a first event at 11:30 pm on the last day of a month: that month, and day 90 counted from that day', async () => {
      await seed([
        // 11:30 pm PST on January 31 is 07:30 UTC on February 1.
        {
          id: '1',
          at: new Date('2025-02-01T07:30:00Z'),
          yes: ['30', '31'],
        },
        // Day 90 after January 31 is May 1. 11:30 pm PDT that day: in.
        { id: '2', at: new Date('2025-05-02T06:30:00Z'), yes: ['30'] },
        // 12:30 am PDT on May 2 is day 91: out.
        { id: '3', at: new Date('2025-05-02T07:30:00Z'), yes: ['31'] },
      ]);
      const { cohorts } = await repo.aggregates();
      expect(cohorts.map((c) => c.month)).toEqual(['2025-01']);
      expect(cohorts[0]).toMatchObject({
        members: 2,
        reached2: 2,
        second90: 1,
      });
    });

    it('the nights the clocks change: the Pacific date is read with the offset of that night', async () => {
      await seed([
        // Day 90 after December 9, 2024 is March 9, 2025, the spring-forward
        // day. 06:30 UTC on March 10 is 11:30 pm PDT on the 9th (with the
        // winter offset it would be 10:30 pm, also the 9th); 07:30 UTC is
        // 12:30 am PDT on the 10th (with the winter offset, still the 9th).
        { id: '1', at: at('2024-12-09'), yes: ['40', '41'] },
        { id: '2', at: new Date('2025-03-10T06:30:00Z'), yes: ['40'] },
        { id: '3', at: new Date('2025-03-10T07:30:00Z'), yes: ['41'] },
        // Day 90 after August 4, 2025 is November 2, the fall-back day.
        // 07:30 UTC on November 3 is 11:30 pm PST on the 2nd (with the summer
        // offset it would be 12:30 am on the 3rd); 08:30 UTC is 12:30 am PST
        // on the 3rd.
        { id: '4', at: at('2025-08-04'), yes: ['42', '43'] },
        { id: '5', at: new Date('2025-11-03T07:30:00Z'), yes: ['42'] },
        { id: '6', at: new Date('2025-11-03T08:30:00Z'), yes: ['43'] },
        // An event at 1:30 am PST on the spring-forward morning, an hour
        // before the clocks jump, is on March 9.
        { id: '7', at: new Date('2025-03-09T09:30:00Z'), yes: ['44'] },
      ]);
      const { cohorts, months } = await repo.aggregates();
      expect(cohort(cohorts, '2024-12')).toMatchObject({
        members: 2,
        reached2: 2,
        second90: 1,
      });
      expect(cohort(cohorts, '2025-08')).toMatchObject({
        members: 2,
        reached2: 2,
        second90: 1,
      });
      expect(cohort(cohorts, '2025-03')).toMatchObject({ members: 1 });
      // 40 and 41 in March (with 44); 42 and 43 in November.
      expect(months.find((m) => m.month === '2025-03')?.active).toBe(3);
      expect(months.find((m) => m.month === '2025-11')?.active).toBe(2);
    });

    it('two events at the same moment are a first and a second, once each', async () => {
      const same = at('2025-06-10');
      await seed([
        { id: '8', at: same, yes: ['50'] },
        { id: '7', at: same, yes: ['50'] },
        // The third is on day 91.
        { id: '9', at: at('2025-06-10', 91), yes: ['50'] },
      ]);
      const { cohorts, months } = await repo.aggregates();
      expect(cohorts).toHaveLength(1);
      expect(cohorts[0]).toMatchObject({
        month: '2025-06',
        members: 1,
        reached2: 1,
        second90: 1,
        reached3: 1,
        third90: 0,
        laterTwo90: 1,
      });
      expect(months[0]).toEqual({
        month: '2025-06',
        active: 1,
        firstTimers: 1,
      });
    });

    it('a cancelled-titled first event does not start the clock: the next real one does', async () => {
      await seed([
        {
          id: '1',
          at: at('2025-01-15'),
          yes: ['60'],
          title: 'Cancelled: snow day hike',
        },
        { id: '2', at: at('2025-03-20'), yes: ['60'] },
        // 95 days after the cancelled one, 31 after the real first.
        { id: '3', at: at('2025-04-20'), yes: ['60'] },
      ]);
      const { cohorts, years } = await repo.aggregates();
      expect(cohorts).toHaveLength(1);
      expect(cohorts[0]).toMatchObject({
        month: '2025-03',
        members: 1,
        reached2: 1,
        second90: 1,
        reached3: 0,
      });
      expect(years).toEqual([
        { cohort: 2025, year: 2025, members: 1, five: 0, twenty: 0 },
      ]);
    });

    it('members per month are distinct, and new only in their first month', async () => {
      await seed([
        { id: '1', at: at('2025-06-03'), yes: ['10', '11'] },
        { id: '2', at: at('2025-06-20'), yes: ['10'] },
        { id: '3', at: at('2025-07-04'), yes: ['10', '12'] },
        { id: '4', at: at('2026-01-15'), yes: ['11'] },
      ]);
      const { months, years } = await repo.aggregates();
      expect(months).toEqual([
        { month: '2025-06', active: 2, firstTimers: 2 },
        { month: '2025-07', active: 2, firstTimers: 1 },
        { month: '2026-01', active: 1, firstTimers: 0 },
      ]);
      expect(years).toEqual([
        { cohort: 2025, year: 2025, members: 3, five: 0, twenty: 0 },
        { cohort: 2025, year: 2026, members: 1, five: 0, twenty: 0 },
      ]);
    });

    it('events per calendar year: 5 or more and 20 or more, by the Pacific year', async () => {
      await seed([
        // 12 attends all twenty, 10 and 11 the first four.
        ...Array.from({ length: 20 }, (_unused, i) => ({
          id: String(i + 1),
          at: at('2025-02-01', i),
          yes: ['12', ...(i < 4 ? ['10', '11'] : [])],
        })),
        // 10's fifth: 11 pm Pacific on December 31, 2025 (January 1 UTC).
        { id: '30', at: new Date('2026-01-01T07:00:00Z'), yes: ['10'] },
        // 11's fifth: half past midnight Pacific on January 1, 2026.
        { id: '31', at: new Date('2026-01-01T08:30:00Z'), yes: ['11'] },
      ]);
      const { cohorts, years } = await repo.aggregates();
      expect(years).toEqual([
        { cohort: 2025, year: 2025, members: 3, five: 2, twenty: 1 },
        { cohort: 2025, year: 2026, members: 1, five: 0, twenty: 0 },
      ]);
      // Ever: all three reached a fifth event, only 12 a twentieth.
      expect(cohort(cohorts, '2025-02')).toMatchObject({
        members: 3,
        reached5: 3,
        reached20: 1,
      });
    });

    describe('dormancy', () => {
      it('dormant on the 90th day with nothing attended since; back at the next event; each time counts', async () => {
        const first = '2025-01-10';
        await seed([
          { id: '1', at: at(first), yes: ['71', '72', '73', '74'] },
          // 71: back on day 90, the last day in: never dormant in between.
          // Their last event, so dormant 90 days on: July 9.
          { id: '2', at: at(first, 90), yes: ['71'] },
          // 72: back on day 91: dormant on day 90 (April 10), back April 11,
          // then dormant again on July 10.
          { id: '3', at: at(first, 91), yes: ['72'] },
          // 73: one event only: dormant April 10.
          // 74: dormant April 10, back July 29, dormant October 27, back
          // February 14, 2026, dormant May 15, 2026.
          { id: '4', at: at(first, 200), yes: ['74'] },
          { id: '5', at: at(first, 400), yes: ['74'] },
          // Two events on the same day are not a gap.
          {
            id: '6',
            at: new Date(at(first, 400).getTime() + 3_600_000),
            yes: ['74'],
          },
        ]);
        const { dormancy } = await repo.aggregates();
        expect(dormancy).toEqual([
          { month: '2025-04', dormant: 3, returned: 1 },
          { month: '2025-07', dormant: 2, returned: 1 },
          { month: '2025-10', dormant: 1, returned: 0 },
          { month: '2026-02', dormant: 0, returned: 1 },
          { month: '2026-05', dormant: 1, returned: 0 },
        ]);
      });

      it('the 90th day is counted from the Pacific day of the event', async () => {
        await seed([
          // 11:30 pm PST on January 30 (January 31 UTC): day 90 is April 30.
          { id: '1', at: new Date('2025-01-31T07:30:00Z'), yes: ['71'] },
          // 12:30 am PST on January 31: day 90 is May 1.
          { id: '2', at: new Date('2025-01-31T08:30:00Z'), yes: ['72'] },
        ]);
        const { dormancy } = await repo.aggregates();
        expect(dormancy).toEqual([
          { month: '2025-04', dormant: 1, returned: 0 },
          { month: '2025-05', dormant: 1, returned: 0 },
        ]);
      });

      it('only attended events count: a waitlist or a cancelled event in between does not break a gap', async () => {
        const first = '2025-01-10';
        await seed([
          { id: '1', at: at(first), yes: ['71'] },
          { id: '2', at: at(first, 30), waitlist: ['71'] },
          { id: '3', at: at(first, 60), yes: ['71'], title: 'Cancelled: hike' },
          { id: '4', at: at(first, 120), yes: ['71'] },
        ]);
        const { dormancy } = await repo.aggregates();
        expect(dormancy).toEqual([
          { month: '2025-04', dormant: 1, returned: 0 },
          { month: '2025-05', dormant: 0, returned: 1 },
          // Day 120 is May 10; its 90th day is August 8.
          { month: '2025-08', dormant: 1, returned: 0 },
        ]);
      });
    });

    describe('hosts', () => {
      it('counts hosted events by the leaderboard rule, title by title', async () => {
        const titles = [
          'Hike',
          '[Open House] Board games',
          'Games night (Open House)',
          '[ open   house ] Crafts',
          'Theodor Jacobsen Observatory Open House',
          'Cancelled: hike',
          'CANCELED picnic',
          'Open House] typo',
          'Dinner (open house',
          '(OPEN HOUSE) Coffee',
        ];
        await seed(
          titles.flatMap((title, i) => [
            // Host i's first attended event is in year 2001 + i.
            {
              id: String(3000 + i),
              at: at(`${2001 + i}-06-01`),
              yes: [String(900 + i)],
            },
            {
              id: String(4000 + i),
              at: at('2025-06-01', i),
              title,
              hosts: [String(900 + i)],
            },
          ]),
        );
        const { hosts } = await repo.aggregates();
        const counted = titles
          .map((title, i) => ({ title, cohort: 2001 + i }))
          .filter((t) => countsAsHosted({ title: t.title, status: 'PAST' }));
        // Both kinds are in the list, or the comparison proves nothing.
        expect(counted.length).toBeGreaterThan(2);
        expect(counted.length).toBeLessThan(titles.length - 2);
        expect(hosts.map((h) => h.cohort)).toEqual(
          counted.map((t) => t.cohort),
        );
      });

      it('only live past events count as hosted', async () => {
        await seed([
          { id: '1', at: at('2025-03-01'), yes: ['71', '72', '73', '74'] },
          { id: '2', at: at('2025-03-02'), hosts: ['71'] },
          { id: '3', at: at('2025-03-03'), hosts: ['72'], status: 'CANCELLED' },
          { id: '4', at: at('2025-03-04'), hosts: ['73'], status: 'ACTIVE' },
          { id: '5', at: at('2025-03-05'), hosts: ['74'], deleted: true },
        ]);
        const { hosts, hostsOutside } = await repo.aggregates();
        expect(hosts).toEqual([
          {
            cohort: 2025,
            hosts: 1,
            hosted1: 1,
            hosted2to4: 0,
            hosted5to19: 0,
            hosted20: 0,
            medianDays: 1,
          },
        ]);
        expect(hostsOutside).toBe(0);
      });

      it('bands by events hosted, co-hosts included, and the median days to the first one', async () => {
        const first = '2025-03-01';
        // Twenty events on days 100 to 119. 820 hosts them all; 819 the
        // last 19, 805 the last 5, 804 the last 4, 802 the last 2, 801 the last.
        const last = (n: number, id: string, i: number): string[] => {
          return i >= 20 - n ? [id] : [];
        };
        await seed([
          {
            id: '1000',
            at: at(first),
            yes: ['801', '802', '804', '805', '819', '820', '830', '831'],
          },
          ...Array.from({ length: 20 }, (_unused, i) => ({
            id: String(2000 + i),
            at: at(first, 100 + i),
            hosts: [
              '820',
              ...last(19, '819', i),
              ...last(5, '805', i),
              ...last(4, '804', i),
              ...last(2, '802', i),
              // Listed twice on the one event: hosted once.
              ...last(1, '801', i),
              ...last(1, '801', i),
            ],
          })),
          // Hosted 30 days before their first attended event: 0 days.
          { id: '1001', at: at(first, -30), hosts: ['830'] },
          // A 2024 member who first hosted in 2025 is a 2024 host.
          { id: '1002', at: at('2024-05-01'), yes: ['840'] },
          { id: '1003', at: at('2024-05-01', 400), hosts: ['840'] },
          // Hosted and never attended: in no cohort.
          { id: '1004', at: at(first, 5), hosts: ['850'] },
        ]);
        const { hosts, hostsOutside } = await repo.aggregates();
        expect(hosts).toEqual([
          {
            cohort: 2024,
            hosts: 1,
            hosted1: 1,
            hosted2to4: 0,
            hosted5to19: 0,
            hosted20: 0,
            medianDays: 400,
          },
          {
            cohort: 2025,
            // 831 attended and did not host.
            hosts: 7,
            hosted1: 2,
            hosted2to4: 2,
            hosted5to19: 2,
            hosted20: 1,
            // Days to first hosted: 0, 100, 101, 115, 116, 118, 119.
            medianDays: 115,
          },
        ]);
        expect(hostsOutside).toBe(1);
      });
    });

    it('through the loader: a month that has not had its 90 days is not in the headline', async () => {
      // Snapshot finished 2026-11-20 Pacific. July's last day + 90 is Oct 29:
      // matured. August's is Nov 29: not yet.
      await seed([
        { id: '1', at: at('2026-07-10'), yes: ['10', '11'] },
        { id: '2', at: at('2026-07-12'), yes: ['10'] },
        { id: '3', at: at('2026-07-14'), yes: ['10'] },
        { id: '4', at: at('2026-08-10'), yes: ['20', '21', '22'] },
        { id: '5', at: at('2026-08-11'), yes: ['20', '21', '22'] },
        { id: '6', at: at('2026-08-12'), yes: ['20', '21', '22'] },
      ]);
      const finishedAt = new Date('2026-11-20T20:00:00Z');
      let reads = 0;
      const loader = createRetentionLoader({
        store: async () => ({
          aggregates: () => {
            reads += 1;
            return repo.aggregates();
          },
        }),
        snapshot: async () => ({
          hasFinishedFull: async () => true,
          lastFinishedRun: async () => ({
            id: 7,
            trigger: 'job',
            kind: 'full' as const,
            startedAt: finishedAt,
            finishedAt,
            listedAt: finishedAt,
            eventsListed: 6,
            eventsFetched: 6,
            rsvpsStored: 0,
            failed: 0,
            requests: 0,
            lastError: undefined,
          }),
        }),
        now: () => new Date('2027-01-01T00:00:00Z'),
      });
      const data = await loader.load();
      if (!data.ready) {
        throw new Error('not ready');
      }
      expect(data.asOf).toBe('2026-11-20');
      const { third90, second90 } = headlines(data);
      // The data starts in July 2026, so the window covers that one month.
      expect([third90.first, third90.last, third90.months]).toEqual([
        '2026-07',
        '2026-07',
        1,
      ]);
      expect(third90.rate).toEqual({ count: 1, of: 2 });
      expect(second90.rate).toEqual({ count: 1, of: 2 });
      // The same run again: no second query.
      await loader.load();
      expect(reads).toBe(1);
    });
  },
);
