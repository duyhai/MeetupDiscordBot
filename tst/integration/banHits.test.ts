import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping ban hit integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

const STAFF = '123456789012345678';

(POSTGRES_AVAILABLE ? describe : describe.skip)('ban hits', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresBanRepository;

  async function recordTestBan(memberId: string): Promise<number> {
    const outcome = await repo.record({
      memberId,
      memberName: 'Test Person',
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban.id;
  }

  beforeAll(async () => {
    schema = await useIsolatedSchema('banhits');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    await ensureBanSchema(pool);
  });

  beforeEach(async () => {
    repo = new PostgresBanRepository(pool);
    await repo.deleteAllForTest();
  });

  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  it('claims a hit the first time only', async () => {
    const banId = await recordTestBan('1001');
    const key = { banId, source: 'roster', subjectKey: 'm:1001' } as const;
    expect(await repo.claimHit(key)).toBe(true);
    expect(await repo.claimHit(key)).toBe(false);
    expect(await repo.claimHit(key)).toBe(false);
  });

  it('claims once when two runs race', async () => {
    const banId = await recordTestBan('1001');
    const key = { banId, source: 'roster', subjectKey: 'm:1001' } as const;
    const both = await Promise.all([repo.claimHit(key), repo.claimHit(key)]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('treats another source, subject or event as a new hit', async () => {
    const banId = await recordTestBan('1001');
    expect(
      await repo.claimHit({ banId, source: 'roster', subjectKey: 'm:1001' }),
    ).toBe(true);
    expect(
      await repo.claimHit({ banId, source: 'verify', subjectKey: 'm:1001' }),
    ).toBe(true);
    expect(
      await repo.claimHit({ banId, source: 'roster', subjectKey: 'm:1002' }),
    ).toBe(true);
    expect(
      await repo.claimHit({
        banId,
        source: 'rsvp',
        subjectKey: 'm:1001:e:501',
      }),
    ).toBe(true);
    expect(
      await repo.claimHit({
        banId,
        source: 'rsvp',
        subjectKey: 'm:1001:e:502',
      }),
    ).toBe(true);
    expect(
      await repo.claimHit({
        banId,
        source: 'rsvp',
        subjectKey: 'm:1001:e:501',
      }),
    ).toBe(false);
  });

  it('a new ban row for the same member claims again', async () => {
    const first = await recordTestBan('1001');
    expect(
      await repo.claimHit({
        banId: first,
        source: 'roster',
        subjectKey: 'm:1001',
      }),
    ).toBe(true);
    await repo.lift(first, STAFF, 'test lift');
    const second = await recordTestBan('1001');
    expect(second).not.toBe(first);
    expect(
      await repo.claimHit({
        banId: second,
        source: 'roster',
        subjectKey: 'm:1001',
      }),
    ).toBe(true);
  });

  it('refuses a malformed key without storing it', async () => {
    const banId = await recordTestBan('1001');
    await expect(
      repo.claimHit({ banId, source: 'roster', subjectKey: 'Test Person' }),
    ).rejects.toThrow(RangeError);
    await expect(
      repo.claimHit({
        banId,
        source: 'nope' as 'roster',
        subjectKey: 'm:1001',
      }),
    ).rejects.toThrow(RangeError);
    const stored = await pool.query('SELECT 1 FROM member_ban_hits');
    expect(stored.rowCount).toBe(0);
  });
});
