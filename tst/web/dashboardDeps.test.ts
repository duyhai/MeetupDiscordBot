import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BASE_DISCORD_BOT_URL, SERVER_ROLES } from '../../src/constants.js';
import {
  dashboardDisabledReason,
  dashboardOrigin,
  dashboardPageDeps,
  dashboardRebuildCache,
  dashboardRouterFromEnv,
  manualRebuildDeps,
  setDashboardClient,
} from '../../src/web/dashboardDeps.js';
import {
  defaultBuildJobDeps,
  requestRebuild,
} from '../../src/lib/reports/buildJob.js';
import { BUILD_LEASE_KEY } from '../../src/lib/reports/buildLease.js';
import { ApplicationCache } from '../../src/util/cache.js';
import { signSessionId } from '../../src/web/session.js';
import {
  CacheTimeoutError,
  DASHBOARD_CACHE_TIMEOUT_MS,
} from '../../src/web/timedCache.js';
import { FakeCache } from './fakeCache.js';
import { DashboardUnavailableError } from '../../src/web/roleGate.js';
import {
  createDashboardRouter,
  protectedRouteList,
} from '../../src/web/dashboardRouter.js';
import { organizerLoginDeps } from '../../src/web/organizerLoginDeps.js';
import { closeServers, serve } from './dashboardHarness.js';
import { PostgresBanRepository } from '../../src/lib/repositories/postgresBanRepository.js';
import { productionFeatures } from '../../src/lib/features/service.js';
import { renderHomeReports } from '../../src/web/routes/home.js';
import { html } from '../../src/web/html.js';
import { promotionCandidates } from '../../src/lib/hosts/promotionCandidates.js';
import { withOrganizerMeetup } from '../../src/lib/reports/organizerMeetup.js';
import { GqlMeetupClient } from '../../src/lib/client/meetup/gqlClient.js';
import { Period, periodKey } from '../../src/lib/reports/period.js';
import { PostgresEventRequestRepository } from '../../src/lib/repositories/postgresEventRequestRepository.js';
import { PostgresIdentityRepository } from '../../src/lib/repositories/postgresIdentityRepository.js';
import { PostgresMemberRepository } from '../../src/lib/repositories/postgresMemberRepository.js';
import { PostgresNoShowWorkspaceRepository } from '../../src/lib/repositories/postgresNoShowWorkspaceRepository.js';
import { PostgresPromotedHostRepository } from '../../src/lib/repositories/postgresPromotedHostRepository.js';
import { PostgresRetentionRepository } from '../../src/lib/repositories/postgresRetentionRepository.js';
import { PostgresSnapshotRepository } from '../../src/lib/repositories/postgresSnapshotRepository.js';
import { PostgresSuspensionRepository } from '../../src/lib/repositories/postgresSuspensionRepository.js';
import type { DashboardPageDeps } from '../../src/web/routes/dashboardPages.js';

vi.mock('../../src/web/organizerLoginDeps.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/web/organizerLoginDeps.js')
    >();
  return { ...actual, organizerLoginDeps: vi.fn(actual.organizerLoginDeps) };
});

vi.mock('../../src/util/cache.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/util/cache.js')>();
  return { ...actual, ApplicationCache: vi.fn(actual.ApplicationCache) };
});

vi.mock('../../src/lib/reports/buildJob.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/lib/reports/buildJob.js')>();
  return {
    ...actual,
    defaultBuildJobDeps: vi.fn(),
    requestRebuild: vi.fn(actual.requestRebuild),
  };
});

vi.mock('../../src/lib/reports/organizerMeetup.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/lib/reports/organizerMeetup.js')
    >();
  return { ...actual, withOrganizerMeetup: vi.fn(actual.withOrganizerMeetup) };
});

vi.mock('../../src/web/dashboardRouter.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/web/dashboardRouter.js')>();
  return {
    ...actual,
    createDashboardRouter: vi.fn(actual.createDashboardRouter),
  };
});

vi.mock('../../src/web/routes/home.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/web/routes/home.js')>();
  return { ...actual, renderHomeReports: vi.fn(actual.renderHomeReports) };
});

vi.mock(
  '../../src/lib/hosts/promotionCandidates.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../src/lib/hosts/promotionCandidates.js')
      >();
    return { ...actual, promotionCandidates: vi.fn() };
  },
);

vi.mock('../../src/lib/features/service.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/lib/features/service.js')>();
  return { ...actual, productionFeatures: vi.fn(actual.productionFeatures) };
});

afterEach(closeServers);

const appWith = (env: Record<string, string | undefined>) => {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/dashboard', dashboardRouterFromEnv(env));
  return serve(app);
};

describe('dashboardRouterFromEnv', () => {
  it('serves a not-configured page when the session secret is missing', async () => {
    const res = await (await appWith({})).get('/dashboard/login');
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('not set up yet');
    expect(res.text).toContain('<h1>Not available</h1>');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain(
      "frame-ancestors 'none'",
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('refuses a session secret shorter than 32 characters', async () => {
    const res = await (
      await appWith({ DASHBOARD_SESSION_SECRET: 'short' })
    ).get('/dashboard/login');
    expect(res.status).toBe(503);
  });

  it('serves the login page when configured', async () => {
    const res = await (
      await appWith({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) })
    )
      .get('/dashboard/login')
      .set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in with Discord');
  });

  it('registers the organizer login routes behind the session gate', () => {
    const router = dashboardRouterFromEnv({
      DASHBOARD_SESSION_SECRET: 'k'.repeat(48),
    });
    expect(protectedRouteList(router)).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/organizer-login' },
        { method: 'post', path: '/organizer-login/start' },
        { method: 'get', path: '/organizer-login/complete' },
        { method: 'get', path: '/link/meetup/start' },
        { method: 'get', path: '/link/meetup/complete' },
      ]),
    );
  });

  it('passes the same organizer deps credentialStatus to the router as organizerLoginStatus', () => {
    vi.mocked(organizerLoginDeps).mockClear();
    vi.mocked(createDashboardRouter).mockClear();
    dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
    expect(organizerLoginDeps).toHaveBeenCalledTimes(1);
    const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
    const built = vi.mocked(organizerLoginDeps).mock.results[0]
      .value as ReturnType<typeof organizerLoginDeps>;
    expect(deps.organizerLoginStatus).toBeDefined();
    expect(deps.organizerLoginStatus).toBe(built.credentialStatus);
    expect(deps.settingsCards).toBeDefined();
  });

  it('redirects plain HTTP to HTTPS when the origin is HTTPS', async () => {
    expect(dashboardOrigin()).toBe('https://1.5genasians.org');
    const res = await (
      await appWith({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) })
    ).get('/dashboard/login');
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe(
      'https://1.5genasians.org/dashboard/login',
    );
  });
});

describe('dashboardPageDeps', () => {
  it('registers the sessions page and its revoke action behind the gate', () => {
    const router = dashboardRouterFromEnv({
      DASHBOARD_SESSION_SECRET: 'k'.repeat(48),
    });
    expect(protectedRouteList(router)).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/sessions' },
        { method: 'post', path: '/sessions/revoke' },
      ]),
    );
  });

  it('the Leadership check fails closed before Discord is ready', async () => {
    setDashboardClient(undefined);
    await expect(
      dashboardPageDeps().isLeadership('123456789012345678'),
    ).rejects.toBeInstanceOf(DashboardUnavailableError);
  });

  it('the Leadership check asks Discord live for the Leadership role only', async () => {
    const fetchMember = vi.fn().mockResolvedValue({
      roles: { cache: new Map([[SERVER_ROLES.moderator, {}]]) },
    });
    setDashboardClient({
      guilds: {
        fetch: vi.fn().mockResolvedValue({ members: { fetch: fetchMember } }),
      },
    } as never);
    try {
      await expect(
        dashboardPageDeps().isLeadership('123456789012345678'),
      ).resolves.toBe(false);
      expect(fetchMember).toHaveBeenCalledWith({
        user: '123456789012345678',
        force: true,
      });
    } finally {
      setDashboardClient(undefined);
    }
  });

  it('the check-in link on an event asks the check-in switch, as leadership', async () => {
    const enabled = vi.spyOn(productionFeatures(), 'enabled');
    try {
      for (const on of [false, true]) {
        enabled.mockResolvedValue(on);
        // eslint-disable-next-line no-await-in-loop -- one after another
        expect(await dashboardPageDeps().checkinOn?.()).toBe(on);
      }
      expect(enabled).toHaveBeenLastCalledWith('check-in', {
        meetupMemberId: '',
        leadership: true,
      });
    } finally {
      enabled.mockRestore();
    }
  });

  it('registers the Hall of Fame pages and the refresh action behind the gate', () => {
    const router = dashboardRouterFromEnv({
      DASHBOARD_SESSION_SECRET: 'k'.repeat(48),
    });
    expect(protectedRouteList(router)).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/hall-of-fame' },
        { method: 'get', path: '/hall-of-fame/:period' },
        { method: 'post', path: '/reports/:period/refresh' },
      ]),
    );
  });

  it('a refresh before Discord is ready answers unavailable without building deps', async () => {
    setDashboardClient(undefined);
    vi.mocked(defaultBuildJobDeps).mockClear();
    await expect(
      dashboardPageDeps().rebuild(
        { year: 2026, month: 9 },
        '123456789012345678',
      ),
    ).resolves.toMatchObject({ status: 'unavailable' });
    expect(defaultBuildJobDeps).not.toHaveBeenCalled();
  });

  it('a refresh builds the job deps for the ready client, and a deps failure rejects', async () => {
    const client = { tag: 'client' };
    setDashboardClient(client as never);
    try {
      vi.mocked(defaultBuildJobDeps).mockResolvedValue({
        cache: ApplicationCache,
        now: () => new Date(),
      } as never);
      // A non-Discord requester is refused before any cache read.
      await expect(
        dashboardPageDeps().rebuild({ year: 2026, month: 9 }, 'job'),
      ).resolves.toMatchObject({ status: 'bad-requester' });
      expect(defaultBuildJobDeps).toHaveBeenLastCalledWith(client);
      // A deps failure rejects; the route turns that into refresh=error.
      vi.mocked(defaultBuildJobDeps).mockRejectedValueOnce(new Error('no db'));
      await expect(
        dashboardPageDeps().rebuild(
          { year: 2026, month: 9 },
          '123456789012345678',
        ),
      ).rejects.toThrow('no db');
    } finally {
      setDashboardClient(undefined);
    }
  });

  it('the audit is a no-op without a Discord client', async () => {
    setDashboardClient(undefined);
    await expect(
      dashboardPageDeps().audit({ title: 't', description: 'd' }),
    ).resolves.toBe(false);
  });
});

const REQUESTER = '123456789012345678';
const SEPT = { year: 2026, month: 9 };

describe('dashboard cache timeouts', () => {
  const never = () => new Promise<never>(() => undefined);
  const hangingCache = () => ({
    get: never,
    set: never,
    exclusive_set: never,
    set_existing: never,
    remove: never,
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(ApplicationCache).mockReset();
  });

  it('the production dashboard cache is timed', async () => {
    vi.mocked(ApplicationCache).mockResolvedValue(hangingCache() as never);
    const started = Date.now();
    const res = await (
      await appWith({ DASHBOARD_SESSION_SECRET: 's'.repeat(48) })
    )
      .get('/dashboard/login')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', `dash_sid=${signSessionId('sid', 's'.repeat(48))}`);
    expect(res.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(DASHBOARD_CACHE_TIMEOUT_MS + 500);
  });

  it('the sessions page store uses the same timed cache', async () => {
    vi.useFakeTimers();
    vi.mocked(ApplicationCache).mockResolvedValue(hangingCache() as never);
    const store = await dashboardPageDeps().sessionStore();
    const pending = store.revokeUser('123456789012345678');
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(DASHBOARD_CACHE_TIMEOUT_MS);
    await expect(pending).rejects.toBeInstanceOf(CacheTimeoutError);
  });

  it('the rebuild cache times out and releases a lease granted late', async () => {
    vi.useFakeTimers();
    class LateLease extends FakeCache {
      override exclusive_set(key: string, value: string, ttl?: number) {
        return new Promise<boolean>((resolve) => {
          setTimeout(() => {
            resolve(super.exclusive_set(key, value, ttl));
          }, DASHBOARD_CACHE_TIMEOUT_MS + 1_000);
        });
      }
    }
    const inner = new LateLease();
    vi.mocked(ApplicationCache).mockResolvedValue(inner as never);
    const cache = await dashboardRebuildCache();
    const pending = cache.exclusive_set(BUILD_LEASE_KEY, 'late', 60);
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(DASHBOARD_CACHE_TIMEOUT_MS);
    await expect(pending).rejects.toBeInstanceOf(CacheTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(inner.values.has(BUILD_LEASE_KEY)).toBe(false);
  });

  it('a refresh hands requestRebuild the manual rebuild deps (timed request phase, untimed build)', async () => {
    setDashboardClient({ tag: 'client' } as never);
    try {
      vi.mocked(defaultBuildJobDeps).mockResolvedValue({
        cache: ApplicationCache,
        now: () => new Date('2026-10-05T16:15:00Z'),
      } as never);
      vi.mocked(requestRebuild).mockClear();
      vi.mocked(requestRebuild).mockResolvedValueOnce({
        status: 'busy',
        message: 'm',
      });
      await dashboardPageDeps().rebuild(SEPT, REQUESTER);
      expect(requestRebuild).toHaveBeenCalledTimes(1);
      const [deps, period, by] = vi.mocked(requestRebuild).mock.calls[0];
      /* eslint-disable @typescript-eslint/unbound-method -- identity checks only */
      expect(deps.cache).toBe(dashboardRebuildCache);
      expect(deps.backgroundCache).toBe(ApplicationCache);
      /* eslint-enable @typescript-eslint/unbound-method */
      expect(period).toEqual(SEPT);
      expect(by).toBe(REQUESTER);
    } finally {
      setDashboardClient(undefined);
    }
  });

  it('a refresh against a hanging Redis rejects with CacheTimeoutError after the dashboard deadline', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-05T16:15:00Z') });
    vi.mocked(ApplicationCache).mockResolvedValue(hangingCache() as never);
    // The job's own deps use the untimed shared cache, as production does.
    vi.mocked(defaultBuildJobDeps).mockResolvedValue({
      cache: ApplicationCache,
      now: () => new Date(),
      newLeaseValue: () => 'lease',
    } as never);
    setDashboardClient({ tag: 'client' } as never);
    try {
      let outcome: unknown = 'pending';
      dashboardPageDeps()
        .rebuild(SEPT, REQUESTER)
        .then(
          () => {
            outcome = 'resolved';
          },
          (error: unknown) => {
            outcome = error;
          },
        );
      await vi.advanceTimersByTimeAsync(DASHBOARD_CACHE_TIMEOUT_MS);
      expect(outcome).toBeInstanceOf(CacheTimeoutError);
    } finally {
      setDashboardClient(undefined);
    }
  });

  it('manual rebuilds time the request phase and run the build on the untimed cache', async () => {
    const jobDeps = { cache: ApplicationCache, now: () => new Date() };
    vi.mocked(defaultBuildJobDeps).mockResolvedValue(jobDeps as never);
    const deps = await manualRebuildDeps({} as never);
    /* eslint-disable @typescript-eslint/unbound-method -- identity checks only */
    // The request phase (refusal checks, cooldown, lease) is timed ...
    expect(deps.cache).toBe(dashboardRebuildCache);
    // ... the detached build and its lease release are not.
    expect(deps.backgroundCache).toBe(ApplicationCache);
    /* eslint-enable @typescript-eslint/unbound-method */
    // The job's own deps are copied, not changed: the daily job keeps no
    // background cache and stays on the untimed one (buildJob.test checks
    // defaultBuildJobDeps' cache by identity).
    expect(deps).not.toBe(jobDeps);
    expect(jobDeps).not.toHaveProperty('backgroundCache');
  });
});

describe('dashboardOrigin', () => {
  it('has no trailing slash or path, so it equals a browser Origin header', () => {
    expect(dashboardOrigin('https://example.herokuapp.com/')).toBe(
      'https://example.herokuapp.com',
    );
    expect(dashboardOrigin('https://example.herokuapp.com/some/path/')).toBe(
      'https://example.herokuapp.com',
    );
  });

  it('defaults to the configured bot URL origin', () => {
    const origin = dashboardOrigin();
    expect(origin).toBe(new URL(BASE_DISCORD_BOT_URL).origin);
    expect(origin.endsWith('/')).toBe(false);
  });
});

describe('dashboardDisabledReason', () => {
  it('reports a missing secret', () => {
    expect(dashboardDisabledReason({})).toBe(
      'DASHBOARD_SESSION_SECRET is not set',
    );
  });

  it('reports a short secret without echoing it', () => {
    const secret = 'topsecret-short';
    const reason = dashboardDisabledReason({
      DASHBOARD_SESSION_SECRET: secret,
    });
    expect(reason).toBe(
      'DASHBOARD_SESSION_SECRET is shorter than 32 characters',
    );
    expect(reason).not.toContain(secret);
  });

  it('returns undefined when the secret is long enough', () => {
    expect(
      dashboardDisabledReason({ DASHBOARD_SESSION_SECRET: 'k'.repeat(32) }),
    ).toBeUndefined();
  });
});

describe('the New hosts wiring', () => {
  it('hands Home the viewer the router gives it, roles and all', async () => {
    vi.mocked(createDashboardRouter).mockClear();
    vi.mocked(renderHomeReports).mockResolvedValueOnce({
      note: '',
      cards: html`<p>cards</p>`,
      counts: {},
    });
    dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
    const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
    const viewer = {
      userId: '123456789012345678',
      username: 'sample.leader',
      csrfToken: 'sample-token',
      staffRoles: ['leadership' as const],
    };
    await deps.homeReports?.(viewer);
    expect(vi.mocked(renderHomeReports).mock.calls.at(-1)?.[1]).toEqual(viewer);
  });

  it('the menu and Home share one set of counts, read from the right tables', async () => {
    const instance = (store: { instance: unknown }, made: object) =>
      vi
        .spyOn(store as { instance: () => unknown }, 'instance')
        .mockReturnValue(Promise.resolve(made));
    const countChangesSince = vi.fn().mockResolvedValue(3);
    const spies = [
      instance(PostgresNoShowWorkspaceRepository, {
        statusCounts: async (months: Period[]) =>
          new Map([[periodKey(months[months.length - 1]), { new: 4 }]]),
      }),
      instance(PostgresSuspensionRepository, {
        countEndingBy: async () => ({ count: 1, first: undefined }),
      }),
      instance(PostgresIdentityRepository, { countChangesSince }),
      instance(PostgresEventRequestRepository, {
        countByStatus: async () => new Map([['pending', 2]]),
      }),
      instance(PostgresPromotedHostRepository, {
        list: async () => [{ meetupMemberId: '7', active: true }],
      }),
    ];
    const list = {
      candidates: [{ meetupMemberId: '7' }, { meetupMemberId: '8' }],
      seen: new Map(),
      uncounted: 0,
    };
    vi.mocked(promotionCandidates).mockResolvedValue(list as never);
    try {
      vi.mocked(createDashboardRouter).mockClear();
      vi.mocked(renderHomeReports).mockResolvedValue(undefined);
      dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
      const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
      const others = {
        workspace: 4,
        suspensions: 1,
        identity: 3,
        hostRequests: 2,
      };
      // The Promotion page's list is not here yet, and is not started.
      expect(await deps.menuCounts?.all()).toEqual(others);
      expect(promotionCandidates).not.toHaveBeenCalled();
      await deps.homeReports?.({
        userId: '123456789012345678',
        username: 'sample.staff',
        csrfToken: 'sample-token',
      });
      const [pages, , counts] = vi.mocked(renderHomeReports).mock.calls.at(-1);
      expect(counts).toBe(deps.menuCounts);
      expect(pages.promotionReady?.()).toBeUndefined();
      // Once that page has read it, both count from it.
      await (pages as DashboardPageDeps).promotionCandidates();
      expect(pages.promotionReady?.()).toBe(list);
      expect(await deps.menuCounts?.all()).toEqual({
        ...others,
        hostPromotion: 1,
      });
      expect(countChangesSince).toHaveBeenCalledTimes(1);
      deps.menuCounts?.changed();
      await deps.menuCounts?.all();
      expect(countChangesSince).toHaveBeenCalledTimes(2);
    } finally {
      spies.forEach((spy) => {
        spy.mockRestore();
      });
      vi.mocked(renderHomeReports).mockReset();
      vi.mocked(promotionCandidates).mockReset();
    }
  });

  it("Home's came-back number is the Retention page's own list", async () => {
    const aggregates = vi.fn(async () => ({
      cohorts: [],
      months: [],
      years: [],
      dormancy: [],
      hosts: [],
      hostsOutside: 0,
    }));
    const store = vi
      .spyOn(PostgresRetentionRepository, 'instance')
      .mockResolvedValue({ aggregates } as never);
    const snapshot = vi
      .spyOn(PostgresSnapshotRepository, 'instance')
      .mockResolvedValue({
        hasFinishedFull: async () => true,
        lastFinishedRun: async () => undefined,
      } as never);
    try {
      const pages = dashboardPageDeps();
      expect(pages.retentionReady?.()).toBeUndefined();
      expect(aggregates).not.toHaveBeenCalled();
      const view = await pages.retention();
      expect(pages.retentionReady?.()).toBe(view);
    } finally {
      store.mockRestore();
      snapshot.mockRestore();
    }
  });

  it("hands the router the pages' own flag read, for the nav", async () => {
    const enabled = vi.fn().mockResolvedValue(true);
    vi.mocked(productionFeatures).mockReturnValue({
      enabled,
      decide: vi.fn(),
      forget: vi.fn(),
    });
    try {
      vi.mocked(createDashboardRouter).mockClear();
      dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
      const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
      expect(await deps.hostingPathOn?.()).toBe(true);
      expect(enabled).toHaveBeenCalledWith('hosting-path', {
        meetupMemberId: '',
        leadership: true,
      });
    } finally {
      vi.mocked(productionFeatures).mockReset();
    }
  });

  it('asks the ban-watch flag as leadership, for the pages and the nav', async () => {
    const enabled = vi.fn().mockResolvedValue(true);
    vi.mocked(productionFeatures).mockReturnValue({
      enabled,
      decide: vi.fn(),
      forget: vi.fn(),
    });
    try {
      vi.mocked(createDashboardRouter).mockClear();
      dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
      const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
      expect(await deps.banWatchOn?.()).toBe(true);
      expect(await dashboardPageDeps().banWatchOn?.()).toBe(true);
      expect(enabled.mock.calls).toEqual(
        Array(2).fill(['ban-watch', { meetupMemberId: '', leadership: true }]),
      );
    } finally {
      vi.mocked(productionFeatures).mockReset();
    }
  });

  it('hands the New members page every ban on the watch list', async () => {
    const bans = [
      { banId: 7, meetupIds: ['900'], discordIds: [], names: ['Sample Ann'] },
    ];
    const instance = vi
      .spyOn(PostgresBanRepository, 'instance')
      .mockResolvedValue({
        watchList: async () => bans,
      } as unknown as PostgresBanRepository);
    try {
      expect(await dashboardPageDeps().newMembers?.watchList()).toBe(bans);
    } finally {
      instance.mockRestore();
    }
  });

  it('asks the hosting-path flag as leadership, whoever they are on Meetup', async () => {
    const enabled = vi.fn().mockResolvedValue(true);
    vi.mocked(productionFeatures).mockReturnValue({
      enabled,
      decide: vi.fn(),
      forget: vi.fn(),
    });
    try {
      expect(await dashboardPageDeps().hostingPathOn?.()).toBe(true);
      expect(enabled).toHaveBeenCalledWith('hosting-path', {
        meetupMemberId: '',
        leadership: true,
      });
      enabled.mockResolvedValue(false);
      expect(await dashboardPageDeps().hostingPathOn?.()).toBe(false);
    } finally {
      vi.mocked(productionFeatures).mockReset();
    }
  });
});

describe('the wiring of Photo checks', () => {
  it('follows its own stored switch, not check-in, as leadership sees it', async () => {
    const enabled = vi.fn();
    vi.mocked(productionFeatures).mockReturnValue({ enabled } as never);
    try {
      const { photoChecks } = dashboardPageDeps();
      for (const answer of [false, true]) {
        enabled.mockResolvedValue(answer);
        // eslint-disable-next-line no-await-in-loop
        expect(await photoChecks?.on()).toBe(answer);
      }
      expect(enabled).toHaveBeenCalledWith('photo-checks', {
        meetupMemberId: '',
        leadership: true,
      });
      expect(enabled).not.toHaveBeenCalledWith('check-in', expect.anything());
    } finally {
      vi.mocked(productionFeatures).mockReset();
    }
  });

  it('takes nobody to have left when a row of the answer from Meetup is broken', async () => {
    // The real client, handed a made-up answer instead of Meetup's.
    const meetup = new GqlMeetupClient('made-up');
    const answer = (metadata: { status: string } | null) => ({
      groupByUrlname: {
        memberships: {
          pageInfo: { hasNextPage: false },
          edges: [
            { metadata: { status: 'ACTIVE' }, node: { id: '1001' } },
            { metadata, node: { id: '1002' } },
          ],
        },
      },
    });
    const request = vi.fn();
    (meetup as unknown as { client: unknown }).client = { request };
    vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
      run(meetup),
    );
    try {
      const { photoChecks } = dashboardPageDeps();
      const ask = () => photoChecks?.membersInGroup(['1001', '1002', '1003']);
      request.mockResolvedValue(answer({ status: 'BLOCKED' }));
      expect(await ask()).toEqual(new Set(['1001']));
      request.mockResolvedValue(answer(null));
      await expect(ask()).rejects.toThrow('unusable row');
    } finally {
      vi.mocked(withOrganizerMeetup).mockReset();
    }
  });
});

describe('the ban check at the staff door', () => {
  it("asks the shared ban list with the person's Discord id and linked Meetup id", async () => {
    const members = vi
      .spyOn(PostgresMemberRepository, 'instance')
      .mockResolvedValue({
        findByDiscordId: async (id: string) => {
          return { discordUserId: id, meetupId: '1044' };
        },
      } as never);
    const isBanned = vi.fn().mockResolvedValue(true);
    const bans = vi
      .spyOn(PostgresBanRepository, 'instance')
      .mockResolvedValue({ isBanned } as never);
    try {
      vi.mocked(createDashboardRouter).mockClear();
      dashboardRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48) });
      const deps = vi.mocked(createDashboardRouter).mock.calls[0][0];
      expect(await deps.isBanned('333333333333333333')).toBe(true);
      expect(isBanned.mock.calls).toEqual([
        [{ meetupIds: ['1044'], discordIds: ['333333333333333333'] }],
      ]);
    } finally {
      members.mockRestore();
      bans.mockRestore();
    }
  });
});

describe('the staff check behind Add an account or name', () => {
  const LEAD = '223456789012345678';
  const DISCORD = '333333333333333333';
  const MEETUP = '1044';

  /** The production wiring, with made-up answers from Discord, Meetup and the stored links. */
  async function warningsFor(
    kind: 'meetup' | 'discord',
    sources: { roles?: string[]; linked?: boolean; status?: string },
  ) {
    const fetchMember = vi.fn(async (_options: unknown) => ({
      roles: {
        cache: new Map((sources.roles ?? []).map((id) => [id, {}])),
      },
    }));
    const membership = vi.fn(
      async (ids: string[]) =>
        new Map(
          sources.status === undefined
            ? []
            : ids.map((id) => [id, { status: sources.status }]),
        ),
    );
    vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
      run({ getGroupMembershipsByIds: membership } as never),
    );
    const link = { discordUserId: DISCORD, meetupId: MEETUP };
    const row = (matches: boolean) => {
      return sources.linked && matches ? link : undefined;
    };
    const members = vi
      .spyOn(PostgresMemberRepository, 'instance')
      .mockResolvedValue({
        findByMeetupId: async (id: string) => row(id === MEETUP),
        findByDiscordId: async (id: string) => row(id === DISCORD),
      } as never);
    // On another ban too, so nothing is ever added here.
    const holder = {
      banId: 12,
      memberId: '1002',
      memberName: 'Sample Other',
      active: true,
    };
    const addIdentity = vi.fn();
    const bans = vi.spyOn(PostgresBanRepository, 'instance').mockResolvedValue({
      bansHolding: async () => [holder],
      identityRefusal: async () => undefined,
      addIdentity,
    } as never);
    setDashboardClient({
      guilds: { fetch: async () => ({ members: { fetch: fetchMember } }) },
    } as never);
    try {
      const answer = await dashboardPageDeps().banActions.addIdentity({
        actor: LEAD,
        leadershipConfirmed: true,
        banId: 7,
        kind,
        value: kind === 'meetup' ? MEETUP : DISCORD,
        confirm: undefined,
      });
      expect(addIdentity).not.toHaveBeenCalled();
      // Their events are the next describe's; here Meetup has no answer to that.
      return 'warnings' in answer
        ? answer.warnings.map((w) => w.kind).filter((k) => k !== 'events')
        : answer;
    } finally {
      setDashboardClient(undefined);
      members.mockRestore();
      bans.mockRestore();
      vi.mocked(withOrganizerMeetup).mockReset();
    }
  }

  it.each([
    [
      'a moderator’s Discord id',
      'discord',
      { roles: [SERVER_ROLES.moderator] },
    ],
    [
      'a Discord id linked to a Meetup organizer, no roles',
      'discord',
      { linked: true, status: 'LEADER' },
    ],
    ['a Meetup organizer', 'meetup', { status: 'LEADER' }],
    [
      'a Meetup id linked to a moderator',
      'meetup',
      { linked: true, roles: [SERVER_ROLES.moderator], status: 'ACTIVE' },
    ],
  ] as const)('warns about %s', async (_who, kind, sources) => {
    expect(
      await warningsFor(kind, {
        ...sources,
        roles: [...('roles' in sources ? sources.roles : [])],
      }),
    ).toEqual(['staff', 'other-ban']);
  });

  it.each(['meetup', 'discord'] as const)(
    'says nothing about staff for an ordinary member’s %s id',
    async (kind) => {
      expect(
        await warningsFor(kind, {
          linked: true,
          roles: [SERVER_ROLES.guest_host],
          status: 'ACTIVE',
        }),
      ).toEqual(['other-ban']);
    },
  );
});

describe('the events behind Add a ban', () => {
  it('finds an event they only co-host, from the whole group\u2019s upcoming ones', async () => {
    const getGroupEvents = vi.fn(async (_page: unknown, _filter: unknown) => ({
      groupByUrlname: {
        events: {
          pageInfo: { hasNextPage: false, endCursor: '' },
          edges: [
            {
              node: {
                id: '10',
                title: 'Sample event',
                status: 'ACTIVE',
                dateTime: '2099-01-09T19:00:00-08:00',
                eventUrl: 'https://www.meetup.com/sample/events/10/',
                eventHosts: [
                  { member: { id: '9002', name: 'Sample Rowan' } },
                  { member: { id: '9001', name: 'Sample Wren' } },
                ],
              },
            },
          ],
        },
      },
    }));
    vi.mocked(withOrganizerMeetup).mockImplementation(async (_client, run) =>
      run({ getGroupEvents } as never),
    );
    const decide = vi
      .spyOn(productionFeatures(), 'decide')
      .mockResolvedValue(false);
    // Long after the failed read an earlier test left behind.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2099-01-01') });
    try {
      const found = await dashboardPageDeps().banActions.eventsOf({
        meetupIds: ['9001'],
        discordIds: [],
      });
      expect(found).toMatchObject({
        known: true,
        events: [{ id: '10', otherHosts: ['Sample Rowan'] }],
      });
      // As leadership, so every stage but Off shows who paid.
      expect(decide).toHaveBeenCalledWith('event-fees', {
        meetupMemberId: '',
        leadership: true,
      });
      // Every upcoming event is asked for, not one host's.
      expect(getGroupEvents.mock.calls[0][1]).toEqual({ status: ['ACTIVE'] });
    } finally {
      vi.useRealTimers();
      decide.mockRestore();
      vi.mocked(withOrganizerMeetup).mockReset();
    }
  });
});
