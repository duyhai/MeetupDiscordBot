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
  listsOf,
  peopleAtSteps,
} from '../../src/lib/hostingPath/cohostOverview.js';
import { ensureDashboardSchema } from '../../src/lib/repositories/dashboardPool.js';
import { PostgresCohostOverviewRepository } from '../../src/lib/repositories/postgresCohostOverviewRepository.js';
import { ensureCohostSchema } from '../../src/lib/repositories/postgresCohostRepository.js';
import { ensureEventAuditSchema } from '../../src/lib/repositories/postgresEventAuditRepository.js';
import { ensureEventRequestSchema } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { ensureFeedbackSchema } from '../../src/lib/repositories/postgresFeedbackRepository.js';
import { ensureHostingPathSchema } from '../../src/lib/repositories/postgresHostingPathRepository.js';
import { ensurePromotedHostSchema } from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const RAJ = { id: '5252', name: 'Sample Raj' };

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'PostgresCohostOverviewRepository',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresCohostOverviewRepository;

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
    });

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE cohost_openings, cohost_comments, cohost_request_events,
                  cohost_requests, cohost_feedback, hosting_quiz_passes,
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
      over: { title?: string; status?: string } = {},
    ) {
      await pool.query(
        `INSERT INTO meetup_events (event_id, title, date_time, status, host_ids, listed_at)
         VALUES ($1, $2, now() - make_interval(days => $3), $4, $5, now())`,
        [
          id,
          over.title ?? 'Sample walk',
          daysAgo,
          over.status ?? 'PAST',
          hosts,
        ],
      );
      await pool.query(
        `INSERT INTO meetup_event_rsvps (event_id, member_id, status, fetched_at)
         SELECT $1, m, 'YES', now() FROM unnest($2::text[]) m`,
        [id, came],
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
      const unread = await asked('99', '705');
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

    it('a limit keeps the newest and says there are more', async () => {
      await asked('1', '701');
      const newer = await asked('1', '702');
      const read = await repo.requests(1);
      expect(read.rows.map((r) => r.id)).toEqual([newer]);
      expect(read.more).toBe(true);
      expect((await repo.requests(2)).more).toBe(false);
    });

    it('counts messages without handing out a word of them', async () => {
      await audited('1', 5);
      const id = await asked('1', '701', { note: 'Sample private words' });
      await pool.query(
        `INSERT INTO cohost_comments (request_id, author_id, author_name, body)
         VALUES ($1, '5252', 'Sample Raj', 'Sample private reply')`,
        [id],
      );
      const read = [
        await repo.requests(),
        [...(await repo.details([id])).entries()],
      ];
      expect((await repo.details([id])).get(id)).toEqual({
        memberId: '701',
        memberName: 'Sample 701',
        messages: 2,
        hosts: [RAJ],
      });
      expect(JSON.stringify(read)).not.toContain('private');
    });

    it('counts the coming events that are open to a co-host', async () => {
      await audited('1', 5);
      await audited('2', 5);
      await audited('3', 1);
      await audited('4', 5, { deleted: true });
      await audited('5', 5);
      await pool.query(
        `INSERT INTO cohost_openings (meetup_event_id, spots, updated_by)
         SELECT unnest(ARRAY['1','2','3','4']), 1, '5252'`,
      );
      await asked('2', '701', { status: 'accepted' });
      const { now } = await repo.requests();
      expect(await repo.lookingForCohost(now)).toBe(1);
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
