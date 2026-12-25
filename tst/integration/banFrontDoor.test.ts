import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const STAFF = '123456789012345678';
const DISCORD = '111111111111111111';

(POSTGRES_AVAILABLE ? describe : describe.skip)('isBanned', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let repo: PostgresBanRepository;

  const ban = async (memberId: string, memberName = 'Test Person') => {
    const outcome = await repo.record({
      memberId,
      memberName,
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban.id;
  };
  const meetup = (...meetupIds: string[]) =>
    repo.isBanned({ meetupIds, discordIds: [] });
  const discord = (...discordIds: string[]) =>
    repo.isBanned({ meetupIds: [], discordIds });

  beforeAll(async () => {
    schema = await useIsolatedSchema('banfront');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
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

  it('knows the main Meetup id and every other recorded Meetup or Discord account', async () => {
    const id = await ban('1001');
    await repo.addIdentity(id, 'meetup', '1002', STAFF);
    await repo.addIdentity(id, 'discord', DISCORD, STAFF);
    expect(await meetup('1001')).toBe(true);
    expect(await meetup('1002')).toBe(true);
    expect(await discord(DISCORD)).toBe(true);
    // Any one of them is enough, whichever it is.
    expect(await meetup('9', '1002')).toBe(true);
    expect(
      await repo.isBanned({ meetupIds: ['9'], discordIds: [DISCORD] }),
    ).toBe(true);
    expect(await meetup('9')).toBe(false);
    expect(await discord('222222222222222222')).toBe(false);
    expect(await repo.isBanned({ meetupIds: [], discordIds: [] })).toBe(false);
  });

  it('never matches a name, nor one kind of id as the other', async () => {
    const id = await ban('1001', '1005');
    await repo.addIdentity(id, 'name', '1004', STAFF);
    await repo.addIdentity(id, 'name', '222222222222222222', STAFF);
    await repo.addIdentity(id, 'discord', DISCORD, STAFF);
    expect(await meetup('1004', '1005', DISCORD)).toBe(false);
    expect(await discord('222222222222222222')).toBe(false);
  });

  it('a lifted ban, or an account taken off it, no longer counts', async () => {
    const id = await ban('1001');
    const added = await repo.addIdentity(id, 'meetup', '1002', STAFF);
    await repo.addIdentity(id, 'discord', DISCORD, STAFF);
    if (!added.ok) throw new Error('not added');
    await repo.removeIdentity(id, added.identity.id);
    expect(await meetup('1002')).toBe(false);
    await repo.lift(id, STAFF, 'test lift');
    expect(await meetup('1001')).toBe(false);
    expect(await discord(DISCORD)).toBe(false);
    // Banned again: that is a new, active ban.
    await ban('1001');
    expect(await meetup('1001')).toBe(true);
  });
});
