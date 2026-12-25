import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { FEATURES, FeatureKey } from '../../src/lib/features/flags.js';
import { decideMark, forgiveMark } from '../../src/lib/noShows/decide.js';
import {
  changedNoShowReports,
  decideNoShow,
  forgiveNoShow,
  liveNoShowSide,
  waitingNoShowMarks,
} from '../../src/lib/noShows/facts.js';
import {
  isToDecide,
  markEntries,
  markEventIds,
} from '../../src/lib/noShows/marks.js';
import {
  buildMonth,
  organizerMonthReports,
} from '../../src/lib/reports/buildJob.js';
import type { Period } from '../../src/lib/reports/period.js';
import type { NoShowPayload } from '../../src/lib/reports/types.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresNoShowSourcesRepository } from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { fakeSuspensionRepository } from '../fixtures/meetup/fakeSuspensions.js';
import { NoShowWorld, sampleEvent } from '../fixtures/meetup/noShowWorld.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Leadership's late corrections (src/lib/checkin/late.ts) together with its
// decisions and forgiven no-shows, from the mark to the stored reports and
// to what leadership is asked. Invented people and events only.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const SEPT = { year: 2026, month: 9 };
const OCT = { year: 2026, month: 10 };
const NOV = { year: 2026, month: 11 };
/** Check-in has closed at every event below. */
const NOW = new Date('2026-12-10T17:00:00Z');
const OLD = '9005';
const MIDDLE = '9105';
const LAST = '9205';
const HOST = '4242';
const LEADER_ON_MEETUP = '8001';
const LEADER = '223456789012345678';
const CASEY = '1001';

type Answer = 'here' | 'no-show';

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'a late correction beside decisions and forgiven no-shows',
  () => {
    const feature = FEATURES['no-shows-both-sources'] as { built: boolean };
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let checkin: PostgresCheckinRepository;
    let snapshots: PostgresReportSnapshotRepository;
    let world: NoShowWorld;
    // Decisions carry the database's own time, so this runs ahead of it.
    let hours = 0;
    const later = () => {
      hours += 1;
      return new Date(Date.now() + hours * 3_600_000);
    };

    const setStage = async (key: FeatureKey) => {
      const flags = await PostgresFeatureFlagRepository.instance();
      const { version } = await flags.get(key);
      await flags.set(key, { stage: 'on', percent: 0 }, version, LEADER);
    };

    beforeAll(async () => {
      schema = await useIsolatedSchema('late_corrections');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureCheckinSchema(pool);
      await PostgresNoShowSourcesRepository.instance();
      snapshots = await PostgresReportSnapshotRepository.instance();
      checkin = new PostgresCheckinRepository(pool);
      await setStage('check-in');
      await setStage('no-shows-both-sources');
      // As if it had been turned on before the events.
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query(
        `UPDATE feature_flag_events SET at = '2026-01-01T00:00:00Z'`,
      );
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
    });

    beforeEach(async () => {
      feature.built = true;
      await pool.query(
        `TRUNCATE event_checkin_marks, event_checkin_log, no_show_decisions,
           no_show_decision_log, no_show_forgiveness, no_show_forgiveness_log,
           report_snapshots RESTART IDENTITY CASCADE`,
      );
      world = new NoShowWorld()
        .event(sampleEvent(OLD, '2026-09-05T19:00:00-07:00'), {
          [CASEY]: 'YES',
        })
        .event(sampleEvent(MIDDLE, '2026-10-10T19:00:00-07:00'), {
          [CASEY]: 'YES',
        })
        .event(sampleEvent(LAST, '2026-11-14T19:00:00-08:00'), {
          [CASEY]: 'YES',
        });
    });

    afterEach(() => {
      feature.built = false;
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    const build = (period: Period) =>
      buildMonth(
        {
          now: later,
          snapshots,
          fetchMonthReports: organizerMonthReports(
            undefined,
            fakeSuspensionRepository([]),
            {
              getToken: () => Promise.resolve('sample-token'),
              makeClient: () => world.client(),
            },
          ),
        },
        period,
        'job',
      );
    const buildAll = async () => {
      for (const period of [SEPT, OCT, NOV]) {
        // eslint-disable-next-line no-await-in-loop
        await build(period);
      }
    };
    const due = async (): Promise<number[]> => {
      const changed = await changedNoShowReports(NOW);
      return [
        ...new Set([
          ...(changed?.previousMarks ? [NOV.month] : []),
          ...(changed?.decided ?? []).map((p) => p.month),
        ]),
      ];
    };
    /** Builds what is due, as the job does, and says which months those were. */
    const rebuild = async (): Promise<number[]> => {
      const months = await due();
      for (const month of months) {
        // eslint-disable-next-line no-await-in-loop
        await build({ year: 2026, month });
      }
      // Once: nothing is due because of its own build.
      expect(await due()).toEqual([]);
      return months;
    };

    const report = async (period: Period): Promise<NoShowPayload> =>
      (await snapshots.getCurrent('no_show', period))?.payload as NoShowPayload;
    /** The events that count for Casey in a month's report. */
    const counted = async (period: Period) =>
      (await report(period)).cases
        .find((c) => c.member.id === CASEY)
        ?.counted.map((e) => `${e.id}/${e.source}`) ?? [];
    /** What the month's page says about Casey at one event, as of now. */
    const entry = async (period: Period, eventId = OLD) => {
      const payload = await report(period);
      const live = await liveNoShowSide(markEventIds(payload));
      return markEntries(payload, live).find((e) => e.event.id === eventId);
    };
    /** Whether the month's page asks leadership about it. */
    const asked = async (period: Period) => {
      const found = await entry(period);
      return found !== undefined && isToDecide(found);
    };
    const onHome = async () => (await waitingNoShowMarks(NOW))?.count;

    const mark = (eventId: string, answer: Answer) =>
      checkin.mark({
        eventId,
        memberId: CASEY,
        answer,
        markedBy: HOST,
        at: new Date('2026-09-06T03:00:00Z'),
      });
    const correct = (answer: Answer, eventId = OLD) =>
      checkin.mark({
        eventId,
        memberId: CASEY,
        answer,
        seen: answer === 'here' ? 'no-show' : 'here',
        markedBy: LEADER_ON_MEETUP,
        at: later(),
        late: true,
      });
    const answers = {
      report,
      side: liveNoShowSide,
      decide: decideNoShow,
      forgive: forgiveNoShow,
    };
    const input = async () => {
      const e = await entry(SEPT);
      return {
        period: SEPT,
        eventId: OLD,
        memberId: CASEY,
        siteSaid: e?.siteNow ?? '',
        meetupSaid: e?.meetupSays ?? '',
        version: e?.version ?? -1,
        by: LEADER,
        leadershipConfirmed: true,
      };
    };
    const decide = async (counts: boolean) =>
      decideMark(answers, { ...(await input()), counts });
    const forgive = async (forgiven: boolean) =>
      forgiveMark(answers, { ...(await input()), forgiven });
    const record = async () => (await checkin.marksOf(OLD))[0]?.answer;

    it('agrees with "They were there": nothing counts and nobody is asked', async () => {
      world.set(OLD, CASEY, 'ATTENDED');
      await mark(OLD, 'no-show');
      await buildAll();
      expect(await asked(SEPT)).toBe(true);
      expect(await decide(false)).toBe('saved');
      await rebuild();
      expect(await asked(SEPT)).toBe(false);

      await correct('here');
      expect(await rebuild()).toEqual([11, 9]);
      expect(await counted(SEPT)).toEqual([]);
      expect((await report(SEPT)).differences).toEqual([]);
      expect(await entry(SEPT)).toBeUndefined();
    });

    it('disagrees with "Count as a no-show": it still counts, and leadership is asked again until the two agree', async () => {
      world.set(OLD, CASEY, 'NO_SHOW').set(LAST, CASEY, 'NO_SHOW');
      await mark(OLD, 'here');
      await buildAll();
      expect(await counted(NOV)).toEqual([`${LAST}/meetup`]);
      expect(await onHome()).toBe(1);
      expect(await decide(true)).toBe('saved');
      expect(await record()).toBe('no-show');
      await rebuild();
      expect(await counted(NOV)).toEqual([`${OLD}/both`, `${LAST}/meetup`]);
      expect(await onHome()).toBe(0);

      await correct('here');
      // Asked at once, before any report is built.
      expect(await asked(SEPT)).toBe(true);
      expect(await onHome()).toBe(1);
      expect(await rebuild()).toEqual([11, 9]);
      expect(await counted(SEPT)).toEqual([`${OLD}/meetup`]);
      expect(await counted(NOV)).toEqual([`${OLD}/meetup`, `${LAST}/meetup`]);
      expect((await report(SEPT)).differences).toEqual([
        expect.objectContaining({ decision: 'count', again: true }),
      ]);

      // Corrected once more: both say what was decided.
      await correct('no-show');
      await rebuild();
      expect(await counted(SEPT)).toEqual([`${OLD}/both`]);
      expect(await asked(SEPT)).toBe(false);
      expect(await onHome()).toBe(0);

      // The other way out: a new decision, which leaves the corrected mark.
      await correct('here');
      await rebuild();
      expect(await decide(false)).toBe('saved');
      expect(await record()).toBe('here');
      await rebuild();
      expect(await counted(SEPT)).toEqual([]);
      expect(await counted(NOV)).toEqual([`${LAST}/meetup`]);
      expect(await asked(SEPT)).toBe(false);
      expect(await onHome()).toBe(0);
    });

    it.each(['YES', 'NO_SHOW'] as const)(
      'a forgiven no-show (Meetup: %s) stays uncounted either way, and nobody is asked',
      async (onMeetup) => {
        world.set(OLD, CASEY, onMeetup);
        await mark(OLD, 'no-show');
        await buildAll();
        expect(await counted(SEPT)).toHaveLength(1);
        expect(await forgive(true)).toBe('saved');
        await rebuild();
        expect((await report(SEPT)).forgiven).toHaveLength(1);

        await correct('here');
        expect(await rebuild()).toEqual([11, 9]);
        expect(await counted(SEPT)).toEqual([]);
        expect(await asked(SEPT)).toBe(false);
        // With no no-show left anywhere there is nothing to forgive.
        expect((await report(SEPT)).forgiven).toHaveLength(
          onMeetup === 'NO_SHOW' ? 1 : 0,
        );

        // Back to no-show: the forgiveness was about this one, and stands.
        await correct('no-show');
        await rebuild();
        expect(await counted(SEPT)).toEqual([]);
        expect((await report(SEPT)).forgiven).toHaveLength(1);
        expect(await asked(SEPT)).toBe(false);
        // Until leadership takes it back.
        expect(await forgive(false)).toBe('saved');
        await rebuild();
        expect(await counted(SEPT)).toHaveLength(1);
      },
    );

    it('a late no-show at an old event counts there and in the 12 months of last month', async () => {
      world.set(LAST, CASEY, 'NO_SHOW');
      await mark(OLD, 'here');
      await buildAll();
      expect(await counted(SEPT)).toEqual([]);

      await correct('no-show');
      expect(await rebuild()).toEqual([11, 9]);
      expect(await counted(SEPT)).toEqual([`${OLD}/site`]);
      expect(await counted(NOV)).toEqual([`${OLD}/site`, `${LAST}/meetup`]);
      expect((await report(NOV)).cases[0].classification).toBe('suspension');
      expect(await asked(SEPT)).toBe(false);
    });

    it('a late no-show that Meetup contradicts counts nowhere, and leadership is asked', async () => {
      world.set(OLD, CASEY, 'ATTENDED').set(LAST, CASEY, 'NO_SHOW');
      await mark(OLD, 'here');
      await buildAll();

      await correct('no-show');
      await rebuild();
      expect(await counted(SEPT)).toEqual([]);
      expect(await counted(NOV)).toEqual([`${LAST}/meetup`]);
      expect(await asked(SEPT)).toBe(true);
      // In September's report and in November's, and one to decide.
      expect(await onHome()).toBe(1);
      expect(await decide(true)).toBe('saved');
      await rebuild();
      expect(await counted(NOV)).toEqual([`${OLD}/site`, `${LAST}/meetup`]);
      expect(await onHome()).toBe(0);
    });

    it('a month in between that counts it is built again too, as after a decision', async () => {
      world.set(MIDDLE, CASEY, 'NO_SHOW');
      await mark(OLD, 'no-show');
      await buildAll();
      expect(await counted(OCT)).toEqual([`${OLD}/site`, `${MIDDLE}/meetup`]);

      await correct('here');
      // The page says the next report settles it, so there has to be one.
      expect(await entry(OCT)).toMatchObject({ now: 'none', changed: true });
      expect(await rebuild()).toEqual([11, 10, 9]);
      expect(await counted(OCT)).toEqual([`${MIDDLE}/meetup`]);
      expect(await entry(OCT)).toBeUndefined();
    });
  },
);
