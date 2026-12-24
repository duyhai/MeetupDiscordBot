import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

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

  /** The token the row holds now (a test reading what the claimer was given). */
  async function tokenOf(key: BanHitClaim): Promise<string> {
    const row = await pool.query<{ claim_token: string }>(
      `SELECT claim_token FROM member_ban_hits
        WHERE ban_id = $1 AND source = $2 AND subject_key = $3`,
      [key.banId, key.source, key.subjectKey],
    );
    return row.rows[0].claim_token;
  }

  it('a slow poster whose claim was taken over can neither release nor mark it', async () => {
    const banId = await recordTestBan('1001');
    const slow = (await repo.claimHit(hit(banId))) ?? '';
    await expireClaims();
    const taker = (await repo.claimHit(hit(banId))) ?? '';
    expect(taker).not.toBe(slow);

    // The slow poster finally fails: the taker's claim stays held.
    await repo.releaseHit(hit(banId), slow);
    expect(await repo.claimHit(hit(banId))).toBeUndefined();
    // Or finally "succeeds": the row is not marked posted on its word.
    await repo.markHitPosted(hit(banId), slow);
    expect(await repo.postedHits([hit(banId)])).toEqual([]);

    await repo.markHitPosted(hit(banId), taker);
    expect(await repo.postedHits([hit(banId)])).toHaveLength(1);
  });

  it('keeps one RSVP cursor', async () => {
    expect(await repo.rsvpCursor()).toBeUndefined();
    await repo.setRsvpCursor('1025');
    expect(await repo.rsvpCursor()).toBe('1025');
    await repo.setRsvpCursor('1050');
    expect(await repo.rsvpCursor()).toBe('1050');
    await expect(repo.setRsvpCursor('Test Person')).rejects.toThrow(RangeError);
  });

  it('claims a hit the first time only', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toEqual(expect.any(String));
    expect(await repo.claimHit(hit(banId))).toBeUndefined();
    await repo.markHitPosted(hit(banId), await tokenOf(hit(banId)));
    expect(await repo.claimHit(hit(banId))).toBeUndefined();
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
    const token = await repo.claimHit(hit(banId));
    await repo.releaseHit(hit(banId), token ?? '');
    const both = await Promise.all([
      repo.claimHit(hit(banId)),
      repo.claimHit(hit(banId)),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });

  it('a claim never posted can be taken again once its lease is over', async () => {
    const banId = await recordTestBan('1001');
    expect(await repo.claimHit(hit(banId))).toEqual(expect.any(String));
    expect(await repo.claimHit(hit(banId))).toBeUndefined(); // still held
    await expireClaims();
    expect(await repo.claimHit(hit(banId))).toEqual(expect.any(String));
    expect(await repo.claimHit(hit(banId))).toBeUndefined(); // held again
  });

  it('a posted hit is never claimed again, released or not', async () => {
    const banId = await recordTestBan('1001');
    const token = (await repo.claimHit(hit(banId))) ?? '';
    await repo.markHitPosted(hit(banId), token);
    await repo.releaseHit(hit(banId), token);
    await expireClaims();
    expect(await repo.claimHit(hit(banId))).toBeUndefined();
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
    await repo.markHitPosted(
      hit(second, 'roster', 'm:1002'),
      (await repo.claimHit(hit(second, 'roster', 'm:1002'))) ?? '',
    );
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
    await repo.markHitPosted(
      hit(banId, 'roster', 'm:1001'),
      (await repo.claimHit(hit(banId, 'roster', 'm:1001'))) ?? '',
    );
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
    expect(await repo.claimHit(hit(banId, 'roster', 'm:1001'))).toEqual(
      expect.any(String),
    );
    expect(await repo.claimHit(hit(banId, 'verify', 'm:1001'))).toEqual(
      expect.any(String),
    );
    expect(await repo.claimHit(hit(banId, 'roster', 'm:1002'))).toEqual(
      expect.any(String),
    );
    expect(await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:501'))).toEqual(
      expect.any(String),
    );
    expect(await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:502'))).toEqual(
      expect.any(String),
    );
    expect(
      await repo.claimHit(hit(banId, 'rsvp', 'm:1001:e:501')),
    ).toBeUndefined();
  });

  describe('one Discord account seen in different places', () => {
    const D = `d:${STAFF}`;

    it.each([
      ['server-join', 'verify'],
      ['verify', 'server-join'],
      ['link', 'verify'],
    ] as const)(
      'posted by %s, it is not claimed again by %s',
      async (first, then) => {
        const banId = await recordTestBan('1001');
        const token = (await repo.claimHit(hit(banId, first, D))) ?? '';
        // Held: the other place waits. Posted: it never alerts.
        expect(await repo.claimHit(hit(banId, then, D))).toBeUndefined();
        await repo.markHitPosted(hit(banId, first, D), token);
        await expireClaims();
        expect(await repo.claimHit(hit(banId, then, D))).toBeUndefined();
        expect(await repo.postedHits([hit(banId, then, D)])).toEqual([
          banHitId(hit(banId, then, D)),
        ]);
      },
    );

    it('is claimed once when both places race', async () => {
      const banId = await recordTestBan('1001');
      for (let round = 0; round < 10; round += 1) {
        // eslint-disable-next-line no-await-in-loop
        await pool.query('DELETE FROM member_ban_hits');
        // eslint-disable-next-line no-await-in-loop
        const all = await Promise.all([
          repo.claimHit(hit(banId, 'server-join', D)),
          repo.claimHit(hit(banId, 'verify', D)),
          repo.claimHit(hit(banId, 'link', D)),
        ]);
        expect(all.filter(Boolean)).toHaveLength(1);
      }
    });

    it('a released or expired claim leaves the other place free, and is not offered again once that one posted', async () => {
      const banId = await recordTestBan('1001');
      const join = hit(banId, 'server-join', D);
      const verify = hit(banId, 'verify', D);
      await repo.releaseHit(join, (await repo.claimHit(join)) ?? '');
      expect(await repo.unpostedHits(10)).toHaveLength(1);
      const token = await repo.claimHit(verify);
      expect(token).toEqual(expect.any(String));
      await repo.markHitPosted(verify, token ?? '');
      expect(await repo.unpostedHits(10)).toEqual([]);
      expect(await repo.claimHit(join)).toBeUndefined();
    });

    it('another ban, another account and the Meetup side are separate', async () => {
      const banId = await recordTestBan('1001');
      const other = await recordTestBan('1002');
      const post = async (h: BanHitClaim) => {
        const token = await repo.claimHit(h);
        expect(token).toEqual(expect.any(String));
        await repo.markHitPosted(h, token ?? '');
      };
      await post(hit(banId, 'server-join', D));
      await post(hit(other, 'verify', D));
      await post(hit(banId, 'verify', 'd:222222222222222222'));
      await post(hit(banId, 'roster', 'm:1001'));
      await post(hit(banId, 'pending', 'm:1001'));
      await post(hit(banId, 'verify', 'm:1001'));
    });
  });

  describe('the daily run state', () => {
    it('keeps the server cursor apart from the RSVP cursor', async () => {
      await repo.setRsvpCursor('1025');
      expect(await repo.serverCursor()).toBeUndefined();
      await repo.setServerCursor(STAFF);
      expect(await repo.serverCursor()).toBe(STAFF);
      expect(await repo.rsvpCursor()).toBe('1025');
      await expect(repo.setServerCursor('Test Person')).rejects.toThrow(
        RangeError,
      );
    });

    it('counts RSVP failures in a row, starting over after a good read', async () => {
      const note = (read: string[], failed: string[]) =>
        repo.noteRsvpReads({ candidates: ['1001', '1002'], read, failed });
      expect(await note(['1002'], ['1001'])).toEqual(new Map([['1001', 1]]));
      expect(await note([], ['1001', '1002'])).toEqual(
        new Map([
          ['1001', 2],
          ['1002', 1],
        ]),
      );
      // Not asked: the count stands.
      expect(await note(['1002'], [])).toEqual(new Map());
      expect(await note([], ['1001'])).toEqual(new Map([['1001', 3]]));
      await note(['1001'], []);
      expect(await note([], ['1001'])).toEqual(new Map([['1001', 1]]));
    });

    it('forgets the count of an id that is no longer looked up, and keeps the cursors', async () => {
      await repo.setRsvpCursor('1001');
      await repo.noteRsvpReads({
        candidates: ['1001'],
        read: [],
        failed: ['1001'],
      });
      await repo.noteRsvpReads({
        candidates: ['1002'],
        read: ['1002'],
        failed: [],
      });
      const left = await pool.query('SELECT name FROM member_ban_watch_state');
      expect(left.rows.map((row: { name: string }) => row.name)).not.toContain(
        'rsvp-fail:1001',
      );
      expect(await repo.rsvpCursor()).toBe('1001');
      await expect(
        repo.noteRsvpReads({
          candidates: [],
          read: [],
          failed: ['Test Person'],
        }),
      ).rejects.toThrow(RangeError);
    });
  });

  it('a new ban row for the same member claims again', async () => {
    const first = await recordTestBan('1001');
    expect(await repo.claimHit(hit(first))).toEqual(expect.any(String));
    await repo.lift(first, STAFF, 'test lift');
    const second = await recordTestBan('1001');
    expect(second).not.toBe(first);
    expect(await repo.claimHit(hit(second))).toEqual(expect.any(String));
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

  describe('upgrading the state table PR 232 made', () => {
    /** As PR 232 creates it: only the RSVP cursor is allowed. */
    async function makeOldTable(): Promise<void> {
      await pool.query('DROP TABLE member_ban_watch_state');
      await pool.query(`CREATE TABLE IF NOT EXISTS member_ban_watch_state (
        name       TEXT PRIMARY KEY CHECK (name IN ('rsvp-cursor')),
        value      TEXT NOT NULL CHECK (value ~ '^[0-9]{1,20}$'),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(
        `INSERT INTO member_ban_watch_state (name, value) VALUES ('rsvp-cursor', '1025')`,
      );
    }
    const checks = async () =>
      (
        await pool.query<{ conname: string; oid: string; def: string }>(
          `SELECT conname, oid::text, pg_get_constraintdef(oid) AS def
             FROM pg_constraint
            WHERE conrelid = 'member_ban_watch_state'::regclass
              AND contype = 'c' ORDER BY conname`,
        )
      ).rows;

    afterEach(async () => {
      await pool.query('DROP TABLE IF EXISTS member_ban_watch_state');
      await ensureBanSchema(pool);
    });

    it('lets it hold the new rows, keeps the old one, and changes nothing the second time', async () => {
      await makeOldTable();
      await ensureBanSchema(pool);
      const upgraded = await checks();
      await ensureBanSchema(pool);
      expect(await checks()).toEqual(upgraded);

      expect(await repo.rsvpCursor()).toBe('1025');
      await repo.setServerCursor(STAFF);
      await repo.noteRsvpReads({
        candidates: ['1001'],
        read: [],
        failed: ['1001'],
      });
      // Still a closed list of names.
      await expect(
        pool.query(
          `INSERT INTO member_ban_watch_state (name, value) VALUES ('other', '1')`,
        ),
      ).rejects.toThrow(/check constraint/);
    });

    it('a fresh table ends up with the same checks as an upgraded one', async () => {
      const shape = (rows: { conname: string; def: string }[]) =>
        rows.map(({ conname, def }) => [conname, def]);
      await pool.query('DROP TABLE member_ban_watch_state');
      await ensureBanSchema(pool);
      const fresh = shape(await checks());
      await makeOldTable();
      await ensureBanSchema(pool);
      expect(shape(await checks())).toEqual(fresh);
    });

    it('survives two processes starting together', async () => {
      await makeOldTable();
      const others = Array.from(
        { length: 3 },
        () => new pg.Pool({ connectionString: process.env.DATABASE_URL }),
      );
      try {
        await Promise.all(others.map((p) => ensureBanSchema(p)));
      } finally {
        await Promise.all(others.map((p) => p.end()));
      }
      await repo.setServerCursor(STAFF);
      expect(await repo.rsvpCursor()).toBe('1025');
      expect(await checks()).toHaveLength(2);
    });
  });

  describe('upgrading a hits table made by an earlier build', () => {
    const columns = async (): Promise<string[]> =>
      (
        await pool.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'member_ban_hits' ORDER BY column_name`,
        )
      ).rows.map((row) => row.column_name);

    const ALL = [
      'ban_id',
      'claim_token',
      'claimed_at',
      'first_at',
      'other_id',
      'posted_at',
      'reason',
      'source',
      'subject_key',
    ];

    afterEach(async () => {
      await pool.query('DROP TABLE IF EXISTS member_ban_hits');
      await ensureBanSchema(pool);
    });

    it('adds the columns to the first four-column table, and counts its rows as posted', async () => {
      const banId = await recordTestBan('1001');
      await pool.query('DROP TABLE member_ban_hits');
      await pool.query(`CREATE TABLE member_ban_hits (
        ban_id      INTEGER NOT NULL REFERENCES member_bans(id) ON DELETE CASCADE,
        source      TEXT NOT NULL,
        subject_key TEXT NOT NULL,
        first_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (ban_id, source, subject_key)
      )`);
      await pool.query(
        `INSERT INTO member_ban_hits (ban_id, source, subject_key, first_at)
         VALUES ($1, 'roster', 'm:1001', now() - interval '3 days')`,
        [banId],
      );

      await ensureBanSchema(pool);
      await ensureBanSchema(pool); // and again: nothing left to do

      expect(await columns()).toEqual(ALL);
      const old = await pool.query<{ same: boolean; reason: string }>(
        'SELECT posted_at = first_at AS same, reason FROM member_ban_hits',
      );
      expect(old.rows).toEqual([{ same: true, reason: 'meetup-id' }]);
      // The old row was alerted under the old build: never again.
      expect(await repo.claimHit(hit(banId))).toBeUndefined();
      expect(await repo.unpostedHits(10)).toEqual([]);
      // And a new sighting works end to end.
      const fresh = hit(banId, 'verify', 'm:1001');
      const token = (await repo.claimHit(fresh)) ?? '';
      expect(token).not.toBe('');
      await repo.markHitPosted(fresh, token);
      expect(await repo.postedHits([fresh])).toHaveLength(1);
    });

    it('adds the claim token to a table that already has posted_at, and keeps unposted rows unposted', async () => {
      const banId = await recordTestBan('1001');
      await pool.query('ALTER TABLE member_ban_hits DROP COLUMN claim_token');
      await pool.query(
        `INSERT INTO member_ban_hits (ban_id, source, subject_key, reason, claimed_at)
         VALUES ($1, 'roster', 'm:1001', 'meetup-id', now() - interval '1 day')`,
        [banId],
      );

      await ensureBanSchema(pool);

      expect(await columns()).toEqual(ALL);
      expect(await repo.unpostedHits(10)).toHaveLength(1);
      expect(await repo.claimHit(hit(banId))).toEqual(expect.any(String));
    });
  });
});
