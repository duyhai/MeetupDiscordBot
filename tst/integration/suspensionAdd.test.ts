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

import { recordCsvRows } from '../../src/lib/helpers/recordSuspensions.js';
import { parseSuspensionCsv } from '../../src/lib/helpers/suspensionCsv.js';
import { MEMBER_LOCK_CLASS } from '../../src/lib/repositories/dashboardPool.js';
import {
  PostgresBanRepository,
  ensureBanSchema,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import {
  AddSuspensionDeps,
  AddSuspensionInput,
  recordSuspensionFromForm,
  reviewSuspension,
} from '../../src/lib/suspensions/add.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The dashboard's Add suspension against Postgres: the same row as the CSV
// import, and the overlap refusal under the member lock.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const LEAD = '123456789012345678';
const NOW = new Date('2026-12-14T18:00:00Z');

/** The comparable columns of a live record, as SELECT * reads them. */
const COLUMNS = `member_id, member_name, suspended_at, duration_days, notes,
  voided_at, voided_by, void_reason, date_estimated`;

/** Re-runs `check` every 20 ms until it is true; false after `timeoutMs`. */
async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs = 5000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

(POSTGRES_AVAILABLE ? describe : describe.skip)(
  'Add suspension against Postgres',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let repo: PostgresSuspensionRepository;
    let deps: AddSuspensionDeps;

    const form = (
      overrides: Partial<AddSuspensionInput> = {},
    ): AddSuspensionInput => ({
      actor: LEAD,
      leadershipConfirmed: true,
      memberId: '100',
      durationDays: '30',
      suspendedOn: '2026-12-01',
      notes: 'Shared a private event link',
      ...overrides,
    });

    const rowsOf = async (memberId: string) =>
      (
        await pool.query<Record<string, unknown>>(
          `SELECT ${COLUMNS} FROM suspension_records WHERE member_id = $1 ORDER BY id`,
          [memberId],
        )
      ).rows;

    beforeAll(async () => {
      schema = await useIsolatedSchema('suspension_add');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 4,
      });
      await ensureBanSchema(pool);
      repo = await PostgresSuspensionRepository.instance();
      deps = {
        now: () => NOW,
        repository: async () => repo,
        bans: () => PostgresBanRepository.instance(),
        moderationLog: vi.fn().mockResolvedValue(true),
        meetupMemberName: async () => 'Alice',
      };
    });

    beforeEach(async () => {
      await repo.deleteAllForTest();
      await pool.query('DELETE FROM member_bans');
    });

    afterAll(async () => {
      await (repo as unknown as { pool: pg.Pool } | undefined)?.pool.end();
      await pool?.end();
      await schema?.drop();
    });

    it('writes exactly the row the CSV import writes', async () => {
      expect((await recordSuspensionFromForm(deps, form())).code).toBe(
        'recorded',
      );
      await recordCsvRows(
        repo,
        parseSuspensionCsv(
          'member_id,member_name,duration_days,suspended_at,notes\n' +
            '200,Alice,30,2026-12-01,Shared a private event link\n',
        ),
        new Map([['200', 'Alice']]),
      );
      const [fromForm] = await rowsOf('100');
      const [fromCsv] = await rowsOf('200');
      expect({ ...fromForm, member_id: '200' }).toEqual(fromCsv);
      expect(fromForm).toMatchObject({
        member_name: 'Alice',
        duration_days: 30,
        notes: 'Shared a private event link',
        voided_at: null,
        date_estimated: false,
      });
      expect(fromForm.suspended_at).toEqual(new Date('2026-12-01T00:00:00Z'));
      // And it is listed and counted as one: the page's active tab.
      const page = await repo.listPage({
        state: 'active',
        today: '2026-12-14',
        offset: 0,
        limit: 50,
      });
      expect(page.map((r) => r.memberId).sort()).toEqual(['100', '200']);
    });

    it('refuses a live suspension covering the date, and a later one the days run into', async () => {
      await recordSuspensionFromForm(deps, form({ suspendedOn: '2026-11-01' }));
      expect(
        await recordSuspensionFromForm(
          deps,
          form({ suspendedOn: '2026-11-10', notes: 'again' }),
        ),
      ).toEqual({ code: 'already-suspended' });
      expect(
        await recordSuspensionFromForm(
          deps,
          form({ suspendedOn: '2026-10-15', notes: 'earlier' }),
        ),
      ).toEqual({ code: 'overlaps' });
      expect(await rowsOf('100')).toHaveLength(1);
      // A day after the last suspended day is free.
      expect(
        (
          await recordSuspensionFromForm(
            deps,
            form({ suspendedOn: '2026-12-01', notes: 'next' }),
          )
        ).code,
      ).toBe('recorded');
    });

    it('a voided record does not block', async () => {
      const { inserted } = await repo.insertMany([
        {
          memberId: '100',
          memberName: null,
          suspendedAt: new Date('2026-12-01T00:00:00Z'),
          durationDays: 30,
          notes: null,
        },
      ]);
      await repo.void(inserted[0].id, LEAD, 'mistake');
      expect((await recordSuspensionFromForm(deps, form())).code).toBe(
        'recorded',
      );
    });

    it('the CSV import keeps its own rules (overlaps are not refused there)', async () => {
      await recordSuspensionFromForm(deps, form());
      const outcome = await recordCsvRows(
        repo,
        parseSuspensionCsv(
          'member_id,member_name,duration_days,suspended_at,notes\n' +
            '100,Alice,30,2026-12-10,overlapping backfill\n',
        ),
        new Map([['100', 'Alice']]),
      );
      expect(outcome.recorded).toHaveLength(1);
      expect(outcome.overlapping).toEqual([]);
    });

    it('refuses an actively banned member; the review says so', async () => {
      await pool.query(
        'INSERT INTO member_bans (member_id, recorded_by) VALUES ($1, $2)',
        ['100', LEAD],
      );
      const review = await reviewSuspension(deps, form());
      expect('review' in review && review.review.banned).toBe(true);
      expect(await recordSuspensionFromForm(deps, form())).toEqual({
        code: 'banned',
      });
      expect(await rowsOf('100')).toEqual([]);
    });

    it('the review counts earlier live suspensions and finds the covering one', async () => {
      await recordSuspensionFromForm(deps, form({ suspendedOn: '2026-01-01' }));
      await recordSuspensionFromForm(deps, form({ suspendedOn: '2026-12-01' }));
      const review = await reviewSuspension(
        deps,
        form({ suspendedOn: '2026-12-14' }),
      );
      expect(review.code).toBe('review');
      if (!('review' in review)) return;
      expect(review.review.priorCount).toBe(2);
      expect(review.review.expectedDays).toBe(120);
      expect(review.review.conflict).toMatchObject({
        from: '2026-12-01',
        through: '2026-12-30',
        covers: true,
      });
    });

    it('waits on the member lock, then sees a record committed by the lock holder', async () => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          "SELECT pg_advisory_xact_lock($1, hashtext('suspension:' || $2))",
          [MEMBER_LOCK_CLASS, '100'],
        );
        const adding = recordSuspensionFromForm(deps, form());
        const waiting = await pollUntil(
          async () =>
            (
              await pool.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM pg_locks l
                   JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE l.locktype = 'advisory' AND NOT l.granted
                    AND a.datname = current_database() AND l.pid <> pg_backend_pid()
                    AND l.classid = $1::int::oid
                    AND l.objid = hashtext('suspension:' || $2)::oid
                    AND l.objsubid = 2`,
                [MEMBER_LOCK_CLASS, '100'],
              )
            ).rows[0].n > 0,
        );
        expect(waiting).toBe(true);
        // Another writer (the workspace, the CSV) records an overlapping
        // suspension under the same lock meanwhile.
        await holder.query(
          `INSERT INTO suspension_records (member_id, suspended_at, duration_days)
           VALUES ('100', '2026-11-20T00:00:00Z', 30)`,
        );
        await holder.query('COMMIT');
        expect(await adding).toEqual({ code: 'already-suspended' });
        expect(await rowsOf('100')).toHaveLength(1);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
    });
  },
);
