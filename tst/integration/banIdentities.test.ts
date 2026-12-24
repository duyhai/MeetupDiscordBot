import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BAN_IDENTITIES_MAX, BanRow } from '../../src/lib/bans/types.js';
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
    'Skipping ban identity integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

const STAFF = '123456789012345678';
const DISCORD = '111111111111111111';

(POSTGRES_AVAILABLE ? describe : describe.skip)('ban identities', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresBanRepository;

  async function recordTestBan(input: {
    memberId: string;
    memberName: string;
  }): Promise<BanRow> {
    const outcome = await repo.record({
      ...input,
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban;
  }

  beforeAll(async () => {
    schema = await useIsolatedSchema('banids');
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

  it('watchList is empty when there are no bans', async () => {
    expect(await repo.watchList()).toEqual([]);
    expect(await repo.identitiesOf([])).toEqual(new Map());
  });

  it('watchList merges the primary id and name with added identities', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    await repo.addIdentity(ban.id, 'discord', DISCORD, STAFF);
    await repo.addIdentity(ban.id, 'name', 'T. Person', STAFF);
    expect(await repo.watchList()).toEqual([
      {
        banId: ban.id,
        meetupIds: ['1001', '1002'],
        discordIds: [DISCORD],
        names: ['Test Person', 'T. Person'],
      },
    ]);
  });

  it('watchList lists a ban with no name and no identities', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: '' });
    expect(await repo.watchList()).toEqual([
      { banId: ban.id, meetupIds: ['1001'], discordIds: [], names: [] },
    ]);
  });

  it('leaves lifted bans out of watchList', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    await repo.lift(ban.id, STAFF, 'test lift');
    expect(await repo.watchList()).toEqual([]);
  });

  it('returns the stored identity and lists it by ban', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    const added = await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    expect(added).toMatchObject({
      ok: true,
      identity: {
        banId: ban.id,
        kind: 'meetup',
        value: '1002',
        addedBy: STAFF,
      },
    });
    const byBan = await repo.identitiesOf([ban.id, 999_999]);
    expect([...byBan.keys()]).toEqual([ban.id]);
    expect(byBan.get(ban.id)?.map((i) => i.value)).toEqual(['1002']);
  });

  it('refuses a duplicate identity', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    expect(await repo.addIdentity(ban.id, 'meetup', '1002', STAFF)).toEqual({
      ok: false,
      reason: 'duplicate',
    });
  });

  it("refuses the ban's own member id as an extra identity", async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    expect(await repo.addIdentity(ban.id, 'meetup', '1001', STAFF)).toEqual({
      ok: false,
      reason: 'duplicate',
    });
  });

  it(`refuses identity ${BAN_IDENTITIES_MAX + 1} on one ban, also when two arrive together`, async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    for (let i = 0; i < BAN_IDENTITIES_MAX - 1; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await repo.addIdentity(ban.id, 'meetup', String(2000 + i), STAFF);
    }
    const together = await Promise.all([
      repo.addIdentity(ban.id, 'meetup', '3001', STAFF),
      repo.addIdentity(ban.id, 'meetup', '3002', STAFF),
    ]);
    expect(together.filter((r) => r.ok)).toHaveLength(1);
    expect(together.find((r) => !r.ok)).toEqual({
      ok: false,
      reason: 'too-many',
    });
    expect(await repo.addIdentity(ban.id, 'name', 'Other Name', STAFF)).toEqual(
      { ok: false, reason: 'too-many' },
    );
  });

  it('refuses an identity on a lifted or unknown ban', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.lift(ban.id, STAFF, 'test lift');
    const refused = { ok: false, reason: 'not-active' };
    expect(await repo.addIdentity(ban.id, 'meetup', '1002', STAFF)).toEqual(
      refused,
    );
    expect(await repo.addIdentity(999_999, 'meetup', '1002', STAFF)).toEqual(
      refused,
    );
  });

  it('throws on a value that does not fit its kind, and stores nothing', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await expect(
      repo.addIdentity(ban.id, 'meetup', 'not-a-number', STAFF),
    ).rejects.toThrow(RangeError);
    await expect(
      repo.addIdentity(ban.id, 'discord', '123', STAFF),
    ).rejects.toThrow(RangeError);
    for (const blank of [
      ' ',
      '\t\n ',
      '\u00a0',
      'Test\u0000Person',
      '\u0000',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(
        repo.addIdentity(ban.id, 'name', blank, STAFF),
      ).rejects.toThrow(RangeError);
    }
    await expect(repo.addIdentity(ban.id, 'name', '', STAFF)).rejects.toThrow(
      RangeError,
    );
    expect(await repo.identitiesOf([ban.id])).toEqual(new Map());
  });

  it('removes an identity once', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    const added = await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    if (!added.ok) throw new Error('not added');
    expect(await repo.removeIdentity(added.identity.id)).toBe(true);
    expect(await repo.removeIdentity(added.identity.id)).toBe(false);
    expect(await repo.watchList()).toEqual([
      {
        banId: ban.id,
        meetupIds: ['1001'],
        discordIds: [],
        names: ['Test Person'],
      },
    ]);
  });

  it('ensureBanSchema is safe to run twice and keeps the rows', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    await ensureBanSchema(pool);
    await ensureBanSchema(pool);
    expect((await repo.watchList())[0].meetupIds).toEqual(['1001', '1002']);
  });
});
