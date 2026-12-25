import type { Attachment, CommandInteraction } from 'discord.js';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { MeetupRecordSuspensionCommands } from '../../src/commands/meetup/recordSuspension.js';
import type { FeatureKey } from '../../src/lib/features/flags.js';
import { decideMark, forgiveMark } from '../../src/lib/noShows/decide.js';
import {
  decideNoShow,
  forgiveNoShow,
  liveNoShowSide,
  noShowMarksOn,
} from '../../src/lib/noShows/facts.js';
import type { NoShowPayload } from '../../src/lib/reports/types.js';
import {
  PostgresCheckinRepository,
  ensureCheckinSchema,
} from '../../src/lib/repositories/postgresCheckinRepository.js';
import { PostgresFeatureFlagRepository } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { PostgresNoShowSourcesRepository } from '../../src/lib/repositories/postgresNoShowSourcesRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../../src/lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresReportSnapshotRepository } from '../../src/lib/repositories/postgresReportSnapshotRepository.js';
import { performWorkspaceAction } from '../../src/lib/workspace/service.js';
import { registerAllProtectedRoutes } from '../../src/web/routes/dashboardPages.js';
import {
  ORIGIN,
  closeServers,
  makeApp,
  signIn,
} from '../web/dashboardHarness.js';
import {
  PAGE_NOW,
  SEPT,
  fakeOrganizerDeps,
  fakePageDeps,
  noShowCase,
  noShowPayload,
} from '../web/routes/pageFakes.js';
import { useIsolatedSchema } from './isolatedSchema.js';

vi.mock('../../src/util/discord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/discord.js')>()),
  discordCommandWrapper: async (_i: unknown, fn: () => Promise<void>) => fn(),
  requireModOrOrganizer: async () => undefined as unknown,
  logModerationAction: async () => undefined as unknown,
}));
vi.mock('../../src/util/meetup.js', () => ({
  withMeetupClient: async (
    _i: unknown,
    fn: (client: unknown) => Promise<void>,
  ) => fn({ getGroupMembersByIds: async (): Promise<unknown[]> => [] }),
}));

// A suspension that depends on a no-show our site and Meetup disagree about,
// through the real routes, switches, marks, answers and records.
// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const HOST = '4242';
const CASEY = '1001';
const LEAD = '223456789012345678';
const MONTH = '/dashboard/no-shows/2026-09';
const event = (id: string, day: string) => ({
  id,
  title: `Sample ${id}`,
  eventUrl: `https://www.meetup.com/g/events/${id}/`,
  dateTime: `2026-09-${day}T19:00:00-07:00`,
});

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'suspending while a no-show waits for an answer',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;

    beforeAll(async () => {
      schema = await useIsolatedSchema('suspend_after_answer');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureCheckinSchema(pool);
      await PostgresNoShowSourcesRepository.instance();
      await PostgresReportSnapshotRepository.instance();
      await PostgresNoShowWorkspaceRepository.instance();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      return closeServers();
    });

    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    async function setStage(key: FeatureKey, stage: 'off' | 'on') {
      const flags = await PostgresFeatureFlagRepository.instance();
      const { version } = await flags.get(key);
      await flags.set(key, { stage, percent: 0 }, version, LEAD);
    }

    /** Casey: Meetup has a no-show at 9005 and 9019; our site says they came to 9005. */
    beforeEach(async () => {
      await pool.query(
        `TRUNCATE event_checkin_marks, event_checkin_log, no_show_decisions,
           no_show_decision_log, no_show_forgiveness, no_show_forgiveness_log,
           report_snapshots, noshow_workspace_events, noshow_workspace_rows,
           noshow_workspace_months, suspension_records RESTART IDENTITY CASCADE`,
      );
      await setStage('check-in', 'on');
      await setStage('no-shows-both-sources', 'on');
      // As if the switch had first been on before these events.
      await pool.query('ALTER TABLE feature_flag_events DISABLE TRIGGER USER');
      await pool.query(`UPDATE feature_flag_events SET at = '2026-08-01'`);
      await pool.query('ALTER TABLE feature_flag_events ENABLE TRIGGER USER');
      await new PostgresCheckinRepository(pool).mark({
        eventId: '9005',
        memberId: CASEY,
        answer: 'here',
        markedBy: HOST,
        at: PAGE_NOW,
      });
    });

    const payload = (more: ReturnType<typeof event>[] = []): NoShowPayload => {
      const member = {
        id: CASEY,
        name: 'Sample Casey',
        memberUrl: `https://www.meetup.com/members/${CASEY}/`,
      };
      const counted = [event('9005', '13'), event('9019', '19'), ...more];
      return noShowPayload({
        cases: [
          noShowCase(1, {
            member,
            classification: 'suspension',
            counted: counted.map((e) => ({ ...e, source: 'meetup' as const })),
          }),
        ],
        cleared: [],
        departed: [],
        differences: [
          {
            event: event('9005', '13'),
            member,
            meetupSays: 'no-show',
            siteSays: 'here',
          },
        ],
        forgiven: [],
        siteRead: {
          eventIds: counted.map(({ id }) => id),
          marks: 'x',
          allDecisions: 0,
          allForgiveness: 0,
        },
      });
    };

    async function setup(report = payload()) {
      const snapshots = await PostgresReportSnapshotRepository.instance();
      const saved = await snapshots.save({
        reportType: 'no_show',
        period: SEPT,
        payload: report,
        builtAt: PAGE_NOW,
        builtBy: 'job',
        sourceComplete: true,
        mode: 'supersede',
      });
      const workspace = await PostgresNoShowWorkspaceRepository.instance();
      await workspace.syncFromSnapshot({
        period: SEPT,
        snapshotId: saved.id,
        snapshotBuiltAt: saved.builtAt,
        cases: [
          {
            memberId: CASEY,
            memberName: 'Sample Casey',
            classification: 'suspension',
          },
        ],
      });
      const answers = {
        report: async (period: typeof SEPT) =>
          (await snapshots.getCurrent('no_show', period))?.payload,
        side: (ids: string[]) => liveNoShowSide(ids),
        decide: (input: Parameters<typeof decideNoShow>[0]) =>
          decideNoShow(input),
        forgive: (input: Parameters<typeof forgiveNoShow>[0]) =>
          forgiveNoShow(input),
      };
      const { req } = await makeApp({
        now: () => PAGE_NOW.getTime(),
        protectedRoutes: (r) =>
          registerAllProtectedRoutes(r, {
            organizer: fakeOrganizerDeps(),
            pages: fakePageDeps({
              isLeadership: async () => true,
              workspace: async () => workspace,
              snapshots: async () => snapshots,
              workspaceActions: {
                perform: (input) =>
                  performWorkspaceAction(
                    {
                      now: () => PAGE_NOW,
                      repository: async () => workspace,
                      moderationLog: async () => true,
                      isLeadership: async () => true,
                    },
                    input,
                  ),
                sync: vi.fn(),
                moderationLog: async () => true,
              },
              noShowMarks: {
                on: () => noShowMarksOn(),
                live: (ids) => liveNoShowSide(ids),
                decide: (input) => decideMark(answers, input),
                forgive: (input) => forgiveMark(answers, input),
                memberIdOf: async () => undefined,
                waiting: async () => undefined,
              },
            }),
          }),
      });
      /** One signed-in leader: what they have open, and what they press. */
      const leader = async () => {
        const cookie = await signIn(req);
        const get = async (path: string) =>
          (await req.get(path).set('Cookie', cookie)).text;
        const post = async (path: string, body: Record<string, string>) => {
          const _csrf =
            /name="_csrf" value="([^"]+)"/.exec(await get('/dashboard'))?.[1] ??
            '';
          const res = await req
            .post(path)
            .set('Cookie', cookie)
            .set('Origin', ORIGIN)
            .type('form')
            .send({ _csrf, ...body });
          return res.headers.location;
        };
        return {
          get,
          suspend: () =>
            post(`${MONTH}/rows/1`, {
              action: 'record_suspension',
              version: '1',
              confirm: 'yes',
              date: '2026-09-20',
            }),
          answer: (
            counts: 'yes' | 'no',
            seen: Record<string, string> = { siteSaid: 'here', version: '0' },
          ) =>
            post(`${MONTH}/marks`, {
              event: '9005',
              member: CASEY,
              meetupSaid: 'no-show',
              ...seen,
              counts,
            }),
        };
      };
      return { one: await leader(), other: await leader() };
    }

    const suspended = async () =>
      (
        await pool.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM suspension_records',
        )
      ).rows[0].n;
    const OPEN = 'value="record_suspension"';

    it('refused, and nothing is written; counted by another leader meanwhile, it is recorded', async () => {
      const { one, other } = await setup();
      expect(await one.get(`${MONTH}/rows/1/suspend`)).toContain(
        'needs to answer that first',
      );
      expect(await one.suspend()).toContain('result=needs-answer');
      expect(await suspended()).toBe(0);
      const { rows } = await pool.query(
        'SELECT status, version FROM noshow_workspace_rows',
      );
      expect(rows).toEqual([{ status: 'new', version: 1 }]);
      expect(await other.answer('yes')).toContain('mark=saved');
      // The same press, from the page that was open all along.
      expect(await one.suspend()).toContain('result=done');
      expect(await suspended()).toBe(1);
    });

    it('answered on the card: counted, then suspended; a second leader is told it was answered', async () => {
      const { one, other } = await setup();
      const card = await one.get(MONTH);
      expect(card).toContain('Count as a no-show, Sample Casey, Sample 9005');
      expect(card).not.toContain('Suspend member');
      const onCard = { siteSaid: 'here', version: '0', row: '1' };
      expect(await one.answer('yes', onCard)).toBe(
        `${MONTH}?mark=counted&row=1#acted`,
      );
      // From the page the other leader had open: 409, no redirect.
      expect(await other.answer('no', onCard)).toBeUndefined();
      const after = await one.get(`${MONTH}?mark=counted&row=1`);
      expect(after).toContain('Saved. It counts as a no-show.');
      expect(after).toContain('Suspend member');
      expect(await one.suspend()).toContain('result=done');
      expect(await suspended()).toBe(1);
    });

    it('answered on the card: they were there; it is a warning now, and can be changed back', async () => {
      const { one } = await setup();
      expect(
        await one.answer('no', { siteSaid: 'here', version: '0', row: '1' }),
      ).toBe(`${MONTH}?mark=were-there&row=1#acted`);
      const after = await one.get(`${MONTH}?mark=were-there&row=1`);
      expect(after).toContain('Saved. They were there, so it does not count.');
      expect(after).toContain('this is now a warning');
      expect(after).not.toContain('Suspend member');
      expect(await one.suspend()).toContain('result=marks-changed');
      // Change, under Marks that differ.
      expect(
        await one.answer('yes', { siteSaid: 'here', version: '1' }),
      ).toContain('mark=saved');
      expect(await one.get(MONTH)).toContain('Suspend member');
    });

    it('"They were there" comes in while the suspend page is open: refused', async () => {
      const { one, other } = await setup(payload());
      expect(await other.answer('yes')).toContain('mark=saved');
      expect(await one.get(`${MONTH}/rows/1/suspend`)).toContain(OPEN);
      // Counting it corrected our record, which is what the next leader sees.
      expect(
        await other.answer('no', { siteSaid: 'no-show', version: '1' }),
      ).toContain('mark=saved');
      expect(await one.suspend()).toContain('result=marks-changed');
      expect(await suspended()).toBe(0);
    });

    it('a host changes a mark while the suspend page is open: it waits', async () => {
      const { one } = await setup(payload([event('9026', '26')]));
      expect(await one.get(`${MONTH}/rows/1/suspend`)).toContain(OPEN);
      await new PostgresCheckinRepository(pool).mark({
        eventId: '9026',
        memberId: CASEY,
        answer: 'here',
        markedBy: HOST,
        at: PAGE_NOW,
      });
      expect(await one.suspend()).toContain('result=needs-answer');
      expect(await suspended()).toBe(0);
    });

    it('two others count: recorded with the third still open', async () => {
      const { one } = await setup(payload([event('9026', '26')]));
      expect(await one.suspend()).toContain('result=done');
      expect(await suspended()).toBe(1);
    });

    it.each(['no-shows-both-sources', 'check-in'] as const)(
      '%s Off: recorded as before',
      async (key) => {
        await setStage(key, 'off');
        const { one } = await setup();
        expect(await one.suspend()).toContain('result=done');
        expect(await suspended()).toBe(1);
      },
    );

    describe('/meetup_record_suspension', () => {
      const upload = async (...days: string[]) => {
        const rows = (days.length > 0 ? days : ['2026-10-02']).map(
          (day) => `${CASEY},Sample Casey,30,${day},\n`,
        );
        vi.stubGlobal('fetch', async () => ({
          ok: true,
          text: async () =>
            'member_id,member_name,duration_days,suspended_at,notes\n' +
            `${rows.join('')}1002,Sample Drew,30,2026-10-02,`,
        }));
        const editReply = vi.fn(async (_reply: { content: string }) => null);
        await new MeetupRecordSuspensionCommands().recordSuspensionHandler(
          { url: 'https://files.example/s.csv', name: 's.csv' } as Attachment,
          {
            user: { id: LEAD, username: 'lead' },
            editReply,
          } as unknown as CommandInteraction,
        );
        return editReply.mock.calls[0][0].content;
      };

      it('leaves that row out until the answer, and records the rest', async () => {
        // The command reads the clock itself.
        vi.useFakeTimers({ now: PAGE_NOW, toFake: ['Date'] });
        try {
          const { other } = await setup();
          expect(await upload()).toContain(
            'Recorded 1 suspension(s) (1 not a current member, 1 refused: a no-show needs an answer first).',
          );
          expect(await other.answer('yes')).toContain('mark=saved');
          expect(await upload()).toContain('Recorded 1 suspension(s)');
          expect(await suspended()).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('too few count now: left out like on the card, also with a mark still open', async () => {
        vi.useFakeTimers({ now: PAGE_NOW, toFake: ['Date'] });
        try {
          const { one, other } = await setup();
          expect(await other.answer('no')).toContain('mark=saved');
          expect(await one.suspend()).toContain('result=marks-changed');
          const few = '1 refused: too few no-shows count now';
          expect(await upload()).toContain(few);
          await new PostgresCheckinRepository(pool).mark({
            eventId: '9019',
            memberId: CASEY,
            answer: 'here',
            markedBy: HOST,
            at: PAGE_NOW,
          });
          expect(await one.suspend()).toContain('result=marks-changed');
          expect(await upload()).toContain(few);
          // The other row, once.
          expect(await suspended()).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('whatever later day is typed; one from before the case is recorded', async () => {
        vi.useFakeTimers({ now: PAGE_NOW, toFake: ['Date'] });
        try {
          await setup();
          for (const day of ['2026-11-01', '2026-12-01']) {
            // eslint-disable-next-line no-await-in-loop
            expect(await upload(day)).toContain('needs an answer first');
          }
          expect(await suspended()).toBe(1);
          for (const day of ['2026-08-31', '2020-01-01']) {
            // eslint-disable-next-line no-await-in-loop
            const reply = await upload(day);
            expect(reply).toContain('Recorded 1 suspension(s)');
            expect(reply).toContain(
              '1 dated before their open case: check the date',
            );
          }
          expect(await suspended()).toBe(3);
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([
        ['in order', ['2026-10-01', '2026-10-31']],
        ['the later one first', ['2026-10-31', '2026-10-01']],
      ])(
        "two rows, September's case stands and October's waits: only the first is recorded, %s",
        async (_order, days) => {
          vi.useFakeTimers({
            now: new Date('2026-11-05T20:00:00Z'),
            toFake: ['Date'],
          });
          try {
            const { other } = await setup();
            await other.answer('yes');
            const [september] = payload().cases;
            const open = ['9105', '9106'];
            await (
              await PostgresReportSnapshotRepository.instance()
            ).save({
              reportType: 'no_show',
              period: { year: 2026, month: 10 },
              payload: {
                ...payload(),
                cases: [
                  {
                    ...september,
                    counted: open.map((id) => ({
                      ...event(id, '13'),
                      dateTime: '2026-10-13T19:00:00-07:00',
                      source: 'meetup' as const,
                    })),
                  },
                ],
                siteRead: { ...payload().siteRead, eventIds: open },
              },
              builtAt: PAGE_NOW,
              builtBy: 'job',
              sourceComplete: true,
              mode: 'supersede',
            });
            await new PostgresCheckinRepository(pool).mark({
              eventId: '9105',
              memberId: CASEY,
              answer: 'here',
              markedBy: HOST,
              at: PAGE_NOW,
            });
            expect(await upload(...days)).toContain(
              '1 refused: a no-show needs an answer first',
            );
            const { rows } = await pool.query<{ day: string }>(
              `SELECT to_char(suspended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
                 FROM suspension_records WHERE member_id = $1`,
              [CASEY],
            );
            expect(rows).toEqual([{ day: '2026-10-01' }]);
          } finally {
            vi.useRealTimers();
          }
        },
      );

      it('the same file again after a mark changed: already on file, not refused', async () => {
        vi.useFakeTimers({ now: PAGE_NOW, toFake: ['Date'] });
        try {
          const { other } = await setup();
          await other.answer('yes');
          expect(await upload()).toContain('Recorded 2 suspension(s)');
          await other.answer('no', { siteSaid: 'no-show', version: '1' });
          const again = await upload();
          expect(again).toContain(
            'Recorded 0 suspension(s) (2 already on file',
          );
          expect(again).not.toContain('refused');
          expect(await suspended()).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('marks that cannot be read: nothing is recorded, and it says so', async () => {
        await setup();
        await pool.query('ALTER TABLE no_show_decisions RENAME TO gone');
        try {
          await expect(upload()).rejects.toThrow(
            'The no-show marks could not be read, so nothing was recorded.',
          );
        } finally {
          await pool.query('ALTER TABLE gone RENAME TO no_show_decisions');
        }
        expect(await suspended()).toBe(0);
      });

      it('Off: every row is recorded, as before', async () => {
        await setStage('no-shows-both-sources', 'off');
        await setup();
        await upload();
        expect(await suspended()).toBe(2);
      });
    });
  },
);
