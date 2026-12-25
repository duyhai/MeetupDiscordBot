import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import Configuration from '../../src/configuration.js';
import type { CheckinAnswer } from '../../src/lib/checkin/types.js';
import type { FeatureKey, FlagStage } from '../../src/lib/features/flags.js';
import { attendedCount } from '../../src/lib/hostingPath/progress.js';
import { decideNoShow, forgiveNoShow } from '../../src/lib/noShows/facts.js';
import { PostgresCheckinRepository } from '../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresNoShowSourcesRepository } from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { PostgresPhotoBackfillRepository } from '../../src/lib/repositories/postgresPhotoBackfillRepository.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The staff photo check list counts a person's events as every other
// attendance number does: compared with attendedCount, the rule of the
// hosting path, over real Postgres and with production's own switches.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const NOW = new Date('2026-12-12T02:30:00Z');
const LEADER = '700000000000000001';
const HOST = '4242';
/** Everyone came to the first; the marks are about the second. */
const FIRST = '9001';
const SECOND = '9002';

const PLAIN = '1001';
const MARKED = '1002';
const COUNTED = '1003';
const WERE_THERE = '1004';
const FORGIVEN = '1005';
const HOST_FORGAVE = '1006';
const CONTRADICTED = '1007';
const HERE = '1008';
const EVERYONE = [
  PLAIN,
  MARKED,
  COUNTED,
  WERE_THERE,
  FORGIVEN,
  HOST_FORGAVE,
  CONTRADICTED,
  HERE,
];
/** Meetup itself has them as attended, not only as a yes. */
const ATTENDED = [COUNTED, WERE_THERE, CONTRADICTED];

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'no-shows on the photo check list',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresPhotoBackfillRepository;
    let checkin: PostgresCheckinRepository;
    let snapshot: PostgresSnapshotRepository;

    const setStage = async (key: FeatureKey, stage: FlagStage) => {
      const flags = await PostgresFeatureFlagRepository.instance();
      const { version } = await flags.get(key);
      await flags.set(key, { stage, percent: 0 }, version, LEADER);
    };
    /** As if the switch had first been on at `at`. */
    const onSince = async (at: string) => {
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query('UPDATE feature_flag_events SET at = $1', [at]);
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
    };
    const mark = (memberId: string, answer: CheckinAnswer, eventId = SECOND) =>
      checkin.mark({
        eventId,
        memberId,
        answer,
        markedBy: HOST,
        at: new Date('2026-12-02T03:00:00Z'),
      });
    /** Leadership's answer where Meetup says attended and our site no-show. */
    const decide = async (memberId: string, counts: boolean) =>
      expect(
        await decideNoShow({
          eventId: SECOND,
          memberId,
          counts,
          meetupSaid: 'attended',
          siteSaid: 'no-show',
          version: 0,
          decidedBy: LEADER,
        }),
      ).toBeDefined();

    beforeAll(async () => {
      schema = await useIsolatedSchema('photo_backfill_no_shows');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      repo = await PostgresPhotoBackfillRepository.instance();
      await PostgresNoShowSourcesRepository.instance();
      checkin = new PostgresCheckinRepository(pool);
      snapshot = new PostgresSnapshotRepository(pool);
      await snapshot.upsertEvents(
        [
          [FIRST, '2026-11-01T20:00:00Z'],
          [SECOND, '2026-12-01T20:00:00Z'],
        ].map(([eventId, at]) => ({
          eventId,
          title: `Sample ${eventId}`,
          dateTime: new Date(at),
          eventUrl: null,
          status: 'PAST' as const,
          hostIds: [HOST],
          yesCount: EVERYONE.length,
          waitlistCount: 0,
        })),
        NOW,
      );
      for (const eventId of [FIRST, SECOND]) {
        // eslint-disable-next-line no-await-in-loop
        await snapshot.replaceRsvps(
          eventId,
          EVERYONE.map((memberId) => ({
            memberId,
            status: ATTENDED.includes(memberId) ? 'ATTENDED' : 'YES',
          })),
          NOW,
        );
      }
      const run = await snapshot.startRun('job', 'full');
      await snapshot.finishRun(run.id);
      await pool.query(
        `INSERT INTO meetup_identity (scope_id, meetup_member_id, name)
         SELECT $1, id, 'Sample ' || id FROM unnest($2::text[]) AS id`,
        [Configuration.meetup.groupId, EVERYONE],
      );
    });

    beforeEach(async () => {
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      await onSince('2026-10-01T00:00:00Z');
      await pool.query(
        `TRUNCATE event_checkin_marks, event_checkin_log, no_show_decisions,
           no_show_decision_log, no_show_forgiveness, no_show_forgiveness_log
           RESTART IDENTITY CASCADE`,
      );
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    /** Every kind of mark and answer, each about one person at the second event. */
    async function markEveryone() {
      for (const id of EVERYONE.filter((each) => each !== PLAIN)) {
        // eslint-disable-next-line no-await-in-loop
        await mark(id, id === HERE ? 'here' : 'no-show');
      }
      await mark(HOST_FORGAVE, 'forgiven');
      await decide(COUNTED, true);
      await decide(WERE_THERE, false);
      expect(
        await forgiveNoShow({
          eventId: SECOND,
          memberId: FORGIVEN,
          forgiven: true,
          role: 'leadership',
          by: LEADER,
          siteSaid: 'no-show',
          version: 0,
        }),
      ).toBeDefined();
    }

    /** Events per person, on the list and by the shared rule. */
    async function counts() {
      const people = await repo.activePeople(NOW);
      const again = await repo.peopleById(EVERYONE, NOW);
      const inList = (from: typeof people) =>
        Object.fromEntries(
          EVERYONE.map((id) => [
            id,
            from.find((p) => p.memberId === id)?.events ?? 0,
          ]),
        );
      const shared: Record<string, number> = {};
      for (const id of EVERYONE) {
        // eslint-disable-next-line no-await-in-loop
        shared[id] = await attendedCount(snapshot, id);
      }
      return { list: inList(people), again: inList(again), shared };
    }
    const both = Object.fromEntries(EVERYONE.map((id) => [id, 2]));
    const allTwo = { list: both, again: both, shared: both };

    it('without a mark everyone has both events', async () => {
      expect(await counts()).toEqual(allTwo);
    });

    it('with the switch on, an event counts exactly when it counts as attended', async () => {
      await markEveryone();
      const { list, again, shared } = await counts();
      expect(list).toEqual(shared);
      expect(again).toEqual(shared);
      // CONTRADICTED follows the shared rule, whichever way that goes.
      expect(list).toMatchObject({
        [PLAIN]: 2,
        [MARKED]: 1,
        [COUNTED]: 1,
        [WERE_THERE]: 2,
        [FORGIVEN]: 1,
        [HOST_FORGAVE]: 1,
        [HERE]: 2,
      });
    });

    it('someone whose only event is a no-show is off the list, and back when it is corrected', async () => {
      const ids = async () =>
        (await repo.activePeople(NOW)).map((p) => p.memberId);
      await mark(MARKED, 'no-show', FIRST);
      await mark(MARKED, 'no-show');
      expect(await ids()).not.toContain(MARKED);
      expect(await attendedCount(snapshot, MARKED)).toBe(0);
      await mark(MARKED, 'here');
      expect(await ids()).toContain(MARKED);
    });

    it.each(['no-shows-both-sources', 'check-in'] as const)(
      'with %s off our marks change nothing',
      async (key) => {
        await markEveryone();
        await setStage(key, 'off');
        expect(await counts()).toEqual(allTwo);
      },
    );

    it('an event before the switch was first on keeps counting', async () => {
      await markEveryone();
      await onSince('2026-12-05T00:00:00Z');
      expect(await counts()).toEqual(allTwo);
    });

    it("when our marks cannot be read, Meetup's numbers stand", async () => {
      await markEveryone();
      const locker = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(
          'LOCK TABLE no_show_decisions IN ACCESS EXCLUSIVE MODE',
        );
        const asked = performance.now();
        const people = await repo.activePeople(NOW);
        expect(performance.now() - asked).toBeLessThan(3_000);
        expect(
          people
            .filter((p) => EVERYONE.includes(p.memberId))
            .map((p) => p.events),
        ).toEqual(EVERYONE.map(() => 2));
        expect(await attendedCount(snapshot, MARKED)).toBe(2);
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
      }
    }, 20_000);
  },
);
