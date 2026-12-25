import { Client, DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../../src/configuration.js';
import { MeetupGroupMember } from '../../../../src/lib/client/meetup/types.js';
import { FLAG_STAGES } from '../../../../src/lib/features/flags.js';
import type { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';

// The production wiring of the ban watch, run for real over fakes of what it
// reaches: the flag store, the ban repository, Discord's log helpers and
// Meetup's HTTP endpoint. A wiring mistake that the unit tests mock away
// (the flag forced On, an alert sent to the wrong channel, a write to
// Meetup) fails here.

const fakes = vi.hoisted(() => ({
  logged: [] as string[],
  stage: 'off',
  flagGet: vi.fn(),
  flagInstance: vi.fn(),
  repo: {
    watchList: vi.fn(),
    clock: vi.fn(),
    postedHits: vi.fn(),
    claimHit: vi.fn(),
    markHitPosted: vi.fn(),
    releaseHit: vi.fn(),
    unpostedHits: vi.fn(),
    rsvpCursor: vi.fn(),
    setRsvpCursor: vi.fn(),
    serverCursor: vi.fn(),
    setServerCursor: vi.fn(),
    noteRsvpReads: vi.fn(),
    rsvpFailures: vi.fn(),
    sightings: vi.fn(),
    markLeft: vi.fn(),
    storeHits: vi.fn(),
    settleHits: vi.fn(),
  },
  listAll: vi.fn(),
  guildMemberFetch: vi.fn(),
  banInstance: vi.fn(),
  logAlert: vi.fn<(client: unknown, entry: LogEntry) => Promise<boolean>>(),
  logActivity: vi.fn<(client: unknown, entry: LogEntry) => Promise<boolean>>(),
  logModeration:
    vi.fn<(client: unknown, entry: LogEntry) => Promise<boolean>>(),
  token: vi.fn(),
}));

// Every logger in the process writes here, whole errors included, so "no
// member id in the logs" is checked against all that was logged.
vi.mock('tslog', () => {
  const render = (args: unknown[]) =>
    args
      .map((arg) => {
        if (arg instanceof Error) return `${arg.message} ${arg.stack ?? ''}`;
        return typeof arg === 'string' ? arg : JSON.stringify(arg);
      })
      .join(' ');
  const log = (...args: unknown[]) => fakes.logged.push(render(args));
  class Logger {
    debug = log;

    info = log;

    warn = log;

    error = log;
  }
  return { Logger };
});

vi.mock(
  '../../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  () => ({ PostgresFeatureFlagRepository: { instance: fakes.flagInstance } }),
);
vi.mock('../../../../src/lib/repositories/postgresBanRepository.js', () => ({
  PostgresBanRepository: { instance: fakes.banInstance },
}));
vi.mock('../../../../src/lib/helpers/discordLogger.js', () => ({
  logAlert: fakes.logAlert,
  logActivity: fakes.logActivity,
  logModeration: fakes.logModeration,
}));
vi.mock('../../../../src/util/memberRepository.js', () => ({
  ApplicationMemberRepository: async () => ({ listAll: fakes.listAll }),
}));
vi.mock('../../../../src/lib/helpers/organizerMeetupClient.js', () => ({
  getOrganizerAccessToken: fakes.token,
}));

const DISCORD = '111111111111111111';
/** The database's time when a run begins. */
const BEGAN = new Date('2026-12-23T18:00:00Z');
const ENDPOINT = new URL(Configuration.meetup.endpoint);
const client = {
  guilds: {
    fetch: async () => ({ members: { fetch: fakes.guildMemberFetch } }),
  },
} as unknown as Client;

const member = (id: string): MeetupGroupMember => ({
  id,
  name: 'Other Human',
  username: null,
  memberPhoto: null,
  status: 'ACTIVE',
});

type Body = { query: string; variables: Record<string, unknown> };

/** Meetup, answering the two reads the daily check makes and recording all. */
function fakeMeetup(
  failFor: readonly number[] = [],
  leavesOut: readonly number[] = [],
): { bodies: Body[] } {
  const bodies: Body[] = [];
  const pageInfo = { hasNextPage: false, endCursor: null };
  nock(ENDPOINT.origin)
    .post(ENDPOINT.pathname)
    .times(40)
    .reply(200, (_uri, body: Body) => {
      bodies.push(body);
      if (body.query.includes('rsvps')) {
        const [asked] = body.variables.memberIds as number[];
        if (failFor.includes(asked)) {
          return { errors: [{ message: 'meetup said no' }] };
        }
        if (leavesOut.includes(asked)) {
          return {
            data: { groupByUrlname: { id: 'g', memberships: { edges: [] } } },
          };
        }
        return {
          data: {
            groupByUrlname: {
              id: 'g',
              memberships: {
                edges: [
                  {
                    node: {
                      id: 'm',
                      rsvps: {
                        pageInfo,
                        edges: [
                          {
                            node: {
                              event: {
                                id: '501',
                                dateTime: '2999-01-01T00:00:00Z',
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        };
      }
      return {
        data: {
          groupByUrlname: {
            id: 'g',
            memberships: {
              pageInfo,
              totalCount: 1,
              edges: [{ node: member('1002') }],
            },
          },
        },
      };
    });
  return { bodies };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', 'postgres://ban-watch-wiring.invalid/none');
  fakes.stage = 'off';
  fakes.flagGet.mockImplementation(async () => ({ stage: fakes.stage }));
  fakes.flagInstance.mockResolvedValue({ get: fakes.flagGet });
  fakes.banInstance.mockResolvedValue(fakes.repo);
  fakes.repo.watchList.mockResolvedValue([
    { banId: 7, meetupIds: ['1001', '1002'], discordIds: [DISCORD], names: [] },
  ]);
  fakes.repo.postedHits.mockResolvedValue([]);
  fakes.repo.clock.mockResolvedValue(BEGAN);
  let tokens = 0;
  fakes.repo.claimHit.mockImplementation(async () => {
    tokens += 1;
    return `token-${tokens}`;
  });
  fakes.repo.rsvpCursor.mockResolvedValue(undefined);
  fakes.repo.setRsvpCursor.mockResolvedValue(undefined);
  fakes.repo.serverCursor.mockResolvedValue(undefined);
  fakes.repo.setServerCursor.mockResolvedValue(undefined);
  fakes.logged.length = 0;
  fakes.repo.noteRsvpReads.mockResolvedValue(new Map());
  fakes.repo.rsvpFailures.mockResolvedValue([]);
  fakes.repo.sightings.mockResolvedValue([]);
  fakes.repo.markLeft.mockResolvedValue(undefined);
  fakes.repo.storeHits.mockResolvedValue(undefined);
  fakes.repo.settleHits.mockResolvedValue(undefined);
  fakes.listAll.mockResolvedValue([]);
  // Nobody is in the server unless a test says so.
  fakes.guildMemberFetch.mockRejectedValue(
    new DiscordAPIError(
      { code: RESTJSONErrorCodes.UnknownMember, message: 'Unknown Member' },
      RESTJSONErrorCodes.UnknownMember,
      404,
      'GET',
      '/guilds/x/members/y',
      {},
    ),
  );
  fakes.repo.markHitPosted.mockResolvedValue(undefined);
  fakes.repo.releaseHit.mockResolvedValue(undefined);
  fakes.repo.unpostedHits.mockResolvedValue([]);
  fakes.logAlert.mockResolvedValue(true);
  fakes.logActivity.mockResolvedValue(true);
  fakes.logModeration.mockResolvedValue(true);
  fakes.token.mockResolvedValue('test-token');
});

afterEach(() => {
  nock.cleanAll();
  vi.unstubAllEnvs();
});

const alertModule = () => import('../../../../src/lib/bans/watch/alert.js');
const dailyModule = () => import('../../../../src/lib/bans/watch/daily.js');
const liveModule = () => import('../../../../src/lib/bans/watch/live.js');

describe('banWatchEnabled', () => {
  it('is the stored stage of the ban-watch flag: Off is off', async () => {
    const { banWatchEnabled } = await alertModule();
    expect(await banWatchEnabled()).toBe(false);
    expect(fakes.flagGet).toHaveBeenCalledWith('ban-watch');
  });

  it('is on at every other stage', async () => {
    const { banWatchEnabled } = await alertModule();
    const others = FLAG_STAGES.filter((stage) => stage !== 'off');
    expect(others.length).toBeGreaterThan(0);
    for (const stage of others) {
      fakes.stage = stage;
      // eslint-disable-next-line no-await-in-loop
      expect(await banWatchEnabled()).toBe(true);
    }
  });

  it('is off, and reads nothing, with no database configured', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const { banWatchEnabled } = await alertModule();
    expect(await banWatchEnabled()).toBe(false);
    expect(fakes.flagInstance).not.toHaveBeenCalled();
  });
});

describe('productionBanAlertDeps', () => {
  const hit = {
    source: 'roster',
    match: { banId: 7, reason: 'meetup-id' },
    subject: { meetupId: '1001' },
  } as const;

  it('with the flag Off posts nothing and touches no ban row', async () => {
    const { productionBanAlertDeps, reportBanHits } = await alertModule();
    await reportBanHits(productionBanAlertDeps(client), [hit]);
    expect(fakes.banInstance).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('posts to the bot alerts channel and nowhere else, then marks the hit posted', async () => {
    fakes.stage = 'leadership';
    const { productionBanAlertDeps, reportBanHits } = await alertModule();
    expect(await reportBanHits(productionBanAlertDeps(client), [hit])).toEqual({
      posted: 1,
      suppressed: 0,
      overCap: 0,
      failed: 0,
      stopped: 0,
    });
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.logAlert.mock.calls[0][0]).toBe(client);
    expect(fakes.logAlert.mock.calls[0][1].title).toBe(
      'URGENT: possible banned member',
    );
    expect(fakes.logActivity).not.toHaveBeenCalled();
    expect(fakes.logModeration).not.toHaveBeenCalled();
    const key = { banId: 7, source: 'roster', subjectKey: 'm:1001' };
    expect(fakes.repo.postedHits).toHaveBeenCalledWith([
      { ...key, reason: 'meetup-id' },
    ]);
    expect(fakes.repo.claimHit).toHaveBeenCalledWith({
      ...key,
      reason: 'meetup-id',
    });
    // With the token the claim gave: only the holder may mark it.
    expect(fakes.repo.markHitPosted).toHaveBeenCalledWith(
      expect.objectContaining(key),
      'token-1',
    );
    expect(fakes.repo.releaseHit).not.toHaveBeenCalled();
  });

  it('releases the hit when the alert does not land', async () => {
    fakes.stage = 'leadership';
    fakes.logAlert.mockResolvedValue(false);
    const { productionBanAlertDeps, reportBanHits } = await alertModule();
    await reportBanHits(productionBanAlertDeps(client), [hit]);
    expect(fakes.repo.markHitPosted).not.toHaveBeenCalled();
    expect(fakes.repo.releaseHit).toHaveBeenCalledWith(
      expect.objectContaining({ subjectKey: 'm:1001' }),
      'token-1',
    );
  });
});

describe('defaultBanWatchDailyDeps', () => {
  it('with the flag Off asks Meetup nothing and reads no ban', async () => {
    const meetup = fakeMeetup();
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), [member('1001')]);
    expect(meetup.bodies).toEqual([]);
    expect(fakes.token).not.toHaveBeenCalled();
    expect(fakes.banInstance).not.toHaveBeenCalled();
    expect(fakes.listAll).not.toHaveBeenCalled();
    expect(fakes.guildMemberFetch).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('reads stored links and the server by id, and alerts once for one person', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    fakes.listAll.mockResolvedValue([
      { discordUserId: DISCORD, meetupId: '3003', meetupName: 'Test Person' },
      { discordUserId: '222222222222222222', meetupId: '4004' },
    ]);
    fakes.guildMemberFetch.mockReset().mockResolvedValue({});
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(defaultBanWatchDailyDeps(client), []);
    expect(result).toMatchObject({ links: 1, server: 1 });
    // Asked of Discord: the one banned Discord id, nobody else.
    expect(fakes.guildMemberFetch).toHaveBeenCalledTimes(1);
    expect(fakes.guildMemberFetch).toHaveBeenCalledWith({
      user: DISCORD,
      force: true,
    });
    const verify = fakes.logAlert.mock.calls
      .map(([, entry]) => entry)
      .filter((entry) => entry.description?.includes(DISCORD));
    expect(verify).toHaveLength(1);
    expect(JSON.stringify(verify)).not.toMatch(/Test Person/);
  });

  it('a banned Discord id in the server with no link is alerted as in the server', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    fakes.guildMemberFetch.mockReset().mockResolvedValue({});
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(defaultBanWatchDailyDeps(client), []);
    expect(result.server).toBe(1);
    expect(
      fakes.logAlert.mock.calls.map(([, entry]) => entry.description),
    ).toContainEqual(
      expect.stringContaining(
        `Discord user ${DISCORD} is in the Discord server.`,
      ),
    );
  });

  it('only ever reads from Meetup: every request is a query, never a mutation', async () => {
    fakes.stage = 'leadership';
    const meetup = fakeMeetup();
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(defaultBanWatchDailyDeps(client), [
      member('1001'),
    ]);
    expect(result).toMatchObject({
      roster: 1,
      rsvp: 1,
      pending: 1,
      pendingRead: 'ok',
    });
    // One RSVP read for the banned id on the roster, one pending page.
    expect(meetup.bodies).toHaveLength(2);
    for (const body of meetup.bodies) {
      expect(body.query.trimStart().startsWith('query')).toBe(true);
      expect(body.query).not.toMatch(/\bmutation\b/i);
    }
    expect(meetup.bodies[0].variables.memberIds).toEqual([1001]);
    expect(meetup.bodies[1].query).toContain('[PENDING, UNAPPROVED]');
    // The stored organizer credential, never refreshed by force.
    for (const [options] of fakes.token.mock.calls) {
      expect(options).toEqual({ client });
    }
  });

  it('skips a member Meetup fails on and reads the ones after it', async () => {
    fakes.stage = 'leadership';
    const meetup = fakeMeetup([1001]);
    const ids = ['1001', '1002', '1003'];
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ids, discordIds: [], names: [] },
    ]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(
      defaultBanWatchDailyDeps(client),
      ids.map(member),
    );
    expect(result).toMatchObject({ rsvp: 2, rsvpRead: 'partial' });
    expect(
      meetup.bodies
        .filter((body) => body.query.includes('rsvps'))
        .map((body) => body.variables.memberIds),
    ).toEqual([[1001], [1002], [1003]]);
    expect(fakes.repo.noteRsvpReads).toHaveBeenCalledWith({
      candidates: ids,
      read: ['1002', '1003'],
      failed: ['1001'],
    });
  });

  it('an answer without the member is a failed read, not "no RSVPs"', async () => {
    fakes.stage = 'leadership';
    fakeMeetup([], [1001]);
    const row = {
      banId: 7,
      source: 'rsvp',
      subjectKey: 'm:1001:e:501',
      reason: 'meetup-id',
      seenAt: new Date('2026-12-20T12:00:00Z'),
    };
    fakes.repo.unpostedHits.mockResolvedValue([row]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(
      defaultBanWatchDailyDeps(client),
      ['1001', '1002'].map(member),
    );
    expect(result).toMatchObject({ rsvp: 1, rsvpRead: 'partial', dropped: 0 });
    expect(fakes.repo.noteRsvpReads).toHaveBeenCalledWith({
      candidates: ['1001', '1002'],
      read: ['1002'],
      failed: ['1001'],
    });
    // So their held alert is not dropped: it goes out with its day.
    expect(fakes.repo.settleHits).not.toHaveBeenCalled();
    expect(
      fakes.logAlert.mock.calls.map(([, entry]) => entry.description),
    ).toContainEqual(
      expect.stringContaining(
        'Meetup member 1001 had an RSVP for an upcoming event on 20 December 2026 (UTC).',
      ),
    );
    expect(fakes.logged.join('\n')).not.toContain('1001');
  });

  it('logs no member id when an RSVP read fails, nor when it has for days', async () => {
    fakes.stage = 'leadership';
    const id = '918273645';
    fakeMeetup([Number(id)]);
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: [id], discordIds: [], names: [] },
    ]);
    fakes.repo.noteRsvpReads.mockResolvedValue(new Map([[id, 3]]));
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), [member(id)]);
    expect(fakes.logged).toContainEqual(
      expect.stringContaining('an RSVP read failed'),
    );
    expect(fakes.logged).toContainEqual(
      expect.stringMatching(/on ban 7 .*3 runs in a row; moving past them/),
    );
    expect(fakes.logged.join('\n')).not.toContain(id);
  });

  it('waits at most 8 seconds for one Meetup request', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { defaultBanWatchDailyDeps } = await dailyModule();
      const deps = defaultBanWatchDailyDeps(client);
      const waits = async (read: () => Promise<unknown>) => {
        timeout.mockClear();
        await read().catch(() => undefined);
        return timeout.mock.calls.map(([ms]) => ms);
      };
      expect(
        await waits(() => deps.upcomingRsvpsOf(['1001'], new Date())),
      ).toEqual([8000]);
      expect(await waits(() => deps.fetchPending())).toEqual([8000]);
      expect(await waits(() => deps.goneFromGroup(['1001']))).toEqual([8000]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('one member whose RSVPs never come is given up on, and the next is asked', async () => {
    const { GqlMeetupClient } =
      await import('../../../../src/lib/client/meetup/gqlClient.js');
    const read = vi
      .spyOn(GqlMeetupClient.prototype, 'getMemberRsvpEvents')
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue([]);
    vi.useFakeTimers();
    try {
      const { defaultBanWatchDailyDeps } = await dailyModule();
      const run = defaultBanWatchDailyDeps(client).upcomingRsvpsOf(
        ['1001', '1002'],
        new Date(),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await run).toEqual({
        rsvps: [],
        read: ['1002'],
        failed: ['1001'],
      });
      // And told to ask for no further page.
      expect(read.mock.calls[0][3]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
      read.mockRestore();
    }
  });

  it('asks Meetup by id about someone missing from the roster, and marks only who left', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const seen = (id: string) => ({
      banId: 7,
      source: 'roster',
      subjectKey: `m:${id}`,
      reason: 'meetup-id',
      left: false,
    });
    const ids = ['1001', '1002', '1003', '1004'];
    fakes.repo.sightings.mockResolvedValue(ids.map(seen));
    const { GqlMeetupClient } =
      await import('../../../../src/lib/client/meetup/gqlClient.js');
    const joinTime = '2020-01-01T00:00:00Z';
    const byId = vi
      .spyOn(GqlMeetupClient.prototype, 'getGroupMembershipsByIds')
      .mockResolvedValue(
        new Map([
          ['1001', { status: 'ACTIVE', joinTime }],
          ['1002', { status: 'REMOVED', joinTime }],
          // An organizer, and 1003 is not in the answer at all.
          ['1004', { status: 'LEADER', joinTime }],
        ]),
      );
    try {
      const { defaultBanWatchDailyDeps, runBanWatchDaily } =
        await dailyModule();
      await runBanWatchDaily(defaultBanWatchDailyDeps(client), [member('5')]);
      expect(byId).toHaveBeenCalledWith(ids);
      expect(fakes.repo.markLeft.mock.calls).toEqual([
        ['group', ['1002'], BEGAN],
      ]);
    } finally {
      byId.mockRestore();
    }
  });

  it('without an organizer token nobody is taken to have left the group', async () => {
    fakes.stage = 'leadership';
    fakes.token.mockResolvedValue(undefined);
    fakes.repo.sightings.mockResolvedValue([
      {
        banId: 7,
        source: 'roster',
        subjectKey: 'm:1001',
        reason: 'meetup-id',
        left: false,
      },
    ]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const deps = defaultBanWatchDailyDeps(client);
    await expect(deps.goneFromGroup(['1001'])).rejects.toThrow();
    await runBanWatchDaily(deps, [member('5')]);
    expect(fakes.repo.markLeft).not.toHaveBeenCalled();
  });

  it('an organizer token that never comes ends the RSVP read, after 10 seconds', async () => {
    fakes.token.mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      const { defaultBanWatchDailyDeps } = await dailyModule();
      const state = { outcome: 'waiting' };
      defaultBanWatchDailyDeps(client)
        .upcomingRsvpsOf(['1001'], new Date())
        .then(
          () => {
            state.outcome = 'answered';
          },
          () => {
            state.outcome = 'gave up';
          },
        );
      await vi.advanceTimersByTimeAsync(9999);
      expect(state.outcome).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(state.outcome).toBe('gave up');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads no further page of join requests once it is stopped', async () => {
    const { GqlMeetupClient } =
      await import('../../../../src/lib/client/meetup/gqlClient.js');
    const stop = new AbortController();
    const page = vi
      .spyOn(GqlMeetupClient.prototype, 'getGroupMembershipsByStatus')
      .mockImplementation(async () => {
        stop.abort();
        return {
          pageInfo: {
            hasNextPage: true,
            hasPreviousPage: false,
            startCursor: 'first',
            endCursor: 'next',
          },
          totalCount: 2,
          edges: [{ node: member('1002') }],
        };
      });
    try {
      const { defaultBanWatchDailyDeps } = await dailyModule();
      const deps = defaultBanWatchDailyDeps(client);
      expect(await deps.fetchPending(stop.signal)).toBeUndefined();
      expect(page).toHaveBeenCalledTimes(1);
    } finally {
      page.mockRestore();
    }
  });

  it('stores what it finds before it posts it, ids only, and nothing with the flag Off', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const deps = defaultBanWatchDailyDeps(client);
    await runBanWatchDaily(deps, [member('1001')]);
    expect(fakes.repo.storeHits.mock.calls.flat(2)).toEqual([
      {
        banId: 7,
        source: 'roster',
        subjectKey: 'm:1001',
        reason: 'meetup-id',
        seenAt: BEGAN,
      },
      {
        banId: 7,
        source: 'rsvp',
        subjectKey: 'm:1001:e:501',
        reason: 'meetup-id',
        seenAt: BEGAN,
      },
      {
        banId: 7,
        source: 'pending',
        subjectKey: 'm:1002',
        reason: 'meetup-id',
        seenAt: BEGAN,
      },
    ]);
    // One time for the whole run, read once, when it began.
    expect(fakes.repo.clock).toHaveBeenCalledTimes(1);
    expect(fakes.repo.storeHits.mock.invocationCallOrder[0]).toBeLessThan(
      fakes.logAlert.mock.invocationCallOrder[0],
    );
    fakes.repo.storeHits.mockClear();
    fakes.stage = 'off';
    await deps.store(
      [
        {
          source: 'roster',
          match: { banId: 7, reason: 'meetup-id' },
          subject: { meetupId: '1001' },
        },
      ],
      BEGAN,
    );
    expect(fakes.repo.storeHits).not.toHaveBeenCalled();
  });

  it('holds a whole run to one limit of ten alerts and one summary', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const ids = Array.from({ length: 12 }, (_, i) => String(2001 + i));
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: [...ids, '1002'], discordIds: [], names: [] },
    ]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), ids.map(member));
    const titles = fakes.logAlert.mock.calls.map(([, entry]) => entry.title);
    expect(titles).toHaveLength(11);
    expect(titles[10]).toBe('Ban watch: more hits than usual');
  });

  it('drops a held alert for someone Discord says is not in the server', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const seenAt = new Date('2026-12-20T12:00:00Z');
    const row = {
      banId: 7,
      source: 'verify',
      subjectKey: `d:${DISCORD}`,
      reason: 'discord-id',
      seenAt,
    };
    fakes.repo.unpostedHits.mockResolvedValue([row]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), []);
    expect(fakes.repo.settleHits).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining(row),
    ]);
    expect(
      fakes.logAlert.mock.calls.filter(([, entry]) =>
        entry.description?.includes(DISCORD),
      ),
    ).toEqual([]);
  });

  it('says the RSVP read failed when there is no organizer token, and blames no member', async () => {
    fakes.stage = 'leadership';
    const meetup = fakeMeetup();
    fakes.token.mockResolvedValue(undefined);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const result = await runBanWatchDaily(defaultBanWatchDailyDeps(client), [
      member('1001'),
    ]);
    expect(result).toMatchObject({
      roster: 1,
      rsvpRead: 'failed',
      pendingRead: 'unavailable',
    });
    expect(meetup.bodies).toEqual([]);
    expect(fakes.repo.noteRsvpReads).not.toHaveBeenCalled();
    expect(fakes.repo.setRsvpCursor).not.toHaveBeenCalled();
  });

  it('marks as left only someone Discord clearly says is not in the server', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    fakes.repo.sightings.mockResolvedValue([
      {
        banId: 7,
        source: 'verify',
        subjectKey: `d:${DISCORD}`,
        reason: 'discord-id',
        left: false,
      },
    ]);
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const run = () => runBanWatchDaily(defaultBanWatchDailyDeps(client), []);
    await run();
    expect(fakes.repo.markLeft.mock.calls).toEqual([
      ['server', [DISCORD], BEGAN],
    ]);
    fakes.repo.markLeft.mockClear();
    fakes.guildMemberFetch.mockReset().mockRejectedValue(new Error('hiccup'));
    await run();
    expect(fakes.repo.markLeft).not.toHaveBeenCalled();
  });

  it('one Discord error loses only that id', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const three = [DISCORD, '222222222222222222', '333333333333333333'];
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ['9001'], discordIds: three, names: [] },
    ]);
    fakes.guildMemberFetch
      .mockReset()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('discord hiccup'))
      .mockResolvedValueOnce({});
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    const deps = defaultBanWatchDailyDeps(client);
    const result = await runBanWatchDaily(deps, []);
    expect(result.server).toBe(2);
    expect(fakes.repo.setServerCursor).toHaveBeenCalledWith(three[2]);

    fakes.guildMemberFetch
      .mockReset()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('discord hiccup'))
      .mockResolvedValueOnce({});
    expect(await deps.inServer(three)).toEqual({
      found: [three[0], three[2]],
      // An error is not an answer: only a clear "unknown member" is absent.
      absent: [],
      asked: three,
      failed: 1,
    });
  });

  it('a Discord read that never answers is given up on, and the walk has a time limit', async () => {
    vi.useFakeTimers();
    try {
      const { BAN_WATCH_SERVER_WALK_MS, defaultBanWatchDailyDeps } =
        await dailyModule();
      fakes.guildMemberFetch
        .mockReset()
        .mockReturnValue(new Promise(() => undefined));
      const many = Array.from({ length: 25 }, (_, i) =>
        String(111111111111111100n + BigInt(i)),
      );
      const started = Date.now();
      const run = defaultBanWatchDailyDeps(client).inServer(many);
      await vi.runAllTimersAsync();
      const answer = await run;
      expect(answer.found).toEqual([]);
      expect(answer.absent).toEqual([]);
      expect(answer.asked.length).toBeGreaterThan(1);
      expect(answer.asked.length).toBeLessThan(many.length);
      expect(answer.failed).toBe(answer.asked.length);
      expect(Date.now() - started).toBeLessThan(BAN_WATCH_SERVER_WALK_MS * 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the RSVP walk stops asking once its time is up, and says who it reached', async () => {
    fakes.stage = 'leadership';
    const { BAN_WATCH_RSVP_WALK_MS, defaultBanWatchDailyDeps } =
      await dailyModule();
    const meetup = fakeMeetup();
    const clock = vi.spyOn(Date, 'now');
    const base = 1_700_000_000_000;
    try {
      // Each member takes a little over half of the walk's time.
      clock.mockImplementation(
        () =>
          base +
          meetup.bodies.length * Math.ceil(BAN_WATCH_RSVP_WALK_MS / 2 + 1),
      );
      const answer = await defaultBanWatchDailyDeps(client).upcomingRsvpsOf(
        ['1001', '1002', '1003', '1004'],
        new Date(base),
      );
      expect(answer.read).toEqual(['1001', '1002']);
      expect(answer.failed).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('stops posting mid-batch when the run is cancelled', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const cancel = new AbortController();
    fakes.logAlert.mockImplementation(async () => {
      cancel.abort();
      return true;
    });
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(
      defaultBanWatchDailyDeps(client),
      [member('1001'), member('1002')],
      cancel.signal,
    );
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.repo.markHitPosted).toHaveBeenCalledTimes(1);
  });

  it('sends every alert of a run to the bot alerts channel', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), [member('1001')]);
    expect(fakes.logAlert).toHaveBeenCalledTimes(3);
    expect(fakes.logActivity).not.toHaveBeenCalled();
    expect(fakes.logModeration).not.toHaveBeenCalled();
    const text = JSON.stringify(fakes.logAlert.mock.calls.map(([, e]) => e));
    expect(text).not.toMatch(/Other Human|<@|@everyone|@here/);
  });

  it('compares a held name match with the name stored for the link, and shows or logs it nowhere', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ['1001'], discordIds: [], names: ['Test Person'] },
    ]);
    fakes.repo.unpostedHits.mockResolvedValue([
      {
        banId: 7,
        source: 'verify',
        subjectKey: `d:${DISCORD}`,
        reason: 'name',
        otherId: '2002',
        seenAt: new Date('2026-12-20T12:00:00Z'),
      },
    ]);
    fakes.listAll.mockResolvedValue([
      { discordUserId: DISCORD, meetupId: '2002', meetupName: 'Test Person' },
      { discordUserId: '222222222222222222', meetupId: null, meetupName: null },
    ]);
    fakes.guildMemberFetch.mockReset().mockResolvedValue({});
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), [member('5')]);
    const about = fakes.logAlert.mock.calls
      .map(([, entry]) => entry)
      .filter((entry) => entry.description?.includes(DISCORD));
    expect(about).toHaveLength(1);
    expect(about[0].title).toMatch(/^Check/);
    expect(about[0].description).toContain('is in the Discord server');
    for (const said of [
      about,
      fakes.repo.storeHits.mock.calls,
      fakes.repo.claimHit.mock.calls,
      fakes.logged,
    ]) {
      expect(JSON.stringify(said)).not.toMatch(/Test Person/);
    }
  });

  it('offers again the stored hits that were never posted', async () => {
    fakes.stage = 'leadership';
    fakeMeetup();
    fakes.repo.watchList.mockResolvedValue([
      { banId: 7, meetupIds: ['1001'], discordIds: [], names: [] },
    ]);
    fakes.repo.unpostedHits.mockResolvedValue([
      {
        banId: 7,
        source: 'verify',
        subjectKey: `d:${DISCORD}`,
        reason: 'meetup-id',
        otherId: '1001',
        seenAt: new Date('2026-12-20T12:00:00Z'),
      },
    ]);
    fakes.guildMemberFetch.mockReset().mockRejectedValue(new Error('hiccup'));
    const { defaultBanWatchDailyDeps, runBanWatchDaily } = await dailyModule();
    await runBanWatchDaily(defaultBanWatchDailyDeps(client), []);
    const verify = fakes.logAlert.mock.calls
      .map(([, entry]) => entry)
      .find((entry) => entry.description?.includes('tried to verify'));
    expect(verify?.description).toContain(`Discord user ${DISCORD}`);
    expect(verify?.description).toContain('on 20 December 2026 (UTC)');
    expect(verify?.fields).toContainEqual({
      name: 'Meetup id',
      value: '1001',
      inline: true,
    });
  });
});

describe('productionBanLiveDeps', () => {
  it('with the flag Off reads no ban and posts nothing', async () => {
    const { checkBanLive, productionBanLiveDeps } = await liveModule();
    await checkBanLive(productionBanLiveDeps(client), 'verify', {
      meetupId: '1001',
      discordId: DISCORD,
    });
    expect(fakes.flagGet).toHaveBeenCalledWith('ban-watch');
    expect(fakes.banInstance).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('alerts once per verify to the bot alerts channel, and reads the flag and list once a minute', async () => {
    fakes.stage = 'leadership';
    const { checkBanLive, productionBanLiveDeps } = await liveModule();
    await checkBanLive(productionBanLiveDeps(client), 'verify', {
      meetupId: '1001',
      discordId: DISCORD,
      name: 'Test Person',
    });
    await checkBanLive(productionBanLiveDeps(client), 'server-join', {
      discordId: '222222222222222222',
    });
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.logAlert.mock.calls[0][0]).toBe(client);
    expect(JSON.stringify(fakes.logAlert.mock.calls[0][1])).not.toMatch(
      /Test Person/,
    );
    expect(fakes.logActivity).not.toHaveBeenCalled();
    expect(fakes.logModeration).not.toHaveBeenCalled();
    expect(fakes.repo.watchList).toHaveBeenCalledTimes(1);
    expect(fakes.repo.markLeft.mock.calls).toEqual([
      ['server', ['222222222222222222']],
    ]);
  });

  it('someone leaving the server touches a ban row only with the flag on', async () => {
    const off = await liveModule();
    await off.noteServerLeave(off.productionBanLiveDeps(client), DISCORD);
    expect(fakes.banInstance).not.toHaveBeenCalled();
    vi.resetModules();
    fakes.stage = 'leadership';
    const on = await liveModule();
    await on.noteServerLeave(on.productionBanLiveDeps(client), DISCORD);
    expect(fakes.repo.markLeft.mock.calls).toEqual([['server', [DISCORD]]]);
    expect(fakes.logged.join('\n')).not.toContain(DISCORD);
  });
});
