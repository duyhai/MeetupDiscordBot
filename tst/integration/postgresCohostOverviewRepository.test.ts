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

import {
  closedAt,
  listsOf,
  peopleAtSteps,
} from '../../src/lib/hostingPath/cohostOverview.js';
import { ensureDashboardSchema } from '../../src/lib/repositories/dashboardPool.js';
import {
  COMMENTS_SHOWN,
  PostgresCohostOverviewRepository,
} from '../../src/lib/repositories/postgresCohostOverviewRepository.js';
import {
  PostgresCohostRepository,
  ensureCohostSchema,
} from '../../src/lib/repositories/postgresCohostRepository.js';
import { ensureEventAuditSchema } from '../../src/lib/repositories/postgresEventAuditRepository.js';
import { ensureEventRequestSchema } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { ensureFeedbackSchema } from '../../src/lib/repositories/postgresFeedbackRepository.js';
import { ensureHostingPathSchema } from '../../src/lib/repositories/postgresHostingPathRepository.js';
import { ensurePromotedHostSchema } from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const RAJ = { id: '5252', name: 'Sample Raj' };

/** The change the audit records between two reads, as in diff.ts. */
function changeKind(
  before: { status: string; title: string },
  read: { status: string; title: string },
): string | null {
  if (before.status === 'CANCELLED') {
    return null;
  }
  if (read.status === 'CANCELLED') {
    return 'cancelled';
  }
  return before.title === read.title ? null : 'title_changed';
}

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCohostOverviewRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCohostOverviewRepository;
    let cohosts: PostgresCohostRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('cohost_overview');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureDashboardSchema(pool);
      await ensureEventRequestSchema(pool);
      await ensureCohostSchema(pool);
      await ensureEventAuditSchema(pool);
      await ensureFeedbackSchema(pool);
      await ensureHostingPathSchema(pool);
      await ensurePromotedHostSchema(pool);
      repo = new PostgresCohostOverviewRepository(pool);
      cohosts = new PostgresCohostRepository(pool);
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE cohost_openings, cohost_comments, cohost_request_events,
                  cohost_requests, cohost_feedback, cohost_steps_done,
                  hosting_quiz_passes,
                  promoted_hosts, event_audit_runs, event_snapshots,
                  event_audit_state, event_changes, meetup_events,
                  meetup_event_rsvps, meetup_snapshot_runs
                  RESTART IDENTITY CASCADE`,
      );
    });

    afterAll(async () => {
      vi.restoreAllMocks();
      await pool?.end();
      await schema?.drop();
    });

    /** One event as the hourly audit keeps it. */
    async function audited(
      id: string,
      inDays: number,
      over: {
        title?: string;
        status?: string;
        deleted?: boolean;
        hosts?: { id: string; name: string }[];
      } = {},
    ) {
      await pool.query(
        `WITH run AS (
           INSERT INTO event_audit_runs (started_at, finished_at, requested_by, outcome)
           VALUES (now(), now(), 'job', 'saved') RETURNING id),
         snap AS (
           INSERT INTO event_snapshots
             (run_id, meetup_event_id, taken_at, title, status, start_at, hosts)
           SELECT id, $1, now(), $2, $3, now() + make_interval(days => $4), $5::jsonb
             FROM run RETURNING id)
         INSERT INTO event_audit_state
           (meetup_event_id, latest_snapshot_id, first_seen_at, last_seen_at, deleted_at)
         SELECT $1, id, now(), now(), CASE WHEN $6 THEN now() END FROM snap`,
        [
          id,
          over.title ?? 'Sample dinner',
          over.status ?? 'ACTIVE',
          inDays,
          JSON.stringify(over.hosts ?? [RAJ]),
          over.deleted ?? false,
        ],
      );
    }

    async function asked(
      eventId: string,
      memberId: string,
      over: { status?: string; note?: string; daysAgo?: number } = {},
    ): Promise<string> {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO cohost_requests
           (meetup_event_id, meetup_member_id, member_name, status, note, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6),
                 now() - make_interval(days => $6)) RETURNING id::text`,
        [
          eventId,
          memberId,
          `Sample ${memberId}`,
          over.status ?? 'pending',
          over.note ?? null,
          over.daysAgo ?? 1,
        ],
      );
      return rows[0].id;
    }

    /** A finished event with who hosted it and who came. */
    async function past(
      id: string,
      daysAgo: number,
      hosts: string[],
      came: string[],
      over: {
        title?: string;
        status?: string;
        deleted?: boolean;
        rsvp?: string;
      } = {},
    ) {
      await pool.query(
        `INSERT INTO meetup_events (event_id, title, date_time, status, host_ids, listed_at, deleted_at)
         VALUES ($1, $2, now() - make_interval(days => $3), $4, $5, now(),
                 CASE WHEN $6 THEN now() END)`,
        [
          id,
          over.title ?? 'Sample walk',
          daysAgo,
          over.status ?? 'PAST',
          hosts,
          over.deleted ?? false,
        ],
      );
      await pool.query(
        `INSERT INTO meetup_event_rsvps (event_id, member_id, status, fetched_at)
         SELECT $1, m, $3, now() FROM unnest($2::text[]) m`,
        [id, came, over.rsvp ?? 'YES'],
      );
    }
    const snapshotDone = () =>
      pool.query(
        `INSERT INTO meetup_snapshot_runs (trigger, kind, started_at, finished_at)
         VALUES ('job', 'full', now(), now())`,
      );

    it('no request at all: no rows, and still the clock and the last event read', async () => {
      const empty = await repo.requests();
      expect(empty.rows).toEqual([]);
      expect(empty.now).toBeInstanceOf(Date);
      expect(empty.eventsReadAt).toBeUndefined();
      await audited('1', 5);
      expect((await repo.requests()).eventsReadAt).toBeInstanceOf(Date);
    });

    it('joins each request to its event: audit first, then the daily snapshot, else none', async () => {
      await audited('1', 5);
      await audited('2', 5, { deleted: true });
      await audited('3', 5, { status: 'CANCELLED' });
      await past('4', 9, ['5252'], []);
      const coming = await asked('1', '701');
      const deleted = await asked('2', '702');
      const cancelled = await asked('3', '703');
      const over = await asked('4', '704');
      const unread = await asked('99', '705', { daysAgo: 0 });
      const { rows, now } = await repo.requests();
      const by = new Map(rows.map((r) => [r.id, r]));
      expect(by.get(coming)?.event).toMatchObject({
        title: 'Sample dinner',
        gone: false,
        counted: true,
      });
      expect(by.get(deleted)?.event?.gone).toBe(true);
      expect(by.get(cancelled)?.event?.gone).toBe(true);
      expect(by.get(over)?.event?.title).toBe('Sample walk');
      expect(by.get(unread)?.event).toBeUndefined();
      const lists = listsOf(rows, now);
      expect(lists.open.map((r) => r.id).sort()).toEqual(
        [coming, unread].sort(),
      );
      expect(lists.closed).toHaveLength(3);
    });

    it('a read that failed is no read, and finds nothing missing', async () => {
      await pool.query(
        `INSERT INTO event_audit_runs (started_at, finished_at, requested_by, outcome)
         VALUES (now() - interval '9 days', now() - interval '9 days', 'job', 'saved'),
                (now(), now(), 'job', 'failed')`,
      );
      await asked('99', '701');
      const { eventsReadAt, now, rows } = await repo.requests();
      const days = (now.getTime() - Number(eventsReadAt)) / 86_400_000;
      expect(Math.round(days)).toBe(9);
      expect(rows[0]).toMatchObject({ event: undefined, missing: false });
    });

    it('an event not found by a later read is missing: its request stops waiting', async () => {
      await asked('qxkfrtyjcjb', '701', { daysAgo: 60 });
      await audited('1', 5);
      const { rows, now } = await repo.requests();
      expect(rows[0]).toMatchObject({ event: undefined, missing: true });
      expect(listsOf(rows, now).open).toEqual([]);
    });

    it('dates an event that came back by its last closing, not the first', async () => {
      // Each: what the reads saw, days ago, then deleted 1 day ago.
      const OFF = { status: 'CANCELLED', title: 'Sample dinner' };
      const NAMED = { status: 'ACTIVE', title: 'CANCELLED: Sample dinner' };
      const ON = { status: 'ACTIVE', title: 'Sample dinner' };
      const seen: Record<string, [number, typeof ON][]> = {
        // Cancelled, brought back, deleted.
        1: [
          [16, ON],
          [15, OFF],
          [14, ON],
        ],
        // The same by its title.
        2: [
          [16, ON],
          [15, NAMED],
          [14, ON],
        ],
        // Never brought back: closed when it was cancelled.
        3: [
          [16, ON],
          [15, OFF],
          [14, OFF],
        ],
        // Cancelled, brought back, cancelled again, then deleted.
        4: [
          [16, ON],
          [15, OFF],
          [14, ON],
          [5, OFF],
        ],
        // Never off before it was deleted.
        5: [[16, ON]],
      };
      for (const [id, reads] of Object.entries(seen)) {
        let before = ON;
        for (const [ago, read] of reads) {
          // eslint-disable-next-line no-await-in-loop -- in order
          await pool.query(
            `WITH run AS (
               INSERT INTO event_audit_runs (started_at, finished_at, requested_by, outcome)
               VALUES (now() - make_interval(days => $2), now() - make_interval(days => $2), 'job', 'saved')
               RETURNING id, started_at),
             snap AS (
               INSERT INTO event_snapshots
                 (run_id, meetup_event_id, taken_at, title, status, start_at, hosts)
               SELECT id, $1, started_at, $3, $4, now() + interval '9 days', $5::jsonb FROM run
               RETURNING id, taken_at),
             change AS (
               INSERT INTO event_changes
                 (run_id, meetup_event_id, detected_at, kind, new_value, title, start_at, hosts)
               SELECT id, $1, started_at, $6::text, $7::jsonb, $3, now(), '[]' FROM run
                WHERE $6::text IS NOT NULL)
             INSERT INTO event_audit_state
               (meetup_event_id, latest_snapshot_id, first_seen_at, last_seen_at, deleted_at)
             SELECT $1, id, taken_at, taken_at, now() - interval '1 day' FROM snap
             ON CONFLICT (meetup_event_id) DO UPDATE SET latest_snapshot_id = EXCLUDED.latest_snapshot_id`,
            [
              id,
              ago,
              read.title,
              read.status,
              JSON.stringify([RAJ]),
              // As diff.ts: coming back from a cancellation leaves no change.
              changeKind(before, read),
              JSON.stringify({ title: read.title, status: read.status }),
            ],
          );
          before = read;
        }
        // eslint-disable-next-line no-await-in-loop -- a fixture
        await asked(id, `70${id}`, { daysAgo: 20 });
      }
      const { rows, now } = await repo.requests();
      expect(
        Object.fromEntries(
          rows.map((r) => [
            r.event?.id,
            Math.round(
              (now.getTime() - closedAt(r, now).getTime()) / 86_400_000,
            ),
          ]),
        ),
      ).toEqual({ 1: 1, 2: 1, 3: 15, 4: 5, 5: 1 });
    });

    it('knows when an event was cancelled, renamed to say so, or deleted', async () => {
      await audited('1', 9, { status: 'CANCELLED' });
      await audited('2', 9, { title: 'CANCELLED: Sample dinner' });
      await audited('3', 9, { deleted: true });
      await audited('4', 9);
      await pool.query(
        `INSERT INTO event_changes
           (run_id, meetup_event_id, detected_at, kind, new_value, title, start_at, hosts)
         SELECT (SELECT max(id) FROM event_audit_runs), c.event, now() - c.ago, c.kind,
                c.new_value::jsonb, 'Sample dinner', now(), '[]'
           FROM (VALUES ('1', interval '2 days', 'cancelled', '{"status":"CANCELLED"}'),
                        ('1', interval '1 day', 'title_changed', '{"title":"Sample"}'),
                        ('2', interval '3 days', 'title_changed', '{"title":"CANCELLED: Sample dinner"}'),
                        ('4', interval '1 day', 'title_changed', '{"title":"Sample dinner"}')
                ) c (event, ago, kind, new_value)`,
      );
      for (const id of ['1', '2', '3', '4']) {
        // eslint-disable-next-line no-await-in-loop -- a fixture
        await asked(id, `70${id}`, { daysAgo: 20 });
      }
      const { rows, now } = await repo.requests();
      const closedDaysAgo = rows
        .filter((r) => r.event?.id !== '4')
        .map((r) => [
          r.event?.id,
          Math.round((now.getTime() - closedAt(r, now).getTime()) / 86_400_000),
        ]);
      expect(closedDaysAgo).toEqual([
        ['3', 0],
        ['2', 3],
        ['1', 2],
      ]);
      expect(rows.find((r) => r.event?.id === '4')?.event?.offAt).toBe(
        undefined,
      );
    });

    it('a deletion only the daily snapshot knows of counts', async () => {
      await past('4', -9, ['5252'], [], { status: 'ACTIVE', deleted: true });
      await asked('4', '701');
      const { rows, now } = await repo.requests();
      expect(rows[0].event?.gone).toBe(true);
      expect(listsOf(rows, now).closed).toHaveLength(1);
    });

    it('a limit keeps the newest and says there are more', async () => {
      await asked('1', '700');
      await asked('1', '701');
      const newer = await asked('1', '702');
      const read = await repo.requests(1);
      expect(read.rows.map((r) => r.id)).toEqual([newer]);
      expect(read.more).toBe(true);
      expect((await repo.requests(2)).more).toBe(true);
      expect((await repo.requests(3)).more).toBe(false);
    });

    it('reads the threads of the requests asked for, and of no other, in one query', async () => {
      await audited('1', 5);
      const id = await asked('1', '701', { note: 'Sample note' });
      const quiet = await asked('1', '702');
      const other = await asked('1', '703', { note: 'Sample other words' });
      await pool.query(
        `INSERT INTO cohost_comments (request_id, author_id, author_name, body)
         VALUES ($1, '5252', 'Sample Raj', 'First'), ($1, '701', 'Sample 701', 'Second'),
                ($2, '5252', 'Sample Raj', 'Sample other words')`,
        [id, other],
      );
      const queries = vi.spyOn(pool, 'query');
      const details = await repo.details([id, quiet]);
      expect(queries).toHaveBeenCalledTimes(1);
      queries.mockRestore();
      expect(details.get(id)).toMatchObject({
        request: {
          meetupMemberId: '701',
          memberName: 'Sample 701',
          note: 'Sample note',
          status: 'pending',
          decisionNote: null,
        },
        comments: [
          { authorId: '5252', authorName: 'Sample Raj', body: 'First' },
          { authorId: '701', authorName: 'Sample 701', body: 'Second' },
        ],
        olderComments: 0,
        answer: undefined,
        hosts: [RAJ],
      });
      expect(details.get(id)?.comments).toEqual(await cohosts.comments(id));
      expect(details.get(quiet)?.comments).toEqual([]);
      expect(JSON.stringify([...details])).not.toContain('other words');
      // The list of every request carries no text at all.
      expect(JSON.stringify(await repo.requests())).not.toMatch(
        /Sample note|First|other words/,
      );
    });

    it('knows who answered and when, as the request page does', async () => {
      const id = await asked('1', '701', { status: 'accepted' });
      await pool.query(
        `UPDATE cohost_requests SET decision_note = 'Yes', decided_by = '5353' WHERE id = $1`,
        [id],
      );
      await pool.query(
        `INSERT INTO cohost_request_events (request_id, status, actor, version, at)
         VALUES ($1, 'pending', '701', 1, now() - interval '3 hours'),
                ($1, 'accepting', '5252', 2, now() - interval '2 hours'),
                ($1, 'accepting', '5353', 3, now() - interval '1 hour')`,
        [id],
      );
      const answer = (await repo.details([id])).get(id)?.answer;
      expect(answer?.by).toBe('5252');
      expect(answer).toEqual(await cohosts.answer(id));
    });

    it('a very long thread: the newest comments, and how many are left out', async () => {
      const id = await asked('1', '701');
      await pool.query(
        `INSERT INTO cohost_comments (request_id, author_id, author_name, body)
         SELECT $1, '5252', 'Sample Raj', 'Message ' || n
           FROM generate_series(1, ${COMMENTS_SHOWN + 5}) n`,
        [id],
      );
      const found = (await repo.details([id])).get(id);
      expect(found?.olderComments).toBe(5);
      expect(found?.comments).toHaveLength(COMMENTS_SHOWN);
      expect(found?.comments[0].body).toBe('Message 6');
      expect(found?.comments.at(-1)?.body).toBe(
        `Message ${COMMENTS_SHOWN + 5}`,
      );
    });

    it('counts the coming events that are open to a co-host', async () => {
      await audited('1', 5);
      await audited('2', 5);
      await audited('3', 1);
      await audited('4', 5, { deleted: true });
      await audited('5', 5);
      await audited('6', 5, { status: 'CANCELLED' });
      await pool.query(
        `INSERT INTO cohost_openings (meetup_event_id, spots, updated_by)
         SELECT unnest(ARRAY['1','2','3','4','6']), 1, '5252'`,
      );
      await asked('2', '701', { status: 'accepted' });
      const { now } = await repo.requests();
      expect(await repo.lookingForCohost(now)).toBe(1);
    });

    it('counting those events reads nothing that anybody wrote', async () => {
      await audited('1', 5);
      const id = await asked('1', '701', { note: 'Sample private note' });
      await pool.query(
        `UPDATE cohost_requests SET decision_note = 'Sample private answer' WHERE id = $1`,
        [id],
      );
      const { now } = await repo.requests();
      const queries = vi.spyOn(pool, 'query');
      await repo.lookingForCohost(now);
      const read = await Promise.all(
        queries.mock.results.map((r) => r.value as Promise<pg.QueryResult>),
      );
      queries.mockRestore();
      const rows = JSON.stringify(read.flatMap((r) => r.rows as unknown[]));
      expect(rows).toContain('"701"');
      expect(rows).not.toContain('Sample private');
    });

    describe('steps', () => {
      const counts = async () => peopleAtSteps((await repo.steps()).groups);

      it('rejects until the snapshot has finished a full pull', async () => {
        await expect(repo.steps()).rejects.toThrow('not ready');
        await snapshotDone();
        await expect(repo.steps()).resolves.toMatchObject({ groups: [] });
      });

      it('places each person once, and leaves out who is past the path', async () => {
        await snapshotDone();
        // 11 came once; 12 three times; 13 too, and passed the quiz; 14 three
        // times long ago. 15 and 16 co-hosted; 17 hosted alone; 18 promoted.
        const regulars = ['12', '13', '15', '16', '17', '18'];
        await past('1', 10, ['90', '15'], ['11', ...regulars]);
        await past('2', 20, ['90', '16'], regulars);
        await past('3', 30, ['17'], regulars);
        await past('4', 40, ['90'], ['11'], { title: 'CANCELLED: Sample' });
        await past('5', 800, ['90'], ['14']);
        await past('6', 810, ['90'], ['14']);
        await past('7', 820, ['90'], ['14']);
        await pool.query(
          `INSERT INTO hosting_quiz_passes (meetup_member_id, quiz_version)
           VALUES ('13', 1), ('13', 2), ('18', 1)`,
        );
        await pool.query(
          `INSERT INTO promoted_hosts (meetup_member_id, active, reason, changed_by)
           VALUES ('18', true, 'Sample', '10000000000000001')`,
        );
        await pool.query(
          `INSERT INTO cohost_feedback
             (meetup_event_id, event_title, event_at, about_member_id, asked_member_id,
              closes_at, answer, answered_at)
           VALUES ('1', 'Sample walk', now(), '15', '90', now() + interval '5 days', NULL, NULL),
                  ('2', 'Sample walk', now(), '16', '90', now() + interval '5 days', NULL, NULL),
                  ('2', 'Sample walk', now(), '16', '91', now() - interval '5 days', 'yes', now())`,
        );
        expect(await counts()).toEqual({
          attend: 1,
          quiz: 1,
          cohost: 1,
          feedback: 1,
          request: 1,
        });
      });
    });

    it('counts only who really came, lately, and is still on the path', async () => {
      await snapshotDone();
      const three = async (
        first: number,
        daysAgo: number,
        came: string[],
        over: Parameters<typeof past>[4] = {},
        hosts: string[] = ['90', '91'],
      ) => {
        for (let i = 0; i < 3; i += 1) {
          // eslint-disable-next-line no-await-in-loop -- a fixture
          await past(String(first + i), daysAgo + i, hosts, came, over);
        }
      };
      const at = async () => peopleAtSteps((await repo.steps()).groups);
      const nobody = { attend: 0, quiz: 0, cohost: 0, feedback: 0, request: 0 };
      // On the waitlist, at deleted events, or more than 12 months ago.
      await three(1, 10, ['21'], { rsvp: 'WAITLIST' });
      await three(11, 10, ['22'], { deleted: true });
      await three(21, 400, ['23']);
      // Hosted 3 events, never alone: past the path.
      await three(31, 20, ['24'], {}, ['24', '91']);
      expect(await at()).toEqual(nobody);
      // 11 months ago; an Open House hosted alone; no longer promoted.
      await three(41, 330, ['31']);
      await three(51, 10, ['32', '33']);
      await past('61', 10, ['32'], [], { title: 'Sample tea [Open House]' });
      await pool.query(
        `INSERT INTO promoted_hosts (meetup_member_id, active, reason, changed_by)
         VALUES ('33', false, 'Sample', '10000000000000001')`,
      );
      expect(await at()).toEqual({ ...nobody, quiz: 3 });
      // An ask that closed with no answer is not waited for.
      await pool.query(
        `INSERT INTO hosting_quiz_passes (meetup_member_id, quiz_version) VALUES ('31', 1)`,
      );
      await pool.query(
        `INSERT INTO cohost_feedback
           (meetup_event_id, event_title, event_at, about_member_id, asked_member_id, closes_at)
         VALUES ('41', 'Sample walk', now(), '31', '90', now() - interval '5 days')`,
      );
      expect(await at()).toEqual({ ...nobody, quiz: 2, request: 1 });
    });

    it('a finished step still counts after the feedback itself was deleted', async () => {
      await snapshotDone();
      const people = ['11', '12', '13', '14', '15'];
      for (const id of ['1', '2', '3']) {
        // eslint-disable-next-line no-await-in-loop -- a fixture
        await past(id, 10 + Number(id), ['90', '91'], people);
      }
      await pool.query(
        `INSERT INTO hosting_quiz_passes (meetup_member_id, quiz_version)
         SELECT unnest($1::text[]), 1`,
        [people],
      );
      // 'cohost' is about to be allowed: co-hosted, and no host answered.
      await pool.query(
        `ALTER TABLE cohost_steps_done DROP CONSTRAINT IF EXISTS cohost_steps_done_step_check`,
      );
      // 11 answered about; 12 co-hosted, no answer; 13 both; 14 co-hosted
      // before and asked about again now; 15 never co-hosted.
      await pool.query(
        `INSERT INTO cohost_steps_done (member_id, step)
         VALUES ('11', 'feedback'), ('12', 'cohost'), ('13', 'cohost'),
                ('13', 'feedback'), ('14', 'cohost'), ('99', 'feedback')`,
      );
      await pool.query(
        `INSERT INTO cohost_feedback
           (meetup_event_id, event_title, event_at, about_member_id, asked_member_id, closes_at)
         VALUES ('1', 'Sample walk', now(), '13', '90', now() + interval '5 days'),
                ('1', 'Sample walk', now(), '14', '90', now() + interval '5 days')`,
      );
      const { groups } = await repo.steps();
      expect(
        Object.fromEntries(groups.map((g) => [g.feedback, g.people])),
      ).toEqual({ done: 2, passed: 1, waiting: 1, none: 1 });
      expect(peopleAtSteps(groups)).toEqual({
        attend: 0,
        quiz: 0,
        cohost: 1,
        feedback: 1,
        request: 3,
      });
    });

    it('asks the same number of queries for a few requests and for hundreds', async () => {
      await snapshotDone();
      const queries = vi.spyOn(pool, 'query');
      const load = async () => {
        queries.mockClear();
        const { rows, now } = await repo.requests();
        const { open } = listsOf(rows, now);
        await repo.details(open.slice(0, 25).map((r) => r.id));
        await repo.steps();
        return { queries: queries.mock.calls.length, open: open.length };
      };
      await audited('1', 9);
      await asked('1', '701');
      expect(await load()).toEqual({ queries: 3, open: 1 });
      for (let i = 2; i <= 40; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- a fixture
        await audited(String(i), i < 10 ? -i : i);
      }
      await pool.query(
        `INSERT INTO cohost_requests (meetup_event_id, meetup_member_id, member_name, note)
         SELECT (1 + n % 40)::text, (10000 + n)::text, 'Sample ' || n, 'Sample note'
           FROM generate_series(1, 600) n`,
      );
      const many = await load();
      expect(many.queries).toBe(3);
      expect(many.open).toBeGreaterThan(400);
      queries.mockRestore();
    });
  },
);
