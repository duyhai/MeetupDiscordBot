import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PICTURE_HASH_BYTES } from '../../src/lib/bans/pictures/types.js';
import { BanHitClaim } from '../../src/lib/bans/types.js';
import {
  DASHBOARD_LOCK_CLASS,
  SCHEMA_LOCK_KEY,
} from '../../src/lib/repositories/dashboardPool.js';
import { PICTURE_HASH_SCHEMA_SQL } from '../../src/lib/repositories/pictureHashSchema.js';
import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { PostgresPictureHashRepository } from '../../src/lib/repositories/postgresPictureHashRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

if (!POSTGRES_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    'Skipping picture hash integration tests: set DATABASE_URL to a reachable Postgres to run them.',
  );
}

const STAFF = '123456789012345678';
const HASH = Buffer.alloc(PICTURE_HASH_BYTES, 1);
const OTHER = Buffer.alloc(PICTURE_HASH_BYTES, 2);

(POSTGRES_AVAILABLE ? describe : describe.skip)('picture hashes', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let bans: PostgresBanRepository;
  let repo: PostgresPictureHashRepository;

  /** An active ban whose photo is `photo` (any bytes: nothing here decodes). */
  async function banWithPhoto(
    memberId: string,
    photo = 'one',
  ): Promise<number> {
    const outcome = await bans.record({
      memberId,
      memberName: 'Sample Person',
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (outcome.ok === false) throw new Error('test ban was refused');
    await bans.setUploadedPhoto(outcome.ban.id, Buffer.from(photo), STAFF);
    return outcome.ban.id;
  }

  async function hashAll(hash: Buffer | null = HASH): Promise<void> {
    for (const ban of await repo.bansToHash(10)) {
      // eslint-disable-next-line no-await-in-loop
      await repo.putBanHash(ban, hash);
    }
  }

  const rowCount = async (): Promise<number> =>
    (
      await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM member_ban_picture_hashes',
      )
    ).rows[0].n;

  beforeAll(async () => {
    schema = await useIsolatedSchema('pichash');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    await ensureBanSchema(pool);
  });

  beforeEach(async () => {
    bans = new PostgresBanRepository(pool);
    repo = new PostgresPictureHashRepository(pool);
    await bans.deleteAllForTest();
    await pool.query('TRUNCATE member_picture_hashes, member_picture_state');
  });

  afterAll(async () => {
    await pool?.end();
    await schema?.drop();
  });

  it('hashes each active ban photo once, and again only when the photo changes', async () => {
    const id = await banWithPhoto('1001');
    await bans.record({
      memberId: '1002',
      memberName: '',
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    const [first] = await repo.bansToHash(10);
    expect(first.banId).toBe(id);
    expect(await repo.banPhoto(first)).toEqual(Buffer.from('one'));
    expect(await repo.putBanHash(first, HASH)).toBe(true);
    expect(await repo.bansToHash(10)).toEqual([]);
    await bans.addIdentity(id, 'meetup', '2002', STAFF);
    await bans.addIdentity(id, 'name', 'Sample Other', STAFF);
    expect(await repo.banHashes()).toEqual([
      {
        banId: id,
        version: first.version,
        hash: HASH,
        meetupIds: ['2002', '1001'],
      },
    ]);

    await bans.setUploadedPhoto(id, Buffer.from('two'), STAFF);
    // The old photo's hash is no longer used, nor can it be written late.
    expect(await repo.banHashes()).toEqual([]);
    expect(await repo.putBanHash(first, HASH)).toBe(false);
    expect(await repo.banPhoto(first)).toBeUndefined();
    expect(await repo.purgeBanHashes()).toBe(1);
    await hashAll(OTHER);
    expect((await repo.banHashes())[0].hash).toEqual(OTHER);
  });

  it('a photo stands until it is replaced or the ban lifted, and not for the banned account itself', async () => {
    const id = await banWithPhoto('1001');
    await bans.addIdentity(id, 'meetup', '2002', STAFF);
    await hashAll();
    const [ban] = await repo.banHashes();
    expect(await repo.photoStands(ban, '3003')).toBe(true);
    expect(await repo.photoStands(ban, '1001')).toBe(false);
    expect(await repo.photoStands(ban, '2002')).toBe(false);
    await bans.setUploadedPhoto(id, Buffer.from('two'), STAFF);
    expect(await repo.photoStands(ban, '3003')).toBe(false);
    await hashAll();
    const [again] = await repo.banHashes();
    expect(await repo.photoStands(again, '3003')).toBe(true);
    await bans.lift(id, STAFF, 'Sample reason');
    expect(await repo.photoStands(again, '3003')).toBe(false);
  });

  it('a photo with nothing to compare is kept as looked at, and never compared', async () => {
    await banWithPhoto('1001');
    await hashAll(null);
    expect(await repo.bansToHash(10)).toEqual([]);
    expect(await repo.banHashes()).toEqual([]);
  });

  it('lifting a ban deletes its hash at once, whatever the flag, and only its own', async () => {
    const id = await banWithPhoto('1001');
    const other = await banWithPhoto('1002');
    const pending = await repo.bansToHash(10);
    await hashAll();
    const lifted = await bans.lift(id, STAFF, 'Sample reason');
    expect(lifted).toMatchObject({ id, hasPhoto: true, liftedBy: STAFF });
    expect((await repo.banHashes()).map((b) => b.banId)).toEqual([other]);
    expect(await rowCount()).toBe(1);
    // A run that had already read the photo cannot put it back.
    expect(await repo.putBanHash(pending[0], HASH)).toBe(false);
    expect(await rowCount()).toBe(1);
    expect(await bans.lift(id, STAFF, 'Again')).toBeUndefined();
  });

  it('a hash being written when the ban is lifted goes too', async () => {
    const id = await banWithPhoto('1001');
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      const other = new PostgresPictureHashRepository(
        writer as unknown as pg.Pool,
      );
      const [ban] = await other.bansToHash(10);
      expect(await other.putBanHash(ban, HASH)).toBe(true);
      // The lift waits for the writer, then has to see what it wrote.
      const lifted = bans.lift(id, STAFF, 'Sample reason');
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      await writer.query('COMMIT');
      expect(await lifted).toMatchObject({ id });
    } finally {
      writer.release();
    }
    expect(await rowCount()).toBe(0);
  });

  it('hashes made another way are not used, are purged, and are made again', async () => {
    await banWithPhoto('1001');
    await hashAll();
    await repo.putMemberHash('2001', 'p1', HASH);
    await repo.putMemberHash('2002', 'p1', null);
    for (const table of [
      'member_ban_picture_hashes',
      'member_picture_hashes',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await pool.query(`UPDATE ${table} SET version = version + 1`);
    }
    expect(await repo.banHashes()).toEqual([]);
    expect((await repo.memberHashes()).size).toBe(0);
    expect(await repo.bansToHash(10)).toHaveLength(1);
    await repo.purgeBanHashes();
    expect(await rowCount()).toBe(0);
    const left = await pool.query('SELECT 1 FROM member_picture_hashes');
    expect(left.rowCount).toBe(0);
    await hashAll();
    expect(await repo.banHashes()).toHaveLength(1);
  });

  it('empties the member hashes, or both tables, with the cursor', async () => {
    await banWithPhoto('1001');
    await hashAll();
    await repo.putMemberHash('2001', 'p1', HASH);
    await repo.setCursor('2001');
    await repo.clearMemberHashes();
    expect((await repo.memberHashes()).size).toBe(0);
    expect(await repo.cursor()).toBeUndefined();
    expect(await rowCount()).toBe(1);
    await repo.putMemberHash('2001', 'p1', HASH);
    await repo.clearHashes();
    expect((await repo.memberHashes()).size).toBe(0);
    expect(await rowCount()).toBe(0);
  });

  it('a hash of a tagged picture is both ways up, and nothing longer is stored', async () => {
    const both = Buffer.concat([HASH, OTHER]);
    await repo.putMemberHash('2001', 'p1', both);
    expect((await repo.memberHashes()).get('2001')?.hash).toEqual(both);
    await expect(
      repo.putMemberHash('2001', 'p1', Buffer.concat([both, HASH])),
    ).rejects.toThrow(RangeError);
  });

  it('a lift in progress wins over a hash being written', async () => {
    const id = await banWithPhoto('1001');
    const [ban] = await repo.bansToHash(10);
    const lifter = await pool.connect();
    try {
      await lifter.query('BEGIN');
      await lifter.query(
        `UPDATE member_bans SET lifted_at = now(), lifted_by = $2,
                lift_reason = 'Sample' WHERE id = $1`,
        [id, STAFF],
      );
      const write = repo.putBanHash(ban, HASH);
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      await lifter.query('COMMIT');
      expect(await write).toBe(false);
    } finally {
      lifter.release();
    }
    expect(await rowCount()).toBe(0);
  });

  it('keeps, replaces and deletes member hashes, and the cursor', async () => {
    await repo.putMemberHash('2001', 'p1', HASH);
    await repo.putMemberHash('2002', 'p2', null);
    await repo.putMemberHash('2001', 'p3', OTHER);
    expect(await repo.memberHashes()).toEqual(
      new Map([
        ['2001', { photoId: 'p3', hash: OTHER }],
        ['2002', { photoId: 'p2', hash: null }],
      ]),
    );
    expect(await repo.deleteMemberHashes(['2001', '9'])).toBe(1);
    expect(await repo.deleteMemberHashes([])).toBe(0);
    expect([...(await repo.memberHashes()).keys()]).toEqual(['2002']);

    expect(await repo.cursor()).toBeUndefined();
    await repo.setCursor('2001');
    await repo.setCursor('2002');
    expect(await repo.cursor()).toBe('2002');
    await expect(repo.setCursor('x')).rejects.toThrow(RangeError);
    await expect(
      repo.putMemberHash('2001', 'p1', Buffer.from('a picture')),
    ).rejects.toThrow(RangeError);
  });

  it("erasing a member's Meetup record erases their hash", async () => {
    await repo.putMemberHash('2001', 'p1', HASH);
    await repo.putMemberHash('2002', 'p1', HASH);
    const identity = await PostgresIdentityRepository.instance();
    await identity.deleteMemberIdentity('discord', 'g', '2002');
    await identity.deleteMemberIdentity('meetup', 'g', '2001');
    expect([...(await repo.memberHashes()).keys()]).toEqual(['2002']);
  });

  it('a picture hit is claimed once, and the ban watch never offers it again', async () => {
    const banId = await banWithPhoto('1001');
    const hit: BanHitClaim = {
      banId,
      source: 'picture',
      subjectKey: 'm:2002',
      reason: 'picture',
    };
    const token = (await bans.claimHit(hit)) ?? '';
    await bans.releaseHit(hit, token);
    expect(await bans.unpostedHits(10)).toEqual([]);
    const again = (await bans.claimHit(hit)) ?? '';
    await bans.markHitPosted(hit, again);
    expect(await bans.claimHit(hit)).toBeUndefined();
  });

  it('a picture hit is not alerted again when the person leaves and comes back', async () => {
    const banId = await banWithPhoto('1001');
    const hit: BanHitClaim = {
      banId,
      source: 'picture',
      subjectKey: 'm:3003',
      reason: 'picture',
    };
    const seen: BanHitClaim = { ...hit, source: 'roster', reason: 'name' };
    for (const claim of [hit, seen]) {
      // eslint-disable-next-line no-await-in-loop
      await bans.markHitPosted(claim, (await bans.claimHit(claim)) ?? '');
    }
    await bans.markLeft('group', ['3003']);
    expect(await bans.claimHit(seen)).toBeDefined();
    expect(await bans.claimHit(hit)).toBeUndefined();
  });

  describe('schema', () => {
    const narrow = async (): Promise<void> => {
      await pool.query(`
        ALTER TABLE member_ban_hits DROP CONSTRAINT member_ban_hits_source_check;
        ALTER TABLE member_ban_hits DROP CONSTRAINT member_ban_hits_reason_check;
        ALTER TABLE member_ban_hits ADD CONSTRAINT member_ban_hits_source_check
          CHECK (source IN ('roster','rsvp','pending','verify','link','server-join'));
        ALTER TABLE member_ban_hits ADD CONSTRAINT member_ban_hits_reason_check
          CHECK (reason IN ('meetup-id','discord-id','name'))`);
    };

    it('upgrades the hits table of the build before, keeps its rows, with two processes starting together', async () => {
      const banId = await banWithPhoto('1001');
      await narrow();
      const old: BanHitClaim = {
        banId,
        source: 'roster',
        subjectKey: 'm:1001',
        reason: 'meetup-id',
      };
      const hit: BanHitClaim = { ...old, source: 'picture', reason: 'picture' };
      await bans.claimHit(old);
      await expect(bans.claimHit(hit)).rejects.toThrow(/check constraint/);
      await Promise.all([
        ensureBanSchema(pool, { lockTimeoutMs: 10_000 }),
        ensureBanSchema(pool, { lockTimeoutMs: 10_000 }),
      ]);
      expect(await bans.claimHit(hit)).toBeDefined();
      expect(await bans.claimHit(old)).toBeUndefined();
      await expect(
        bans.claimHit({ ...hit, source: 'elsewhere' as 'picture' }),
      ).rejects.toThrow();
      await expect(
        pool.query(`UPDATE member_ban_hits SET source = 'elsewhere'`),
      ).rejects.toThrow(/source_check/);
    });

    it("keeps what another build's check allows, whatever the check is called", async () => {
      const banId = await banWithPhoto('1001');
      await narrow();
      await pool.query(`
        ALTER TABLE member_ban_hits DROP CONSTRAINT member_ban_hits_source_check;
        ALTER TABLE member_ban_hits ADD CONSTRAINT made_elsewhere
          CHECK (source IN ('roster', 'future'));
        INSERT INTO member_ban_hits (ban_id, source, subject_key, reason)
          VALUES (${banId}, 'future', 'm:5', 'name')`);
      await ensureBanSchema(pool);
      expect(
        await bans.claimHit({
          banId,
          source: 'picture',
          subjectKey: 'm:6',
          reason: 'picture',
        }),
      ).toBeDefined();
      await pool.query(
        `INSERT INTO member_ban_hits (ban_id, source, subject_key, reason)
         VALUES (${banId}, 'future', 'm:7', 'name')`,
      );
      await expect(
        pool.query(`UPDATE member_ban_hits SET source = 'elsewhere'`),
      ).rejects.toThrow(/made_elsewhere/);
    });

    it('a second boot takes no lock that blocks writes on the ban tables', async () => {
      await ensureBanSchema(pool);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
          DASHBOARD_LOCK_CLASS,
          SCHEMA_LOCK_KEY,
        ]);
        await client.query(PICTURE_HASH_SCHEMA_SQL);
        const locks = await client.query<{ name: string; mode: string }>(
          `SELECT c.relname AS name, l.mode FROM pg_locks l
             JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = pg_backend_pid()
              AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())
              AND l.mode <> 'AccessShareLock'`,
        );
        expect(locks.rows).toEqual([]);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });
});
