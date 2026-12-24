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

import { BAN_IDENTITIES_MAX, BanRow } from '../../src/lib/bans/types.js';
import { recordBan } from '../../src/lib/bans/service.js';
import { buildBanIndex, matchSubject } from '../../src/lib/bans/watch/match.js';
import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { MEMBER_LOCK_CLASS } from '../../src/lib/repositories/dashboardPool.js';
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

  it('added accounts and names are matched by match.ts, and no longer once removed', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Sample Birch Tran',
    });
    const added = [
      await repo.addIdentity(ban.id, 'meetup', '1002', STAFF),
      await repo.addIdentity(ban.id, 'discord', DISCORD, STAFF),
      await repo.addIdentity(ban.id, 'name', 'Sample Juniper Vu', STAFF),
    ];
    const subjects = [
      { meetupId: '1002' },
      { discordId: DISCORD },
      { name: 'Sample Juniper Vu' },
    ];
    const hits = async () => {
      const index = buildBanIndex(await repo.watchList());
      return subjects.map((s) => matchSubject(index, s).map((m) => m.banId));
    };
    expect(await hits()).toEqual([[ban.id], [ban.id], [ban.id]]);
    for (const outcome of added) {
      if (!outcome.ok) throw new Error('test identity was refused');
      // eslint-disable-next-line no-await-in-loop -- one at a time
      await repo.removeIdentity(ban.id, outcome.identity.id);
    }
    expect(await hits()).toEqual([[], [], []]);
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

  it('waits for a lift in progress, then refuses', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    const lifting = await pool.connect();
    try {
      await lifting.query('BEGIN');
      await lifting.query(
        'UPDATE member_bans SET lifted_at = now(), lifted_by = $2, lift_reason = $3 WHERE id = $1',
        [ban.id, STAFF, 'test lift'],
      );
      let answered = false;
      const adding = repo
        .addIdentity(ban.id, 'meetup', '1002', STAFF)
        .finally(() => {
          answered = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(answered).toBe(false);
      await lifting.query('COMMIT');
      expect(await adding).toEqual({ ok: false, reason: 'not-active' });
    } finally {
      lifting.release();
    }
    expect((await repo.identitiesOf([ban.id])).get(ban.id) ?? []).toEqual([]);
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

  it('refuses a name the ban already goes by, whatever its case or spacing', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    await repo.addIdentity(ban.id, 'name', 'T. Person', STAFF);
    const duplicate = { ok: false, reason: 'duplicate' };
    expect(
      await repo.addIdentity(ban.id, 'name', 'test  PERSON', STAFF),
    ).toEqual(duplicate);
    expect(await repo.addIdentity(ban.id, 'name', 't. person', STAFF)).toEqual(
      duplicate,
    );
    // A different spelling is another name.
    expect(
      await repo.addIdentity(ban.id, 'name', 'Tést Person', STAFF),
    ).toMatchObject({ ok: true });
  });

  it('identityRefusal answers as addIdentity would, and stores nothing', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    expect(
      await repo.identityRefusal(ban.id, 'meetup', '1002'),
    ).toBeUndefined();
    expect(await repo.identityRefusal(ban.id, 'meetup', '1001')).toBe(
      'duplicate',
    );
    expect(await repo.identityRefusal(999_999, 'meetup', '1002')).toBe(
      'not-active',
    );
    expect(await repo.identitiesOf([ban.id])).toEqual(new Map());
  });

  it('bansHolding finds the other bans an account is on, by main id or added one', async () => {
    const mine = await recordTestBan({ memberId: '1001', memberName: 'Mine' });
    const main = await recordTestBan({ memberId: '1002', memberName: 'Main' });
    const extra = await recordTestBan({
      memberId: '1003',
      memberName: 'Extra',
    });
    await repo.addIdentity(extra.id, 'meetup', '1002', STAFF);
    await repo.addIdentity(extra.id, 'discord', DISCORD, STAFF);
    await repo.addIdentity(mine.id, 'meetup', '1044', STAFF);
    const holder = (b: BanRow, active = true) => ({
      banId: b.id,
      memberId: b.memberId,
      memberName: b.memberName,
      active,
    });
    expect(await repo.bansHolding('meetup', '1002', mine.id)).toEqual([
      holder(main),
      holder(extra),
    ]);
    expect(await repo.bansHolding('discord', DISCORD, mine.id)).toEqual([
      holder(extra),
    ]);
    // Never the ban itself, and a Meetup id is not a Discord id.
    expect(await repo.bansHolding('meetup', '1044', mine.id)).toEqual([]);
    expect(await repo.bansHolding('meetup', DISCORD, mine.id)).toEqual([]);
    await repo.lift(main.id, STAFF, 'test lift');
    expect(await repo.bansHolding('meetup', '1002', mine.id)).toEqual([
      holder(extra),
      holder(main, false),
    ]);
  });

  it('bansHolding names five bans at most, active ones first', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ban = await recordTestBan({
        memberId: String(1001 + i),
        memberName: 'Test',
      });
      // eslint-disable-next-line no-await-in-loop
      await repo.addIdentity(ban.id, 'discord', DISCORD, STAFF);
      ids.push(ban.id);
    }
    await repo.lift(ids[1], STAFF, 'test lift');
    const holders = await repo.bansHolding('discord', DISCORD, ids[0]);
    expect(holders.map((h) => h.banId)).toEqual(ids.slice(2));
  });

  it('Add a ban says when the account is already another ban’s added one', async () => {
    const other = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    await repo.addIdentity(other.id, 'meetup', '1002', STAFF);
    const record = (memberId: string) =>
      recordBan(
        {
          now: () => new Date(),
          repository: async () => repo,
          moderationLog: async () => true,
          isLeadership: async () => true,
        },
        {
          actor: STAFF,
          memberId,
          memberName: 'Sample Other',
          bannedOn: '',
          notes: '',
        },
      );
    expect(await record('1002')).toEqual({ code: 'recorded-also-elsewhere' });
    expect(await record('1003')).toEqual({ code: 'recorded' });
    expect((await repo.watchList()).map((ban) => ban.meetupIds)).toEqual([
      ['1001', '1002'],
      ['1002'],
      ['1003'],
    ]);
    // The other ban is as it was.
    expect((await repo.identitiesOf([other.id])).get(other.id)).toHaveLength(1);
  });

  it('bansHolding leaves out the same member’s own lifted bans', async () => {
    const old = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    await repo.addIdentity(old.id, 'meetup', '1002', STAFF);
    await repo.lift(old.id, STAFF, 'test lift');
    const again = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    expect(await repo.bansHolding('meetup', '1002', again.id)).toEqual([]);
  });

  it('removes an identity once, and answers what it was', async () => {
    const ban = await recordTestBan({
      memberId: '1001',
      memberName: 'Test Person',
    });
    const added = await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    if (!added.ok) throw new Error('not added');
    expect(await repo.removeIdentity(ban.id, added.identity.id)).toEqual(
      added.identity,
    );
    expect(
      await repo.removeIdentity(ban.id, added.identity.id),
    ).toBeUndefined();
    expect(await repo.watchList()).toEqual([
      {
        banId: ban.id,
        meetupIds: ['1001'],
        discordIds: [],
        names: ['Test Person'],
      },
    ]);
  });

  it('removes nothing through another ban, or from a lifted one', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    const other = await recordTestBan({ memberId: '1002', memberName: 'Two' });
    const added = await repo.addIdentity(ban.id, 'meetup', '1044', STAFF);
    if (!added.ok) throw new Error('not added');
    expect(
      await repo.removeIdentity(other.id, added.identity.id),
    ).toBeUndefined();
    await repo.lift(ban.id, STAFF, 'test lift');
    expect(
      await repo.removeIdentity(ban.id, added.identity.id),
    ).toBeUndefined();
    expect((await repo.identitiesOf([ban.id])).get(ban.id)).toHaveLength(1);
  });

  // Until now only the main id counted: the other accounts were added for the
  // ban watch alone. A banned person could then volunteer, or be suspended,
  // with a second account staff had already written on the ban.
  it('activeMemberIds (suspensions, co-hosting, the workspace) knows every Meetup account written on an active ban', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    expect(await repo.activeMemberIds(['1001', '1002', '1003'])).toEqual(
      new Set(['1001', '1002']),
    );
    // Asked for the second account alone, it answers with that account.
    expect(await repo.activeMemberIds(['1002'])).toEqual(new Set(['1002']));
  });

  it('activeMemberIds never counts a name or a Discord id, only Meetup accounts', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: '1005' });
    // Digits on purpose: a value that looks like a Meetup id is still a name.
    await repo.addIdentity(ban.id, 'name', '1004', STAFF);
    await repo.addIdentity(ban.id, 'discord', DISCORD, STAFF);
    expect(await repo.activeMemberIds(['1004', '1005', DISCORD])).toEqual(
      new Set(),
    );
  });

  it('activeMemberIds forgets an account that was removed, and those of a lifted ban', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    const added = await repo.addIdentity(ban.id, 'meetup', '1002', STAFF);
    await repo.addIdentity(ban.id, 'meetup', '1003', STAFF);
    if (!added.ok) throw new Error('not added');
    await repo.removeIdentity(ban.id, added.identity.id);
    expect(await repo.activeMemberIds(['1002', '1003'])).toEqual(
      new Set(['1003']),
    );
    await repo.lift(ban.id, STAFF, 'test lift');
    expect(await repo.activeMemberIds(['1001', '1003'])).toEqual(new Set());
  });

  it('adding a Meetup account waits for that member, as recording a ban does', async () => {
    const ban = await recordTestBan({ memberId: '1001', memberName: 'Test' });
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT pg_advisory_xact_lock($1, hashtext('suspension:' || $2))",
        [MEMBER_LOCK_CLASS, '1002'],
      );
      let added = false;
      const adding = repo
        .addIdentity(ban.id, 'meetup', '1002', STAFF)
        .then((outcome) => {
          added = true;
          return outcome;
        });
      // A name has no member to wait for.
      expect(
        (await repo.addIdentity(ban.id, 'name', 'T. Person', STAFF)).ok,
      ).toBe(true);
      expect(added).toBe(false);
      await holder.query('COMMIT');
      expect((await adding).ok).toBe(true);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('identitiesOf reads a page of 50 bans in one query', async () => {
    const bans: BanRow[] = [];
    for (let i = 0; i < 50; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ban = await recordTestBan({
        memberId: String(5000 + i),
        memberName: `Test ${i}`,
      });
      // eslint-disable-next-line no-await-in-loop
      await repo.addIdentity(ban.id, 'name', `Other ${i}`, STAFF);
      bans.push(ban);
    }
    const query = vi.spyOn(pool, 'query');
    const byBan = await repo.identitiesOf(bans.map((b) => b.id));
    expect(query).toHaveBeenCalledTimes(1);
    expect(byBan.size).toBe(50);
    query.mockRestore();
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
