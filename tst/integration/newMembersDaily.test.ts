import { Client } from 'discord.js';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  NewMembersDeps,
  defaultNewMembersDeps,
  finishNewMembersSafely,
  recordNewMembersSafely,
} from '../../src/lib/bans/watch/newMembers.js';
import { getPaginatedData } from '../../src/lib/client/meetup/paginationHelper.js';
import { logAlert } from '../../src/lib/helpers/discordLogger.js';
import { runMeetupSweep } from '../../src/lib/helpers/identity/meetupSweep.js';
import { PostgresNewMemberRepository } from '../../src/lib/repositories/postgresNewMemberRepository.js';
import { useIsolatedSchema } from './isolatedSchema.js';

// The real sweep, its real baselines and the real list, day after day. Only
// Meetup, the alerts channel, the flag and the clock are fakes.
vi.mock('../../src/lib/helpers/organizerMeetupClient.js', () => ({
  getOrganizerAccessToken: async () => 'token',
  isMeetupUnauthorized: () => false,
}));
vi.mock('../../src/lib/client/meetup/paginationHelper.js', () => ({
  getPaginatedData: vi.fn(),
}));
vi.mock('../../src/lib/helpers/discordLogger.js', () => ({
  logAlert: vi.fn(),
}));

const client = {} as Client;
/** `63:PENDING` is someone on the roster with that status. */
const roster = (...ids: string[]) =>
  ids
    .map((entry) => entry.split(':'))
    .map(([id, status = 'ACTIVE']) => ({
      id,
      name: `Sample ${id}`,
      username: null,
      memberPhoto: null,
      status,
    }));

// Requires DATABASE_URL against a throwaway Postgres; skipped otherwise.
(process.env.DATABASE_URL ? describe : describe.skip)(
  'the new members list over several daily runs',
  () => {
    let schema: { drop(): Promise<void> };
    let pool: pg.Pool;
    let store: PostgresNewMemberRepository;

    beforeAll(async () => {
      schema = await useIsolatedSchema('newmembersdaily');
      pool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 1,
      });
      store = await PostgresNewMemberRepository.instance();
    });
    beforeEach(async () => {
      vi.mocked(logAlert).mockReset().mockResolvedValue(true);
      await run('2026-10-20', ['60']);
      vi.mocked(logAlert).mockClear();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await pool.query(
        `TRUNCATE member_new_sightings, member_new_sighting_runs,
                  meetup_identity`,
      );
    });
    afterAll(async () => {
      await pool?.end();
      await schema?.drop();
    });

    /** One daily run, as digest.ts makes it. */
    async function run(day: string, ids: string[]): Promise<void> {
      const deps: NewMembersDeps = {
        ...defaultNewMembersDeps(client),
        enabled: async () => true,
        now: () => new Date(`${day}T18:00:00Z`),
      };
      vi.mocked(getPaginatedData).mockResolvedValue(roster(...ids));
      await runMeetupSweep('sweep', client, (all) =>
        recordNewMembersSafely(deps, all),
      );
      await finishNewMembersSafely(deps);
    }
    const listed = async () =>
      (await store.sightingsSince('2026-10-01')).map(
        (s) => `${s.memberId} ${s.firstSeenOn}`,
      );
    const failOnce = () =>
      vi
        .spyOn(PostgresNewMemberRepository.prototype, 'recordRun')
        .mockRejectedValueOnce(new Error('db down'));

    it('a second run the same day still lists who the failed first one missed', async () => {
      failOnce();
      await run('2026-10-21', ['60', '61']);
      expect(await store.runsSince('2026-10-21')).toEqual([]);
      expect(logAlert).not.toHaveBeenCalled();

      await run('2026-10-21', ['60', '61']);
      expect(await listed()).toEqual(['61 2026-10-21', '60 2026-10-20']);
      expect(await store.runsSince('2026-10-21')).toEqual([
        { day: '2026-10-21', stored: 1, skipped: 0 },
      ]);
      expect(logAlert).toHaveBeenCalledTimes(1);
    });

    it('someone on the roster who is not in the group is new on the day they are', async () => {
      await run('2026-10-21', ['60', '61:PENDING', '62:REMOVED', '63:']);
      expect(await listed()).toEqual(['60 2026-10-20']);
      expect(logAlert).not.toHaveBeenCalled();
      await run('2026-10-22', ['60', '61', '62:REMOVED', '63']);
      await run('2026-10-23', ['60', '61', '62:REMOVED', '63']);
      expect(await listed()).toEqual([
        '63 2026-10-22',
        '61 2026-10-22',
        '60 2026-10-20',
      ]);
    });

    it('someone who has a baseline and leaves is no news, nor when they are back', async () => {
      await run('2026-10-21', ['60:REMOVED', '61']);
      await run('2026-10-22', ['60', '61']);
      expect(await listed()).toEqual(['61 2026-10-21', '60 2026-10-20']);
    });

    it('a normal day after a failed one lists the people of both', async () => {
      failOnce();
      await run('2026-10-21', ['60', '71']);
      await run('2026-10-22', ['60', '71', '72']);
      expect(await listed()).toEqual([
        '72 2026-10-22',
        '71 2026-10-22',
        '60 2026-10-20',
      ]);
      // The failed day stays without a run: the page names it.
      expect((await store.runsSince('2026-10-01')).map((r) => r.day)).toEqual([
        '2026-10-20',
        '2026-10-22',
      ]);
      // And once kept they are not new again.
      await run('2026-10-23', ['60', '71', '72']);
      expect(await store.runsSince('2026-10-23')).toEqual([
        { day: '2026-10-23', stored: 0, skipped: 0 },
      ]);
    });
  },
);
