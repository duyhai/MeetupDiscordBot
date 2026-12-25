/**
 * That the daily co-host post starts once Discord says the bot is ready. index.ts runs on import
 * and connects to Discord, so everything around it is replaced here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DAILY_POST_SCHEDULE } from '../src/lib/hostingPath/dailyPost.js';
import { startPathScheduler } from '../src/lib/hostingPath/pathTick.js';
import { productionDailyPostDeps } from '../src/web/host/dailyPostDeps.js';

const discord: { ready?: () => Promise<void> } = vi.hoisted(() => ({}));

vi.mock('discordx', () => ({
  Client: class {
    guilds = { fetch: async () => undefined };

    initApplicationCommands = async () => undefined;

    login = async () => 'ok';

    on = () => this;

    once(event: string, run: () => Promise<void>) {
      if (event === 'clientReady') {
        discord.ready = run;
      }
      return this;
    }
  },
}));
vi.mock('../src/buttonMenu', () => ({}));
vi.mock('../src/contextMenu', () => ({}));
vi.mock('../src/commands', () => ({}));
vi.mock('../src/app.js', () => ({
  default: { listen: vi.fn() },
  setOAuthAlertClient: vi.fn(),
}));
vi.mock('../src/configuration.js', () => ({
  default: { discord: { apiKey: 'sample' } },
}));
vi.mock('../src/lib/cache/redisWatch.js', () => ({
  startRedisWatch: vi.fn(),
}));
vi.mock('../src/lib/helpers/identity/digest.js', () => ({
  startIdentityDigestScheduler: vi.fn(),
}));
vi.mock('../src/lib/helpers/memberLeave.js', () => ({
  registerMemberLeaveListener: vi.fn(),
}));
vi.mock('../src/lib/eventAudit/job.js', () => ({
  startEventAuditScheduler: vi.fn(),
}));
vi.mock('../src/lib/snapshot/job.js', () => ({
  productionSnapshotDeps: vi.fn(),
  startGroupSnapshotScheduler: vi.fn(),
}));
vi.mock('../src/lib/fees/feePurge.js', () => ({ startFeePurge: vi.fn() }));
vi.mock('../src/lib/hosts/announceTick.js', () => ({
  startAnnounceScheduler: vi.fn(),
}));
vi.mock('../src/lib/repositories/postgresEventFeeRepository.js', () => ({
  PostgresEventFeeRepository: {},
}));
vi.mock('../src/lib/hostingPath/feedbackTick.js', () => ({
  startFeedbackScheduler: vi.fn(),
}));
vi.mock('../src/lib/hostingPath/pathTick.js', async (original) => ({
  ...(await original<object>()),
  startPathScheduler: vi.fn(),
}));
vi.mock('../src/lib/reports/buildJob.js', () => ({
  startReportBuildScheduler: vi.fn(),
}));
vi.mock('../src/lib/wrapped/backfill.js', () => ({
  productionBackfillDeps: vi.fn(),
  startWrappedBackfillScheduler: vi.fn(),
}));
// The rest of it stays real: index.ts may start more jobs from here.
vi.mock('../src/web/host/hostServices.js', async (original) => ({
  ...(await original<object>()),
  productionAnnounceTickDeps: vi.fn(),
  productionFeedbackTickDeps: vi.fn(),
}));
vi.mock('../src/web/dashboardDeps.js', () => ({
  dashboardOrigin: vi.fn(),
  setDashboardClient: vi.fn(),
}));
vi.mock('../src/web/host/hostDeps.js', () => ({
  productionFinishTickDeps: vi.fn(),
  productionReminderTickDeps: vi.fn(),
  setHostClient: vi.fn(),
  productionOutcomeTickDeps: vi.fn(),
}));
vi.mock('../src/web/host/dailyPostDeps.js', () => ({
  productionDailyPostDeps: vi.fn(() => {
    throw new Error('stop here');
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('when the bot is ready', () => {
  it('starts the daily co-host post in the channel COHOST_FINDER_CHANNEL_ID names', async () => {
    const channel = '1'.repeat(19);
    vi.stubEnv('COHOST_FINDER_CHANNEL_ID', channel);
    await import('../src/index.js');
    await discord.ready?.();
    const started: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === DAILY_POST_SCHEDULE);
    expect(started).toHaveLength(1);
    const [client, , tick] = started[0];
    await expect(tick()).rejects.toThrow('stop here');
    const [getClient, channelId] = vi.mocked(productionDailyPostDeps).mock
      .calls[0];
    expect(getClient()).toBe(client);
    expect(channelId).toBe(channel);
  });
});
