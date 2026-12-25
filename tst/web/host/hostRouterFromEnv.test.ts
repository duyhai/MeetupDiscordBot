import express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROLES } from '../../../src/constants.js';
import { productionFeatures } from '../../../src/lib/features/service.js';
import { PostgresFeedbackRepository } from '../../../src/lib/repositories/postgresFeedbackRepository.js';
import { PostgresHostingPathRepository } from '../../../src/lib/repositories/postgresHostingPathRepository.js';
import { PostgresSnapshotRepository } from '../../../src/lib/repositories/postgresSnapshotRepository.js';
import { registerCreatePages } from '../../../src/web/host/createPage.js';
import { hostRouterFromEnv } from '../../../src/web/host/hostDeps.js';
import { createHostRouter } from '../../../src/web/host/hostRouter.js';
import type * as RoleGate from '../../../src/web/roleGate.js';

vi.mock('../../../src/web/host/hostRouter.js', async (original) => ({
  ...(await original<object>()),
  createHostRouter: vi.fn(),
}));
vi.mock('../../../src/lib/features/service.js', async (original) => ({
  ...(await original<object>()),
  productionFeatures: vi.fn(),
}));
/** The real check, with the role it asks for written on it. */
vi.mock('../../../src/web/roleGate.js', async (original) => {
  const real = await original<typeof RoleGate>();
  return {
    ...real,
    discordRoleCheck: (...args: Parameters<typeof real.discordRoleCheck>) =>
      Object.assign(real.discordRoleCheck(...args), { role: args[1] }),
  };
});
vi.mock('../../../src/web/host/createPage.js', async (original) => ({
  ...(await original<object>()),
  registerCreatePages: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

/** The paths on the router that hostRouterFromEnv's pages were given. */
function registeredPaths(env: Record<string, string>) {
  hostRouterFromEnv({ DASHBOARD_SESSION_SECRET: 'k'.repeat(48), ...env });
  const router = express.Router();
  vi.mocked(createHostRouter).mock.calls[0][0].pages?.(router);
  const layers = router.stack as { route?: { path: string } }[];
  return layers.map(({ route }) => route?.path);
}

// hostPagesFromEnv has its own tests; this holds the router to using it, with
// the same env. EVENT_REQUESTS_CHANNEL_ID is what the env changes in the pages.
describe('hostRouterFromEnv gives the router the production pages', () => {
  it('the hosting path, Home and Wrapped are registered', () => {
    expect(registeredPaths({})).toEqual(
      expect.arrayContaining([
        '/path',
        '/path/quiz/results',
        '/path/cohost',
        '/path/cohost/volunteer',
        '/path/cohost/request',
        '/path/cohost/withdraw',
        '/path/cohost/comment',
        '/cohost/decline',
        '/events/:eventId/cohosts',
        '/',
        '/wrapped',
      ]),
    );
  });

  it('the live Leadership Team check is wired, for leadership not linked yet', () => {
    registeredPaths({});
    const { isLeadership } = vi.mocked(createHostRouter).mock.calls[0][0];
    expect(isLeadership).toBeTypeOf('function');
    expect(isLeadership).toHaveProperty('role', SERVER_ROLES.leadership);
  });

  it("the gate's first-request check is wired, and is off without the flag", async () => {
    registeredPaths({});
    const { firstRequest } = vi.mocked(createHostRouter).mock.calls[0][0];
    expect(firstRequest).toBeTypeOf('function');
    const enabled = vi.fn().mockResolvedValue(false);
    vi.mocked(productionFeatures).mockReturnValue({
      enabled,
      forget: vi.fn(),
      decide: vi.fn(),
    });
    try {
      expect(
        await firstRequest?.({ userId: '4242', role: 'member' } as never),
      ).toBe('off');
      expect(enabled).toHaveBeenCalledWith('hosting-path', {
        meetupMemberId: '4242',
        leadership: false,
      });
    } finally {
      vi.mocked(productionFeatures).mockReset();
    }
  });

  it("with the flag on, the gate's check reads the three steps from production's stores", async () => {
    const enabled = vi.fn().mockResolvedValue(true);
    vi.mocked(productionFeatures).mockReturnValue({
      enabled,
      forget: vi.fn(),
      decide: vi.fn(),
    });
    const snapshot = vi
      .spyOn(PostgresSnapshotRepository, 'instance')
      .mockResolvedValue({
        isReady: async () => true,
        memberEvents: async () => [],
      } as never);
    const quiz = vi
      .spyOn(PostgresHostingPathRepository, 'instance')
      .mockResolvedValue({ hasPassed: async () => true } as never);
    const progressOf = vi.fn(async () => [
      {
        eventTitle: 'Sample noodle night',
        answered: true,
        closesAt: new Date(0),
      },
    ]);
    const feedback = vi
      .spyOn(PostgresFeedbackRepository, 'instance')
      .mockResolvedValue({
        progressOf,
        stepsKept: async () => [],
      } as never);
    try {
      registeredPaths({});
      const { firstRequest } = vi.mocked(createHostRouter).mock.calls[0][0];
      const session = { userId: '4242', role: 'member' } as never;
      // No counted events in the snapshot: step 1 says no.
      expect(await firstRequest?.(session)).toBe('closed');
      expect(progressOf).toHaveBeenCalledWith('4242');
      // Enough events: all three steps are done.
      const went = {
        going: true,
        status: 'PAST',
        title: 'Sample dinner',
        rsvpState: 'YES',
      };
      snapshot.mockResolvedValue({
        isReady: async () => true,
        memberEvents: async () => [went, went, went],
      } as never);
      const open = await firstRequest?.(session);
      // The store goes down: never open.
      snapshot.mockRejectedValue(new Error('db down'));
      expect(await firstRequest?.(session)).toBe('unavailable');
      expect(open).toBe('open');
    } finally {
      vi.mocked(productionFeatures).mockReset();
      snapshot.mockRestore();
      quiz.mockRestore();
      feedback.mockRestore();
    }
  });

  it.each([
    ['with a requests channel', '123456789012345678', true],
    ['without one', '', false],
  ])('its env reaches the pages: %s', (_name, channel, posts) => {
    registeredPaths({ EVENT_REQUESTS_CHANNEL_ID: channel });
    const [, deps] = vi.mocked(registerCreatePages).mock.calls[0];
    expect(deps.postToDiscord !== undefined).toBe(posts);
  });
});
