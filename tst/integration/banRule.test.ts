import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { barredNow } from '../../src/lib/hostingPath/cohostFacts.js';
import { postedRequestRefusal } from '../../src/lib/hosts/discordRequests.js';
import {
  HostResolveDeps,
  publishTier,
  resolveHost,
} from '../../src/lib/hosts/eligibility.js';
import { readStandings } from '../../src/lib/hosts/standing.js';
import { MEMBER_LOCK_CLASS } from '../../src/lib/repositories/dashboardPool.js';
import {
  ensureBanSchema,
  PostgresBanRepository,
} from '../../src/lib/repositories/postgresBanRepository.js';
import { PostgresMemberRepository } from '../../src/lib/repositories/postgresMemberRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import { reviewSuspension } from '../../src/lib/suspensions/add.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
const POSTGRES_AVAILABLE = Boolean(process.env.DATABASE_URL);

const STAFF = '123456789012345678';
const RECORDED_DISCORD = '111111111111111111';
const OTHER_DISCORD = '222222222222222222';
const NOW = new Date('2026-12-01T20:00:00Z');

// One rule (bannedAccounts.ts), asked the same question at every door.
(POSTGRES_AVAILABLE ? describe : describe.skip)('who counts as banned', () => {
  let schema: { drop(): Promise<void> };
  let pool: pg.Pool;
  let bans: PostgresBanRepository;
  let suspensions: PostgresSuspensionRepository;
  let members: PostgresMemberRepository;

  const link = (discordUserId: string, meetupId: string) =>
    members.upsert({
      discordUserId,
      meetupId,
      meetupName: 'Sample Person',
      meetupMemberUrl: null,
      onboardMethod: 'self_onboard',
      onboardedBy: null,
    });

  const resolveDeps: HostResolveDeps = {
    isBanned: (accounts) => bans.isBanned(accounts),
    discordIdForMeetup: async (id) =>
      (await members.findByMeetupId(id))?.discordUserId,
    meetupIdForDiscord: async (id) =>
      (await members.findByDiscordId(id))?.meetupId ?? undefined,
    hasGuestHostRole: async () => true,
    pastHostedCount: async () => 1,
    isPromoted: async () => false,
  };

  /** What each place answers about this Meetup account. */
  const everywhere = async (meetupId: string) => {
    const signIn = await resolveHost(resolveDeps, { meetupMemberId: meetupId });
    const suspendedAt = new Date('2026-11-01T00:00:00Z');
    const review = await reviewSuspension(
      {
        now: () => NOW,
        repository: async () => suspensions,
        bans: async () => bans,
        moderationLog: async () => undefined,
        meetupMemberName: async () => 'Sample Person',
      },
      {
        actor: STAFF,
        leadershipConfirmed: true,
        memberId: meetupId,
        durationDays: '30',
        suspendedOn: '2026-11-01',
        notes: 'made up',
      },
    );
    const imported = await suspensions.insertMany([
      {
        memberId: meetupId,
        memberName: null,
        suspendedAt,
        durationDays: 1,
        notes: null,
      },
    ]);
    const sources = {
      bans: async () => bans,
      suspensions: async () => suspensions,
      now: () => NOW,
    };
    return {
      signIn: signIn.kind === 'refused' && signIn.reason === 'banned',
      cohosting: (await barredNow(sources, meetupId)) === true,
      hostRequests: (
        await readStandings(sources, [
          { meetupMemberId: meetupId, discordUserId: null },
        ])
      )[0].banned,
      addSuspension: 'review' in review && review.review.banned,
      importSuspension: imported.banned.length === 1,
      workspace: (await bans.activeMemberIds([meetupId])).has(meetupId),
    };
  };
  const all = (answer: boolean) => ({
    signIn: answer,
    cohosting: answer,
    hostRequests: answer,
    addSuspension: answer,
    importSuspension: answer,
    workspace: answer,
  });

  beforeAll(async () => {
    schema = await useIsolatedSchema('banrule');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    await ensureBanSchema(pool);
    suspensions = await PostgresSuspensionRepository.instance();
    members = await PostgresMemberRepository.instance();
  });

  beforeEach(async () => {
    bans = new PostgresBanRepository(pool);
    await bans.deleteAllForTest();
    await suspensions.deleteAllForTest();
    await pool.query('DELETE FROM members');
  });

  afterAll(async () => {
    await (suspensions as unknown as { pool: pg.Pool } | undefined)?.pool.end();
    await (members as unknown as { pool: pg.Pool } | undefined)?.pool.end();
    await pool?.end();
    await schema?.drop();
  });

  const ban = async (memberId: string, memberName = 'Sample Banned') => {
    const outcome = await bans.record({
      memberId,
      memberName,
      bannedOn: null,
      notes: '',
      recordedBy: STAFF,
    });
    if (!outcome.ok) throw new Error('test ban was refused');
    return outcome.ban.id;
  };

  it('the main Meetup account, and another one written on the ban', async () => {
    const id = await ban('1001');
    await bans.addIdentity(id, 'meetup', '1002', STAFF);
    expect(await everywhere('1001')).toEqual(all(true));
    expect(await everywhere('1002')).toEqual(all(true));
    expect(await everywhere('1003')).toEqual(all(false));
  });

  it('the Meetup account linked to a Discord account written on the ban', async () => {
    const id = await ban('1001');
    await bans.addIdentity(id, 'discord', RECORDED_DISCORD, STAFF);
    await link(RECORDED_DISCORD, '1002');
    await link(OTHER_DISCORD, '1003');
    expect(await everywhere('1002')).toEqual(all(true));
    expect(await everywhere('1003')).toEqual(all(false));
  });

  it('a Discord account whose linked Meetup account is banned', async () => {
    await ban('1001');
    await link(OTHER_DISCORD, '1001');
    expect(
      await bans.isBanned({ meetupIds: [], discordIds: [OTHER_DISCORD] }),
    ).toBe(true);
    // As when someone links that Discord account to a new Meetup account.
    expect(
      await bans.isBanned({ meetupIds: ['9'], discordIds: [OTHER_DISCORD] }),
    ).toBe(true);
  });

  it('either account on a request, also once they are linked to others', async () => {
    const id = await ban('1001');
    await bans.addIdentity(id, 'discord', RECORDED_DISCORD, STAFF);
    await link(RECORDED_DISCORD, '1003');
    await link(OTHER_DISCORD, '1002');
    const answers = async (discordUserId: string | null) => {
      const request = { meetupMemberId: '1002', discordUserId };
      const [standing] = await readStandings(
        {
          bans: async () => bans,
          suspensions: async () => suspensions,
          now: () => NOW,
        },
        [request],
      );
      return {
        page: standing.banned,
        publishing:
          publishTier(
            await resolveHost(resolveDeps, {
              meetupMemberId: '1002',
              alsoDiscordId: discordUserId ?? undefined,
            }),
          ) === 'not-a-host',
        olderPost:
          (await postedRequestRefusal(
            {
              resolve: (who) => resolveHost(resolveDeps, who),
              isLeadership: async () => false,
              viewerMeetupIds: async () => ({
                linked: undefined,
                all: new Set(),
              }),
            },
            request,
            STAFF,
          )) !== undefined,
      };
    };
    const every = (answer: boolean) => ({
      page: answer,
      publishing: answer,
      olderPost: answer,
    });
    expect(await answers(RECORDED_DISCORD)).toEqual(every(true));
    expect(await answers(null)).toEqual(every(false));
    await bans.lift(id, STAFF, 'test lift');
    expect(await answers(RECORDED_DISCORD)).toEqual(every(false));
  });

  it('never a name, though it looks like an id or belongs to someone linked', async () => {
    const id = await ban('1001', '1005');
    await bans.addIdentity(id, 'name', '1004', STAFF);
    await bans.addIdentity(id, 'name', 'Sample Person', STAFF);
    await link(OTHER_DISCORD, '1004');
    expect(await everywhere('1004')).toEqual(all(false));
    expect(await everywhere('1005')).toEqual(all(false));
  });

  it('nobody any more once the ban is lifted', async () => {
    const id = await ban('1001');
    await bans.addIdentity(id, 'meetup', '1002', STAFF);
    await bans.addIdentity(id, 'discord', RECORDED_DISCORD, STAFF);
    await link(RECORDED_DISCORD, '1003');
    await bans.lift(id, STAFF, 'test lift');
    expect(await everywhere('1001')).toEqual(all(false));
    expect(await everywhere('1002')).toEqual(all(false));
    expect(await everywhere('1003')).toEqual(all(false));
  });

  it('is not known, never "no", when the ban list cannot be read', async () => {
    const closed = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    await closed.end();
    const unread = new PostgresBanRepository(closed);
    await expect(
      unread.isBanned({ meetupIds: ['1001'], discordIds: [] }),
    ).rejects.toThrow();
    await expect(unread.activeMemberIds(['1001'])).rejects.toThrow();
  });

  it('adding a Discord account waits for the member it is linked to, as a Meetup account does', async () => {
    const id = await ban('1001');
    await link(RECORDED_DISCORD, '1002');
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT pg_advisory_xact_lock($1, hashtext('suspension:' || $2))",
        [MEMBER_LOCK_CLASS, '1002'],
      );
      let added = false;
      const adding = bans
        .addIdentity(id, 'discord', RECORDED_DISCORD, STAFF)
        .then((outcome) => {
          added = true;
          return outcome;
        });
      // One that is linked to nobody has no member to wait for.
      expect(
        (await bans.addIdentity(id, 'discord', OTHER_DISCORD, STAFF)).ok,
      ).toBe(true);
      expect(added).toBe(false);
      await holder.query('COMMIT');
      expect((await adding).ok).toBe(true);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
