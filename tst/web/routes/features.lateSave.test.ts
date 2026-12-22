import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FeatureKey } from '../../../src/lib/features/flags.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { ORIGIN, closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  fakeFeatureFlags,
  fakeOrganizerDeps,
  fakePageDeps,
} from './pageFakes.js';

const DEADLINE_MS = 60;

// The real deadline is 20 s; everything else is the real module.
vi.mock('../../../src/web/routes/workspaceActions.js', async (original) => ({
  ...(await original<object>()),
  WORKSPACE_REQUEST_DEADLINE_MS: 60,
}));

afterEach(closeServers);

const KEY = 'test-feature' as FeatureKey;

async function setup() {
  const store = fakeFeatureFlags();
  const audit = vi.fn().mockResolvedValue(true);
  const forget = vi.fn();
  const { req } = await makeApp({
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          isLeadership: vi.fn().mockResolvedValue(true),
          audit,
          featureFlags: async () => store,
          features: { forget },
          featureRegistry: {
            [KEY]: { name: 'Test feature', description: '', built: true },
          },
        }),
      }),
  });
  const cookie = await signIn(req);
  const home = await req.get('/dashboard').set('Cookie', cookie);
  const token = /name="_csrf" value="([^"]+)"/.exec(home.text)?.[1] ?? '';
  const post = async (path: string, body: Record<string, string>) =>
    req
      .post(`/dashboard/features/${path}`)
      .set('Cookie', cookie)
      .set('Origin', ORIGIN)
      .type('form')
      .send({ _csrf: token, ...body });
  return { store, audit, forget, post };
}

/** `fn`, held until `release` is called. */
function held<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release: () => release(),
    fn: async (...args: A) => {
      await gate;
      return fn(...args);
    },
  };
}

describe(`a save that lands after the deadline (${DEADLINE_MS} ms here)`, () => {
  it('a stage change is still logged, once, and the kept flag dropped', async () => {
    const { store, audit, forget, post } = await setup();
    const real = store.set.getMockImplementation();
    const slow = held(real ?? store.set);
    store.set.mockImplementationOnce(slow.fn);
    const res = await post(KEY, { stage: 'beta', version: '0' });
    expect(res.headers.location).toContain('result=error');
    expect(audit).not.toHaveBeenCalled();
    forget.mockClear();
    slow.release();
    await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
    expect(audit.mock.calls[0][0]).toMatchObject({
      title: 'Feature stage changed',
    });
    expect(forget).toHaveBeenCalled();
  });

  it.each([
    ['add', 'Beta tester added'],
    ['remove', 'Beta tester removed'],
  ] as const)('a beta list %s is still logged, once', async (change, title) => {
    const { store, audit, forget, post } = await setup();
    const slow = held(async () => true);
    store[change === 'add' ? 'addTester' : 'removeTester'].mockImplementation(
      slow.fn,
    );
    const res = await post('testers', { change, memberId: '4242' });
    expect(res.headers.location).toContain('result=error');
    expect(audit).not.toHaveBeenCalled();
    forget.mockClear();
    slow.release();
    await vi.waitFor(() => expect(audit).toHaveBeenCalledTimes(1));
    expect(audit.mock.calls[0][0]).toMatchObject({ title });
    expect(forget).toHaveBeenCalled();
  });
});
