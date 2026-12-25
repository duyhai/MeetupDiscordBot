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

import { hostNoShow } from '../../src/lib/checkin/forgive.js';
import type { CheckinAnswer } from '../../src/lib/checkin/types.js';
import type { FeatureKey, FlagStage } from '../../src/lib/features/flags.js';
import { attendedCount } from '../../src/lib/hostingPath/progress.js';
import {
  LeaderboardView,
  createLeaderboardLoader,
} from '../../src/lib/leaderboard/leaderboard.js';
import {
  forgiveNoShow,
  hostForgivenessOutlived,
  liveNoShowSide,
} from '../../src/lib/noShows/facts.js';
import {
  buildMonth,
  organizerMonthReports,
} from '../../src/lib/reports/buildJob.js';
import type { NoShowPayload } from '../../src/lib/reports/types.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { ensureDashboardSchema } from '../../src/lib/repositories/dashboardPool.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresLeaderboardRepository } from '../../src/lib/repositories/postgresLeaderboardRepository.js';
import { PostgresNoShowSourcesRepository } from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import { fakeSuspensionRepository } from '../fixtures/meetup/fakeSuspensions.js';
import { NoShowWorld, sampleEvent } from '../fixtures/meetup/noShowWorld.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// A host forgives a no-show, and attendance: the two sides of the switch
// `no-shows-both-sources` on the same marks, through the production reads.
// One Meetup answers both the staff report and the daily snapshot. Invented
// people and events only.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const SEPT = { year: 2026, month: 9 };
const NOW = new Date('2026-10-01T20:00:00Z');
const EVENT = '9005';
const STARTS = '2026-09-05T19:00:00-07:00';
const HOST = '4242';
const CASEY = '1001';
const DREW = '1002';
const LEADER = '223456789012345678';
const OUR_TABLES = /event_checkin_|no_show_(?:decision|forgiveness)/;

type OnMeetup = 'YES' | 'ATTENDED' | 'NO_SHOW';

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'a forgiven no-show, in the staff numbers and in attendance',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let checkin: PostgresCheckinRepository;
    let reports: PostgresReportSnapshotRepository;
    let snapshot: PostgresSnapshotRepository;
    let world: NoShowWorld;

    const setStage = async (key: FeatureKey, stage: FlagStage) => {
      const flags = await PostgresFeatureFlagRepository.instance();
      const { version } = await flags.get(key);
      await flags.set(key, { stage, percent: 0 }, version, LEADER);
    };

    beforeAll(async () => {
      schema = await useIsolatedSchema('forgiven_attendance');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureDashboardSchema(pool);
      await ensureCheckinSchema(pool);
      await PostgresNoShowSourcesRepository.instance();
      reports = await PostgresReportSnapshotRepository.instance();
      checkin = new PostgresCheckinRepository(pool);
      snapshot = new PostgresSnapshotRepository(pool);
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      // As if it had been turned on before the event.
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query(
        `UPDATE feature_flag_events SET at = '2026-01-01T00:00:00Z'`,
      );
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_checkin_marks, event_checkin_log, no_show_decisions,
           no_show_decision_log, no_show_forgiveness, no_show_forgiveness_log,
           report_snapshots RESTART IDENTITY CASCADE`,
      );
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      world = new NoShowWorld().event(sampleEvent(EVENT, STARTS), {
        [CASEY]: 'YES',
        [DREW]: 'YES',
      });
      await meetupSays('YES');
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    /** What Meetup has for Casey, live and in the daily snapshot. */
    async function meetupSays(status: OnMeetup) {
      world.set(EVENT, CASEY, status);
      // Someone Meetup marked as a no-show is on neither of its lists.
      const listed = status !== 'NO_SHOW';
      await snapshot.upsertEvents(
        [
          {
            eventId: EVENT,
            title: `Sample event ${EVENT}`,
            dateTime: new Date(STARTS),
            eventUrl: null,
            status: 'PAST' as const,
            hostIds: [HOST],
            yesCount: listed ? 2 : 1,
            waitlistCount: 0,
          },
        ],
        NOW,
      );
      await snapshot.replaceRsvps(
        EVENT,
        [
          ...(listed ? [{ memberId: CASEY, status }] : []),
          { memberId: DREW, status: 'YES' as const },
        ],
        NOW,
      );
      const run = await snapshot.startRun('job', 'full');
      await snapshot.finishRun(run.id);
    }

    const mark = (answer: CheckinAnswer, keepForgiveness = false) =>
      checkin.mark({
        eventId: EVENT,
        memberId: CASEY,
        answer,
        markedBy: HOST,
        at: new Date('2026-09-06T03:00:00Z'),
        ...(keepForgiveness && { keepForgiveness }),
      });

    /** Presses Forgive or Take back on the row as the check-in page has it. */
    async function press(
      forgiven: boolean,
      role: 'host' | 'leadership',
      meetup: 'no-show' | 'yes' | 'attended' = 'yes',
    ) {
      const side = await liveNoShowSide([EVENT]);
      const row =
        side &&
        hostNoShow({
          eventId: EVENT,
          memberId: CASEY,
          startsAt: new Date(STARTS),
          answer: (await checkin.marksOf(EVENT))[0]?.answer ?? null,
          meetup,
          side,
        });
      return forgiveNoShow({
        eventId: EVENT,
        memberId: CASEY,
        forgiven,
        role,
        by: role === 'host' ? HOST : LEADER,
        siteSaid: row?.siteSaid ?? 'unmarked',
        version: row?.version ?? 0,
      });
    }

    /** Leadership's answer about Casey's two marks, on the staff page. */
    async function decide(
      counts: boolean,
      meetupSaid: 'attended' | 'no-show',
      siteSaid: 'no-show' | 'here',
    ) {
      const sources = await PostgresNoShowSourcesRepository.instance();
      const [last] = (await sources.liveSide([EVENT])).decisions;
      return sources.decide({
        eventId: EVENT,
        memberId: CASEY,
        counts,
        meetupSaid,
        siteSaid,
        version: last?.version ?? 0,
        decidedBy: LEADER,
      });
    }

    /** Attendance and the staff's report about Casey, both read anew. */
    async function standing() {
      const board = (await createLeaderboardLoader({
        store: async () => new PostgresLeaderboardRepository(pool),
        snapshot: async () => snapshot,
        now: () => NOW,
      }).load()) as LeaderboardView;
      await buildMonth(
        {
          now: () => NOW,
          snapshots: reports,
          fetchMonthReports: organizerMonthReports(
            undefined,
            fakeSuspensionRepository([]),
            {
              getToken: () => Promise.resolve('sample-token'),
              makeClient: () => world.client(),
            },
          ),
        },
        SEPT,
        'job',
      );
      const report = (await reports.getCurrent('no_show', SEPT))
        ?.payload as NoShowPayload;
      return {
        attended: await attendedCount(snapshot, CASEY),
        attendees: board.events[0].attendance,
        noShows:
          report.cases.find((c) => c.member.id === CASEY)?.counted.length ?? 0,
        forgiven: report.forgiven?.length ?? 0,
        asked: (report.differences ?? []).filter((d) => !d.decision).length,
      };
    }

    const THERE = {
      attended: 1,
      attendees: 2,
      noShows: 0,
      forgiven: 0,
      asked: 0,
    };
    const MISSED = {
      attended: 0,
      attendees: 1,
      noShows: 1,
      forgiven: 0,
      asked: 0,
    };
    const FORGIVEN = {
      attended: 0,
      attendees: 1,
      noShows: 0,
      forgiven: 1,
      asked: 0,
    };

    it.each(['host', 'leadership'] as const)(
      'forgiven by %s: not a no-show, and still not attended; taken back, a no-show again',
      async (role) => {
        expect(await standing()).toEqual(THERE);
        await mark('no-show');
        expect(await standing()).toEqual(MISSED);
        expect(await press(true, role)).toBe('saved');
        expect(await standing()).toEqual(FORGIVEN);
        expect(await press(false, role)).toBe('saved');
        expect(await standing()).toEqual(MISSED);
      },
    );

    it('a forgiven no-show changed to Here counts as attended again, and a new mark is a new no-show', async () => {
      await mark('no-show');
      expect(await press(true, 'host')).toBe('saved');
      await mark('here');
      expect(await standing()).toEqual(THERE);
      // The forgiveness went with the change: it does not come back by itself.
      await mark('no-show');
      expect(await standing()).toEqual(MISSED);
    });

    it('a no-show only on Meetup, forgiven, then removed there: attended, and a later one counts', async () => {
      await meetupSays('NO_SHOW');
      expect(await standing()).toEqual(MISSED);
      expect(await press(true, 'host', 'no-show')).toBe('saved');
      expect(await standing()).toEqual(FORGIVEN);

      // Gone from Meetup: attended at once, before anyone opens the page.
      await meetupSays('YES');
      expect(await standing()).toEqual(THERE);
      // The event's check-in page is opened after a complete read.
      expect(
        await hostForgivenessOutlived({
          eventId: EVENT,
          memberId: CASEY,
          readAt: new Date(Date.now() + 3_600_000),
        }),
      ).toBe(true);
      expect(await standing()).toEqual(THERE);
      await meetupSays('NO_SHOW');
      expect(await standing()).toEqual(MISSED);
    });

    describe('the two places differ', () => {
      it('our no-show, Meetup attended: a no-show at once, and leadership clears or keeps it', async () => {
        await meetupSays('ATTENDED');
        expect(await standing()).toEqual(THERE);
        await mark('no-show');
        expect(await standing()).toEqual({ ...MISSED, asked: 1 });
        expect(await decide(false, 'attended', 'no-show')).toBe('saved');
        expect(await standing()).toEqual(THERE);
        expect(await decide(true, 'attended', 'no-show')).toBe('saved');
        expect(await standing()).toEqual(MISSED);
      });

      it('Meetup no-show, our Here: a no-show at once; cleared, not one, but attended only once Meetup is corrected', async () => {
        await meetupSays('NO_SHOW');
        await mark('here');
        expect(await standing()).toEqual({ ...MISSED, asked: 1 });
        expect(await decide(false, 'no-show', 'here')).toBe('saved');
        expect(await standing()).toEqual({ ...MISSED, noShows: 0 });
        await meetupSays('ATTENDED');
        expect(await standing()).toEqual(THERE);
      });

      it.each([
        ['our no-show', 'ATTENDED', 'attended', 'no-show'],
        ['our Here', 'NO_SHOW', 'no-show', 'here'],
      ] as const)(
        '%s, Meetup %s: forgiven by leadership without an answer, not a no-show and not attended',
        async (_name, status, meetup, answer) => {
          await meetupSays(status);
          await mark(answer);
          expect(await press(true, 'leadership', meetup)).toBe('saved');
          expect(await standing()).toEqual(FORGIVEN);
          expect(await press(false, 'leadership', meetup)).toBe('saved');
          expect(await standing()).toEqual({ ...MISSED, asked: 1 });
        },
      );

      it.each([
        ['our no-show', 'ATTENDED', 'attended', 'no-show'],
        ['our Here', 'NO_SHOW', 'no-show', 'here'],
      ] as const)(
        '%s, Meetup %s: a host forgives it and takes it back',
        async (_name, status, meetup, answer) => {
          await meetupSays(status);
          await mark(answer);
          expect(await press(true, 'host', meetup)).toBe('saved');
          expect(await standing()).toEqual(FORGIVEN);
          expect(await press(false, 'host', meetup)).toBe('saved');
          expect(await standing()).toEqual({ ...MISSED, asked: 1 });
          // Once leadership took it back, a host cannot forgive it again.
          expect(await press(true, 'leadership', meetup)).toBe('saved');
          expect(await press(false, 'leadership', meetup)).toBe('saved');
          expect(await press(true, 'host', meetup)).toBe('leadership');
        },
      );

      it('forgiven, then marked Here while Meetup still says no-show: it stays forgiven', async () => {
        await meetupSays('NO_SHOW');
        await mark('no-show');
        expect(await press(true, 'host', 'no-show')).toBe('saved');
        expect(await standing()).toEqual(FORGIVEN);
        await mark('here', true);
        expect(await standing()).toEqual(FORGIVEN);
      });

      it('our Here, forgiven, Meetup corrected, then a new no-show there: it counts', async () => {
        await meetupSays('NO_SHOW');
        await mark('here');
        expect(await press(true, 'host', 'no-show')).toBe('saved');
        await meetupSays('ATTENDED');
        expect(await standing()).toEqual(THERE);
        // The event's check-in page is opened after a complete read.
        expect(
          await hostForgivenessOutlived({
            eventId: EVENT,
            memberId: CASEY,
            readAt: new Date(Date.now() + 3_600_000),
          }),
        ).toBe(true);
        await meetupSays('NO_SHOW');
        expect(await standing()).toEqual({ ...MISSED, asked: 1 });
      });
    });

    it.each([
      ['the switch', 'no-shows-both-sources'],
      ['check-in', 'check-in'],
    ] as const)(
      'with %s Off: Meetup alone, whatever is stored, and Forgive does nothing',
      async (_name, key) => {
        await mark('no-show');
        expect(await press(true, 'host')).toBe('saved');
        await setStage(key, 'off');
        const query = vi.spyOn(pg.Client.prototype, 'query');
        const off = await standing();
        const sent = (query.mock.calls as unknown[][]).map(([first]) => {
          return typeof first === 'string'
            ? first
            : ((first as { text?: string }).text ?? '');
        });
        query.mockRestore();
        expect(off).toEqual(THERE);
        expect(sent.length).toBeGreaterThan(0);
        expect(sent.filter((sql) => OUR_TABLES.test(sql))).toEqual([]);
        expect(await press(false, 'host')).toBeUndefined();

        // On again: the answer given before still stands.
        await setStage(key, 'on');
        expect(await standing()).toEqual(FORGIVEN);
      },
    );

    it('nothing ever stored is Off; a stored On counts, so it must not be there at a deploy', async () => {
      await mark('no-show');
      const flags = await PostgresFeatureFlagRepository.instance();
      const { rows } = await pool.query<Record<string, unknown>>(
        `DELETE FROM feature_flags WHERE key = 'no-shows-both-sources'
         RETURNING *`,
      );
      expect(await flags.get('no-shows-both-sources')).toMatchObject({
        stage: 'off',
        version: 0,
      });
      expect(await standing()).toEqual(THERE);
      const columns = Object.keys(rows[0]);
      await pool.query(
        `INSERT INTO feature_flags (${columns.join(', ')})
         VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(rows[0]),
      );
      expect(await standing()).toEqual(MISSED);
    });
  },
);
