import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BanHitClaim, banHitId } from '../../src/lib/bans/types.js';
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

  const hit = (
    banId: number,
    source: BanHitClaim['source'] = 'roster',
    subjectKey = 'm:1001',
  ): BanHitClaim => ({ banId, source, subjectKey, reason: 'meetup-id' });

  /** Ages a claim past the lease, as if its holder had died mid-post. */
  async function expireClaims(): Promise<void> {
    await pool.query(
      `UPDATE member_ban_hits SET claimed_at = now() - interval '1 day'`,
    );
  }

  it('claims a hit the first time only', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toBe(true);
    expect(await repo.claimHit(hit(banId))).toBe(false);
    await repo.markHitPosted(hit(banId));
    expect(await repo.claimHit(hit(banId))).toBe(false);
  });

  it('claims once when two runs race', async () => {
    const banId = await recordTestBan('1001');
    const both = await Promise.all([
      repo.claimHit(hit(banId)),
      repo.claimHit(hit(banId)),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('a released claim can be taken again at once, by one caller', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toBe(true);
    await repo.releaseHit(hit(banId));
    const both = await Promise.all([
      repo.claimHit(hit(banId)),
      repo.claimHit(hit(banId)),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('a claim never posted can be taken again once its lease is over', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toBe(true);
    expect(await repo.claimHit(hit(banId))).toBe(false); // still held
    await expireClaims();
    expect(await repo.claimHit(hit(banId))).toBe(true);
    expect(await repo.claimHit(hit(banId))).toBe(false); // held again
  });

  it('a posted hit is never claimed again, released or not', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toBe(true);
    await repo.markHitPosted(hit(banId));
    await repo.releaseHit(hit(banId));
    await expireClaims();
    expect(await repo.claimHit(hit(banId))).toBe(false);
  });

  it('lists what was claimed and never posted, for active bans only', async () => {
    const first = await recordTestBan('1001');
    const second = await recordTestBan('1002');
    const lifted = await recordTestBan('1003');
    await repo.claimHit({
      banId: first,
      source: 'verify',
      subjectKey: `d:${STAFF}`,
      reason: 'meetup-id',
      otherId: '1001',
    });
    await repo.claimHit(hit(second, 'roster', 'm:1002'));
    await repo.markHitPosted(hit(second, 'roster', 'm:1002'));
    await repo.claimHit(hit(second, 'rsvp', 'm:1002:e:501'));
    await repo.claimHit(hit(lifted, 'roster', 'm:1003'));
    await repo.lift(lifted, STAFF, 'test lift');

    // Held by a live claim: not offered yet.
    expect(await repo.unpostedHits(10)).toEqual([]);
    await expireClaims();
    expect(await repo.unpostedHits(10)).toEqual([
      {
        banId: first,
        source: 'verify',
        subjectKey: `d:${STAFF}`,
        reason: 'meetup-id',
        otherId: '1001',
      },
      {
        banId: second,
        source: 'rsvp',
        subjectKey: 'm:1002:e:501',
        reason: 'meetup-id',
      },
    ]);
    expect(await repo.unpostedHits(1)).toHaveLength(1);
  });

  it('says which of some hits were already posted', async () => {
    const banId = await recordTestBan('1001');
    await repo.claimHit(hit(banId, 'roster', 'm:1001'));
    await repo.markHitPosted(hit(banId, 'roster', 'm:1001'));
    await repo.claimHit(hit(banId, 'verify', 'm:1001')); // claimed, not posted
    const posted = await repo.postedHits([
      hit(banId, 'roster', 'm:1001'),
      hit(banId, 'verify', 'm:1001'),
      hit(banId, 'pending', 'm:1001'),
    ]);
    expect(posted).toEqual([hit(banId, 'roster', 'm:1001')].map(banHitId));
    expect(await repo.postedHits([])).toEqual([]);
  });

  it('treats another source, subject or event as a new hit', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId, 'roster', 'm:1001'))).toBe(true);
    expect(await repo.claimHit(hit(banId, 'verify', 'm:1001'))).toBe(true);
    expect(await repo.claimHit(hit(banId, 'roster', 'm:1002'))).toBe(true);
    expect(await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:501'))).toBe(true);
    expect(await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:502'))).toBe(true);
    expect(await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:501'))).toBe(false);
  });

  it('a new ban row for the same member claims again', async () => {
    const first = await recordTestBan('1001');
    expect(await repo.claimHit(hit(first))).toBe(true);
    await repo.lift(first, STAFF, 'test lift');
    const second = await recordTestBan('1001');
    expect(second).not.toBe(first);
    expect(await repo.claimHit(hit(second))).toBe(true);
  });

  it('refuses a malformed hit without storing it', async () => {
    const banId = await recordTestBan('1001');
    await expect(
      repo.claimHit(hit(banId, 'roster', 'Test Person')),
    ).rejects.toThrow(RangeError);
    await expect(repo.claimHit(hit(banId, 'nope' as 'roster'))).rejects.toThrow(
      RangeError,
    );
    await expect(
      repo.claimHit({ ...hit(banId), reason: 'photo' as 'name' }),
    ).rejects.toThrow(RangeError);
    await expect(
      repo.claimHit({ ...hit(banId), otherId: 'Test Person' }),
    ).rejects.toThrow(RangeError);
    await expect(
      repo.postedHits([hit(banId, 'roster', 'Test Person')]),
    ).rejects.toThrow(RangeError);
    const stored = await pool.query('SELECT 1 FROM member_ban_hits');
    expect(stored.rowCount).toBe(0);
  });
});
