/**
 * What the bot starts once Discord says it is ready. index.ts runs on import
 * and connects to Discord, so everything around it is replaced here.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { startRedisWatch } from '../src/lib/cache/redisWatch.js';
import { DOUBT_SCHEDULE, runDoubtTick } from '../src/lib/checkin/doubtTick.js';
import { startEventAuditScheduler } from '../src/lib/eventAudit/job.js';
import {
  FINISH_SCHEDULE,
  runFinishTick,
} from '../src/lib/hostingPath/finishTick.js';
import {
  OPENING_SCHEDULE,
  runOpeningTick,
} from '../src/lib/hosts/checkinOpeningTick.js';
import { startPathScheduler } from '../src/lib/hostingPath/pathTick.js';
import {
  REMINDER_SCHEDULE,
  runReminderTick,
} from '../src/lib/hostingPath/reminderTick.js';
import { ApplicationCache } from '../src/util/cache.js';
import { setHostClient } from '../src/web/host/hostDeps.js';
import {
  OUTCOME_SCHEDULE,
  runOutcomeTick,
} from '../src/lib/hostingPath/outcomeTick.js';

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
vi.mock('../src/lib/hostingPath/pathTick.js', () => ({
  startPathScheduler: vi.fn(),
}));
vi.mock('../src/lib/hostingPath/finishTick.js', () => ({
  FINISH_SCHEDULE: { name: 'Co-host finish' },
  runFinishTick: vi.fn(),
}));
vi.mock('../src/lib/checkin/doubtTick.js', () => ({
  DOUBT_SCHEDULE: { name: 'Check-in notes' },
  runDoubtTick: vi.fn(),
}));
vi.mock('../src/lib/hostingPath/reminderTick.js', () => ({
  REMINDER_SCHEDULE: { name: 'Co-host reminder' },
  runReminderTick: vi.fn(),
}));
vi.mock('../src/lib/hostingPath/outcomeTick.js', () => ({
  OUTCOME_SCHEDULE: { name: 'Host outcome' },
  runOutcomeTick: vi.fn(),
}));
vi.mock('../src/lib/hosts/checkinOpeningTick.js', () => ({
  OPENING_SCHEDULE: { name: 'Check-in opening' },
  runOpeningTick: vi.fn(),
}));
vi.mock('../src/web/host/openingMessageDeps.js', () => ({
  productionOpeningTickDeps: () => 'the opening deps',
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
  productionDoubtTickDeps: () => 'the note deps',
  productionFinishTickDeps: () => 'the finish deps',
  productionReminderTickDeps: () => 'the production deps',
  setHostClient: vi.fn(),
  productionOutcomeTickDeps: () => 'the outcome deps',
}));

// The first import is slow on a busy machine; the tests keep their own limit.
beforeAll(async () => {
  await import('../src/index.js');
}, 60_000);
afterEach(() => {
  vi.clearAllMocks();
});

describe('when the bot is ready', () => {
  it('starts the outcome messages once, and their failures post nowhere', async () => {
    // Nothing starts on import, before Discord is ready.
    expect(startPathScheduler).not.toHaveBeenCalled();
    await discord.ready?.();
    const started: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === OUTCOME_SCHEDULE);
    expect(started).toHaveLength(1);
    const [client, , tick, , mayAlert] = started[0];
    expect(setHostClient).toHaveBeenCalledWith(client);
    expect(mayAlert?.()).toBe(false);
    await tick();
    expect(runOutcomeTick).toHaveBeenCalledWith('the outcome deps');
  });

  it('starts the co-host reminders, after the client they are sent on is set', async () => {
    expect(startPathScheduler).not.toHaveBeenCalled();
    await discord.ready?.();
    const started: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === REMINDER_SCHEDULE);
    expect(started).toHaveLength(1);
    const [client, , tick] = started[0];
    expect(setHostClient).toHaveBeenCalledWith(client);
    expect(vi.mocked(setHostClient).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(startPathScheduler).mock.invocationCallOrder[0],
    );
    await tick();
    expect(runReminderTick).toHaveBeenCalledWith('the production deps');

    // And, once, the check that finishes requests Meetup already shows.
    const finishing: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === FINISH_SCHEDULE);
    expect(finishing).toHaveLength(1);
    expect(finishing[0][0]).toBe(client);
    await finishing[0][2]();
    expect(runFinishTick).toHaveBeenCalledWith('the finish deps');
  });

  it('starts, once, the job that sends check-in notes later, and its failures are alerted', async () => {
    await discord.ready?.();
    const started: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === DOUBT_SCHEDULE);
    expect(started).toHaveLength(1);
    const [client, , tick, , mayAlert] = started[0];
    expect(setHostClient).toHaveBeenCalledWith(client);
    // Not told otherwise, the scheduler alerts.
    expect(mayAlert?.() ?? true).toBe(true);
    await tick();
    expect(runDoubtTick).toHaveBeenCalledWith('the note deps');
  });

  it('starts the "check-in is open" messages once', async () => {
    await discord.ready?.();
    const started: Parameters<typeof startPathScheduler>[] = vi
      .mocked(startPathScheduler)
      .mock.calls.filter(([, schedule]) => schedule === OPENING_SCHEDULE);
    expect(started).toHaveLength(1);
    await started[0][2]();
    expect(runOpeningTick).toHaveBeenCalledWith('the opening deps');
  });

  it('starts the Redis watch on the shared cache, before the jobs it speaks for', async () => {
    await discord.ready?.();
    const watch = vi.mocked(startRedisWatch).mock;
    expect(watch.calls).toEqual([[expect.anything(), ApplicationCache]]);
    expect(watch.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(startEventAuditScheduler).mock.invocationCallOrder[0],
    );
  });
});
