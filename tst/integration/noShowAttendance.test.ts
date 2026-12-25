import type { Guild } from 'discord.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { REWARD_ROLES } from '../../src/constants.js';
import type { CheckinAnswer } from '../../src/lib/checkin/types.js';
import type { FeatureKey } from '../../src/lib/features/flags.js';
import type { GqlMeetupClient } from '../../src/lib/client/meetup/gqlClient.js';
import { getBadges } from '../../src/lib/helpers/getBadges.js';
import { attendedCount } from '../../src/lib/hostingPath/progress.js';
import {
  LeaderboardView,
  createLeaderboardLoader,
} from '../../src/lib/leaderboard/leaderboard.js';
import {
  notThereOrNone,
  readNotThere,
} from '../../src/lib/noShows/attendance.js';
import {
  dashboardPool,
  ensureDashboardSchema,
} from '../../src/lib/repositories/dashboardPool.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresCohostOverviewRepository } from '../../src/lib/repositories/postgresCohostOverviewRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresLeaderboardRepository } from '../../src/lib/repositories/postgresLeaderboardRepository.js';
import { PostgresNoShowSourcesRepository } from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { PostgresRetentionRepository } from '../../src/lib/repositories/postgresRetentionRepository.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import { createRetentionLoader } from '../../src/lib/retention/retention.js';
import { snapshotWrapped } from '../../src/lib/snapshot/wrapped.js';
import { buildWrappedYear } from '../../src/lib/wrapped/build.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Every number made from the snapshot, over real Postgres, with a host's
// no-show marks stored: as today while either switch is off, and without
// the people who were not there once both are on.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const ANA = '1001';
const BO = '1002';
const LEAD = '223456789012345678';
const OUR_TABLES = /event_checkin_|no_show_(?:decision|forgiveness)/;
const NOW = new Date('2026-12-01T20:00:00Z');

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'a no-show marked on our site, in the numbers',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let checkin: PostgresCheckinRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('no_show_attendance');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureDashboardSchema(pool);
      await ensureCheckinSchema(pool);
      checkin = new PostgresCheckinRepository(pool);
      const snapshot = new PostgresSnapshotRepository(pool);
      const event = (eventId: string, day: string) => ({
        eventId,
        title: `Sample ${eventId}`,
        dateTime: new Date(`${day}T20:00:00Z`),
        eventUrl: null as string | null,
        status: 'PAST' as const,
        hostIds: [HOST],
        yesCount: 3,
        waitlistCount: 0,
      });
      await snapshot.upsertEvents(
        [
          event('9001', '2026-09-05'),
          event('9002', '2026-10-05'),
          event('9003', '2026-11-05'),
        ],
        NOW,
      );
      for (const id of ['9001', '9002', '9003']) {
        // eslint-disable-next-line no-await-in-loop
        await snapshot.replaceRsvps(
          id,
          [
            { memberId: ANA, status: 'YES' },
            { memberId: BO, status: id === '9002' ? 'ATTENDED' : 'YES' },
            { memberId: '1003', status: 'YES' },
          ],
          NOW,
        );
      }
      const run = await snapshot.startRun('job', 'full');
      await snapshot.finishRun(run.id);
    });

    afterAll(async () => {
      await pool.end();
      await schema.drop();
    });

    async function setStage(key: FeatureKey, stage: 'off' | 'on') {
      const flags = await PostgresFeatureFlagRepository.instance();
      const { version } = await flags.get(key);
      await flags.set(key, { stage, percent: 0 }, version, LEAD);
    }
    /** As if the switch had first been on at `at`. */
    async function onSince(at: string) {
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query('UPDATE feature_flag_events SET at = $1', [at]);
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
    }
    const mark = (
      eventId: string,
      memberId: string,
      answer: CheckinAnswer | null = 'no-show',
    ) => checkin.mark({ eventId, memberId, answer, markedBy: HOST, at: NOW });

    /** Every reader with its production default, each on a new cache. */
    async function numbers() {
      const snapshot = new PostgresSnapshotRepository(pool);
      const store = async () => snapshot;
      const now = () => NOW;
      const board = (await createLeaderboardLoader({
        store: async () => new PostgresLeaderboardRepository(pool),
        snapshot: store,
        now,
      }).load()) as LeaderboardView;
      const retention = await createRetentionLoader({
        store: async () => new PostgresRetentionRepository(pool),
        snapshot: store,
        now,
      }).load();
      const steps = await (
        await PostgresCohostOverviewRepository.instance()
      ).steps((await notThereOrNone())?.pairs());
      const wrapped = snapshotWrapped(snapshot);
      const wrappedOf = async (id: string) => {
        const { builtAt: _builtAt, ...year } = await buildWrappedYear(
          {
            attendees: wrapped.attendees,
            findByMeetupId: async (m) => ({ discordUserId: `d${m}` }) as never,
            isPresent: async () => true,
            now,
          },
          id,
          2026,
          await wrapped.sources(id),
        );
        return year;
      };
      return {
        ana: await attendedCount(snapshot, ANA),
        bo: await attendedCount(snapshot, BO),
        attendance: board.events.map((e) => e.attendance).sort(),
        retention,
        steps,
        wrapped: await wrappedOf(ANA),
        wrappedBo: await wrappedOf(BO),
      };
    }

    it('a read that hangs keeps no connection from the pages', async () => {
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      const shared = await dashboardPool();
      // Once, so that every table is there before the lock.
      expect(await readNotThere()).toBeDefined();
      const locker = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(
          'LOCK TABLE event_checkin_marks IN ACCESS EXCLUSIVE MODE',
        );
        const query = vi.spyOn(pg.Client.prototype, 'query');
        const pages = Array.from({ length: 12 }, () => notThereOrNone());
        await new Promise((resolve) => {
          setTimeout(resolve, 200);
        });
        const marksReads = query.mock.calls.filter(([first]) => {
          const sql =
            typeof first === 'string'
              ? first
              : ((first as { text?: string }).text ?? '');
          return sql.includes('FROM event_checkin_marks');
        }).length;
        query.mockRestore();
        const asked = Date.now();
        expect((await shared.query('SELECT 1 AS one')).rows).toEqual([
          { one: 1 },
        ]);
        expect(Date.now() - asked).toBeLessThan(500);
        expect(marksReads).toBe(1);
        expect(await Promise.all(pages)).toEqual(
          Array.from({ length: 12 }, () => undefined),
        );
        // Given back by the database's own limit, not after its 30 seconds.
        await vi.waitFor(
          () => expect(shared.idleCount).toBe(shared.totalCount),
          { timeout: 2_500 },
        );
        // The daily refresh may wait past a page's limit.
        const daily = readNotThere(10_000);
        await new Promise((resolve) => {
          setTimeout(resolve, 2_500);
        });
        await locker.query('ROLLBACK');
        expect(await daily).toBeDefined();
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
        await setStage('check-in', 'off');
        await setStage('no-shows-both-sources', 'off');
      }
      expect(await readNotThere()).toBeUndefined();
    }, 20_000);

    it.each(['feature_flags', 'feature_flag_events'])(
      '%s hangs: the pages keep their connections',
      async (table) => {
        await setStage('check-in', 'on');
        await setStage('no-shows-both-sources', 'on');
        const shared = await dashboardPool();
        expect(await readNotThere()).toBeDefined();
        const wait = (ms: number) =>
          new Promise((resolve) => {
            setTimeout(resolve, ms);
          });
        const locker = new pg.Client({
          connectionString: process.env.DATABASE_URL,
        });
        await locker.connect();
        let one: Promise<unknown> | undefined;
        try {
          await locker.query('BEGIN');
          await locker.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
          // One page a second, for long enough that three reads that kept
          // their connections would have the whole pool.
          const pages: Promise<unknown>[] = [];
          for (let page = 0; page < 7; page += 1) {
            pages.push(notThereOrNone());
            // eslint-disable-next-line no-await-in-loop
            await wait(1_000);
          }
          one = shared
            .query<{ one: number }>('SELECT 1 AS one')
            .then(({ rows }) => rows);
          expect(
            await Promise.race([one, wait(500).then(() => 'no connection')]),
          ).toEqual([{ one: 1 }]);
          expect(shared.totalCount - shared.idleCount).toBeLessThanOrEqual(1);
          expect(await Promise.all(pages)).toEqual(pages.map(() => undefined));
          await vi.waitFor(
            () => expect(shared.idleCount).toBe(shared.totalCount),
            { timeout: 2_500 },
          );
          // The daily refresh waits past a page's limit here too.
          const daily = readNotThere(10_000);
          await wait(2_500);
          await locker.query('ROLLBACK');
          expect(await daily).toBeDefined();
        } finally {
          await locker.query('ROLLBACK').catch(() => undefined);
          await locker.end();
          await one;
          await setStage('check-in', 'off');
          await setStage('no-shows-both-sources', 'off');
        }
      },
      25_000,
    );

    it('off, on, corrected, forgiven, contradicted, and off again', async () => {
      const today = await numbers();
      expect(today).toMatchObject({ ana: 3, bo: 3, attendance: [3, 3, 3] });
      expect(today.wrapped.stats.attendedThisYear).toBe(3);

      await mark('9002', ANA);
      // Never on Meetup's list: in none of its totals.
      await mark('9002', '7777');
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'off');

      // Off, as it ships: nothing changes and none of our tables is read.
      const query = vi.spyOn(pg.Client.prototype, 'query');
      expect(await numbers()).toEqual(today);
      const sent = (query.mock.calls as unknown[][]).map(([first]) => {
        return typeof first === 'string'
          ? first
          : ((first as { text?: string }).text ?? '');
      });
      query.mockRestore();
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((sql) => OUR_TABLES.test(sql))).toEqual([]);

      await setStage('no-shows-both-sources', 'on');
      await onSince('2026-09-20T00:00:00Z');
      const marked = await numbers();
      expect(marked).toMatchObject({ ana: 2, bo: 3, attendance: [2, 3, 3] });
      expect(marked.wrapped.stats.attendedThisYear).toBe(2);
      expect(marked.retention).not.toEqual(today.retention);
      expect(marked.steps).not.toEqual(today.steps);

      // An event before the switch was first on never counts.
      await mark('9001', ANA);
      expect(await numbers()).toEqual(marked);

      // Forgiven: not held against them, but they were not there.
      await mark('9002', ANA, 'forgiven');
      expect((await numbers()).ana).toBe(2);

      // Meetup has since marked them too: out of its total already.
      await pool.query(
        `UPDATE meetup_events SET yes_count = 2 WHERE event_id = '9002'`,
      );
      expect((await numbers()).attendance).toEqual([2, 3, 3]);
      await pool.query(
        `UPDATE meetup_events SET yes_count = 3 WHERE event_id = '9002'`,
      );

      // An event of today, still ACTIVE in the snapshot: known already, for
      // a badge or a lookup right after it.
      await pool.query(
        `INSERT INTO meetup_events (event_id, title, date_time, status, host_ids, listed_at)
         VALUES ('9004', 'Sample 9004', '2026-12-01T19:00:00Z', 'ACTIVE', '{}', now())`,
      );
      const before = await numbers();
      await mark('9004', ANA);
      expect((await readNotThere())?.has('9004', ANA)).toBe(true);
      expect(await numbers()).toEqual(before);
      await mark('9004', ANA, 'here');

      // The host corrects it: everything is as before the mark.
      await mark('9002', ANA, 'here');
      await mark('9002', '7777', 'here');
      // Only the page's text knows that the switch is on.
      const todayOn = {
        ...today,
        retention: { ...today.retention, withoutNoShows: true },
      };
      expect(await numbers()).toEqual(todayOn);

      // Meetup says Bo attended: ours stands, until leadership says otherwise.
      await mark('9002', BO);
      const contradicted = await numbers();
      expect(contradicted).toMatchObject({ ana: 3, bo: 2 });
      expect(contradicted.attendance).not.toEqual(todayOn.attendance);
      expect(contradicted.wrappedBo.stats.attendedThisYear).toBe(2);
      expect(contradicted.retention).not.toEqual(todayOn.retention);
      expect(contradicted.steps).not.toEqual(todayOn.steps);
      const sources = await PostgresNoShowSourcesRepository.instance();
      const decide = async (counts: boolean, version: number) =>
        sources.decide({
          eventId: '9002',
          memberId: BO,
          counts,
          meetupSaid: 'attended',
          siteSaid: 'no-show',
          version,
          decidedBy: LEAD,
        } as unknown as Parameters<typeof sources.decide>[0]);
      expect(await decide(true, 0)).toBe('saved');
      expect(await numbers()).toEqual(contradicted);
      const { version } = (await sources.liveSide(['9002'])).decisions[0];
      expect(await decide(false, version)).toBe('saved');
      expect(await numbers()).toEqual(todayOn);

      await mark('9003', ANA);
      expect((await numbers()).ana).toBe(2);
      // Check-in off again, then the switch: today's numbers, marks and all.
      await setStage('check-in', 'off');
      expect(await numbers()).toEqual(today);
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'off');
      expect(await numbers()).toEqual(today);
      await setStage('no-shows-both-sources', 'on');

      // Our tables unreadable: Meetup's numbers, no error and no zero.
      await pool.query(
        'ALTER TABLE event_checkin_marks RENAME TO event_checkin_marks_gone',
      );
      const failed = await numbers();
      await pool.query(
        'ALTER TABLE event_checkin_marks_gone RENAME TO event_checkin_marks',
      );
      // Same numbers; the Wrapped is marked as one not to store.
      expect(failed).toEqual({
        ...today,
        wrapped: { ...today.wrapped, marksUnread: true },
        wrappedBo: { ...today.wrappedBo, marksUnread: true },
      });
    });

    it('badges: none is given or taken while our marks cannot be read, and the next sync gives it', async () => {
      const { attendance, hosting } = REWARD_ROLES;
      /** The member's roles after a sync; Meetup counts five events for them. */
      const sync = async (held: string[]) => {
        let roles = held;
        const guild = {
          members: {
            fetch: async () => ({
              roles: {
                cache: new Map(held.map((id) => [id, { id }])),
                set: async (ids: string[]) => {
                  roles = ids;
                },
              },
            }),
          },
        } as unknown as Guild;
        const meetup = {
          getUserInfo: async () => ({ self: { id: '1003' } }),
          getSelfPastRsvpCount: async () => 5,
          getGroupEvents: async () => ({
            groupByUrlname: {
              id: 'g',
              events: {
                edges: [
                  { node: { id: 'h1', title: 'Sample', status: 'PAST' } },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
                totalCount: 1,
              },
            },
          }),
        } as unknown as GqlMeetupClient;
        await getBadges(meetup, { guild, userId: LEAD, username: 'Sample' });
        return [...roles].sort();
      };
      const without = async <T>(table: string, run: () => Promise<T>) => {
        await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
        try {
          return await run();
        } finally {
          await pool.query(`ALTER TABLE ${table}_gone RENAME TO ${table}`);
        }
      };
      const MARKS = 'event_checkin_marks';
      const given = [hosting[1], attendance[5]].sort();

      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      for (const table of [MARKS, 'feature_flags']) {
        // No new attendance badge, the hosting one as always.
        // eslint-disable-next-line no-await-in-loop
        expect(await without(table, () => sync([])), table).toEqual([
          hosting[1],
        ]);
        // One they have stays as it is: not raised and not taken.
        // eslint-disable-next-line no-await-in-loop
        const kept = await without(table, () => sync([attendance[1]]));
        expect(kept, table).toEqual([hosting[1], attendance[1]].sort());
      }
      // Readable again: the next sync gives it.
      expect(await sync([attendance[1]])).toEqual(given);

      // Our no-show against Meetup's "attended": one event fewer at once, and
      // back when leadership says they were there.
      await pool.query(
        `UPDATE meetup_event_rsvps SET status = 'ATTENDED'
          WHERE event_id = '9003' AND member_id = '1003'`,
      );
      await mark('9003', '1003');
      expect(await sync([])).not.toContain(attendance[5]);
      const sources = await PostgresNoShowSourcesRepository.instance();
      await sources.decide({
        eventId: '9003',
        memberId: '1003',
        counts: false,
        meetupSaid: 'attended',
        siteSaid: 'no-show',
        version: 0,
        decidedBy: LEAD,
      });
      expect(await sync([])).toEqual(given);

      // Switch off or check-in off: as today, without our tables.
      await setStage('no-shows-both-sources', 'off');
      expect(await without(MARKS, () => sync([]))).toEqual(given);
      await setStage('no-shows-both-sources', 'on');
      await setStage('check-in', 'off');
      expect(await without(MARKS, () => sync([]))).toEqual(given);
    });
  },
);
