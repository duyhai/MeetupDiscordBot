import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import Configuration from '../../src/configuration.js';
import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import {
  ensureNewMemberSchema,
  PostgresNewMemberRepository,
  purgeLeftoverNewMembers,
} from '../../src/lib/repositories/postgresNewMemberRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const TODAY = '2026-10-05';
const people = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    memberId: String(from + i),
    name: `Sample ${from + i}`,
  }));

(POSTGRES_AVAILABLE ? describe : describe.skip)('new members', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresNewMemberRepository;

  beforeAll(async () => {
    schema = await useIsolatedSchema('newmembers');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    await ensureBanSchema(pool);
    // Two processes starting together, then a third over what they made.
    await Promise.all([
      ensureNewMemberSchema(pool),
      ensureNewMemberSchema(pool),
    ]);
    await ensureNewMemberSchema(pool);
    repo = new PostgresNewMemberRepository(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE member_new_sightings, member_new_sighting_runs');
  });

  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  it('keeps people with the day, newest first, and keeps their first day', async () => {
    expect(await repo.recordRun('2026-10-04', people(1, 2), 200)).toEqual({
      stored: 2,
      skipped: 0,
    });
    // 2 again (a baseline that did not store), and 3.
    expect(await repo.recordRun(TODAY, people(2, 2), 200)).toEqual({
      stored: 1,
      skipped: 0,
    });
    expect(await repo.sightingsSince('2026-09-05')).toEqual([
      {
        id: expect.any(Number) as number,
        memberId: '3',
        name: 'Sample 3',
        firstSeenOn: TODAY,
      },
      {
        id: expect.any(Number) as number,
        memberId: '2',
        name: 'Sample 2',
        firstSeenOn: '2026-10-04',
      },
      {
        id: expect.any(Number) as number,
        memberId: '1',
        name: 'Sample 1',
        firstSeenOn: '2026-10-04',
      },
    ]);
    expect(await repo.runsSince('2026-09-05')).toEqual([
      { day: '2026-10-04', stored: 2, skipped: 0 },
      { day: TODAY, stored: 1, skipped: 0 },
    ]);
    expect(await repo.sightingsSince(TODAY)).toHaveLength(1);
    // A picture is asked for by row number: never the Meetup id.
    const [three, , one] = await repo.sightingsSince('2026-09-05');
    expect(await repo.listedMemberId(three.id, TODAY)).toBe('3');
    expect(await repo.listedMemberId(one.id, '2026-10-04')).toBe('1');
    expect(await repo.listedMemberId(one.id, TODAY)).toBeUndefined();
    expect(await repo.listedMemberId(2147483647, '2026-09-05')).toBeUndefined();
  });

  it('keeps 200 at once, and nobody of 201', async () => {
    expect(await repo.recordRun('2026-10-04', people(1, 200), 200)).toEqual({
      stored: 200,
      skipped: 0,
    });
    expect(await repo.recordRun(TODAY, people(1000, 201), 200)).toEqual({
      stored: 0,
      skipped: 201,
    });
    expect(await repo.sightingsSince(TODAY)).toEqual([]);
    expect(await repo.claimPost(TODAY)).toBeUndefined();
    // The rest of that backfill, in a second run of the same day.
    expect(await repo.recordRun(TODAY, people(2000, 5), 200)).toEqual({
      stored: 0,
      skipped: 201,
    });
    expect(await repo.sightingsSince(TODAY)).toEqual([]);
    // The next day is a normal one.
    expect(
      (await repo.recordRun('2026-10-06', people(3000, 1), 200)).stored,
    ).toBe(1);
  });

  it('gives out one post a day, to one of two callers, and only when someone is new', async () => {
    await repo.recordRun('2026-10-04', [], 200);
    expect(await repo.claimPost('2026-10-04')).toBeUndefined();
    expect(await repo.claimPost(TODAY)).toBeUndefined();
    await repo.recordRun(TODAY, people(1, 3), 200);
    const claims = await Promise.all([
      repo.claimPost(TODAY),
      repo.claimPost(TODAY),
    ]);
    expect(claims.filter((c) => c !== undefined)).toEqual([3]);
    // More people later the same day still make no second post.
    await repo.recordRun(TODAY, people(10, 1), 200);
    expect(await repo.claimPost(TODAY)).toBeUndefined();
    await repo.releasePost(TODAY);
    expect(await repo.claimPost(TODAY)).toBe(4);
  });

  it('gives out no post for a day that kept people and then had too many', async () => {
    await repo.recordRun(TODAY, people(1, 5), 200);
    await repo.recordRun(TODAY, people(1000, 201), 200);
    expect(await repo.claimPost(TODAY)).toBeUndefined();
  });

  it('deletes old rows with the flag Off, and makes no table to do it', async () => {
    await repo.recordRun('2026-09-04', people(1, 1), 200);
    await repo.recordRun('2026-09-05', people(2, 1), 200);
    await purgeLeftoverNewMembers('2026-09-05', async () => pool);
    expect(await repo.sightingsSince('2026-01-01')).toHaveLength(1);
    expect(await repo.runsSince('2026-01-01')).toHaveLength(1);

    const before = process.env.DATABASE_URL;
    const bare = await useIsolatedSchema('newmembersoff');
    const barePool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
    });
    try {
      await purgeLeftoverNewMembers('2026-09-05', async () => barePool);
      const made = await barePool.query(
        `SELECT 1 FROM information_schema.tables
          WHERE table_schema = current_schema()`,
      );
      expect(made.rows).toEqual([]);
    } finally {
      await barePool.end();
      await bare.drop();
      process.env.DATABASE_URL = before;
    }
  });

  it('deletes people and runs from before a day, and keeps that day', async () => {
    await repo.recordRun('2026-09-04', people(1, 1), 200);
    await repo.recordRun('2026-09-05', people(2, 1), 200);
    expect(await repo.purgeBefore('2026-09-05')).toBe(1);
    expect(await repo.sightingsSince('2026-01-01')).toHaveLength(1);
    expect(await repo.runsSince('2026-01-01')).toHaveLength(1);
  });

  it('skips a bad id, strips a NUL and shortens a very long name', async () => {
    await repo.recordRun(
      TODAY,
      [
        { memberId: 'x', name: 'Bad' },
        { memberId: '5', name: `a\u0000${'é'.repeat(900)}` },
      ],
      200,
    );
    const [only, ...others] = await repo.sightingsSince(TODAY);
    expect(others).toEqual([]);
    expect(only.name).toHaveLength(500);
  });

  it('reads active bans only', async () => {
    const bans = new PostgresBanRepository(pool);
    const record = async (memberId: string) => {
      const made = await bans.record({
        memberId,
        memberName: `Sample ${memberId}`,
        bannedOn: null,
        notes: '',
        recordedBy: '123456789012345678',
      });
      if (!made.ok) throw new Error('refused');
      return made.ban.id;
    };
    const kept = await record('801');
    const lifted = await record('802');
    await bans.lift(lifted, '123456789012345678', 'made up');
    expect(await repo.activeBans([kept, lifted])).toEqual([
      { id: kept, memberId: '801', memberName: 'Sample 801', hasPhoto: false },
    ]);
    expect(await repo.activeBans([])).toEqual([]);
  });

  it('knows who has a baseline, their name and whether a picture is stored', async () => {
    const identity = await PostgresIdentityRepository.instance();
    const scopeId = Configuration.meetup.groupId;
    const base = { scopeId, username: null, photoId: 'p' };
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    await identity.putMeetupSnapshot(
      { ...base, meetupMemberId: '71', name: 'Sample One' },
      { photoThumb: photo },
    );
    await identity.putMeetupSnapshot({
      ...base,
      meetupMemberId: '72',
      name: 'Sample Two',
    });
    expect(await identity.knownMeetupIds(scopeId, ['71', '72', '73'])).toEqual(
      new Set(['71', '72']),
    );
    expect(await identity.knownMeetupIds('other', ['71'])).toEqual(new Set());
    expect(await identity.listMeetupMembers(['71', '72', '73'])).toEqual(
      new Map([
        ['71', { name: 'Sample One', hasPhoto: true }],
        ['72', { name: 'Sample Two', hasPhoto: false }],
      ]),
    );
    expect(await identity.getMeetupPhoto('71')).toEqual(photo);
    expect(await identity.getMeetupPhoto('72')).toBeUndefined();
    expect(await identity.getMeetupPhoto('73')).toBeUndefined();
  });
});
