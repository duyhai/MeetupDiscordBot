import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StoredFlag } from '../../../src/lib/repositories/postgresFeatureFlagRepository.js';
import { featureService } from '../../../src/lib/features/service.js';
import type {
  HostResolution,
  StaffRole,
} from '../../../src/lib/hosts/eligibility.js';
import { registerHostPages } from '../../../src/web/host/hostPages.js';
import {
  PathPageDeps,
  pathCard,
  registerPathPages,
} from '../../../src/web/host/pathPage.js';
import { registerWrappedPage } from '../../../src/web/host/wrappedPage.js';
import {
  DISCORD_USER,
  closeServers,
  makeHostApp,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
  staffRoles: [],
};

const hostWith = (staffRoles?: StaffRole[]): HostResolution => ({
  kind: 'host',
  meetupMemberId: '4242',
  discordUserId: DISCORD_USER.id,
  tier: 'regular',
  staffRoles,
});

const down = async (): Promise<never> => {
  throw new Error('db down');
};
const hangs = () => new Promise<never>(() => undefined);

const squash = (text: string) => text.replace(/\s+/g, ' ');
/** The one step marked current, as text; undefined when there is none. */
const currentStep = (text: string) =>
  /<li aria-current="step">([\s\S]*?)<\/li>/
    .exec(text)?.[1]
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

async function setup(
  options: {
    who?: HostResolution;
    enabled?: PathPageDeps['features']['enabled'];
    attended?: number | PathPageDeps['attended'];
    passed?: boolean | (() => Promise<boolean>);
    recordPass?: (id: string, version: number) => Promise<void>;
  } = {},
) {
  const { attended = 0, passed = false } = options;
  const enabled = vi.fn(options.enabled ?? (async () => true));
  const recordPass = vi.fn(options.recordPass ?? (async () => undefined));
  const attendedRead = vi.fn(
    typeof attended === 'number' ? async () => attended : attended,
  );
  const deps: PathPageDeps = {
    features: { enabled, forget: vi.fn() },
    attended: attendedRead,
    quiz: async () => ({
      hasPassed: typeof passed === 'boolean' ? async () => passed : passed,
      recordPass,
    }),
    deadlineMs: 50,
  };
  const { req, cache } = await makeHostApp({
    resolve: vi.fn().mockResolvedValue(options.who ?? MEMBER),
    pages: (router) => {
      registerPathPages(router, deps);
      registerHostPages(router, {
        events: { fetchGroupEvents: async () => [], now: () => new Date() },
        pathCard: (res) => pathCard(deps, res),
      });
      registerWrappedPage(router, {} as never);
    },
  });
  const sid = await signInWithDiscord(req);
  const get = (path: string) => req.get(`/host${path}`).set('Cookie', sid);
  return { req, cache, sid, get, enabled, recordPass, attendedRead };
}

describe('who sees the path', () => {
  it('flag off: 404, no nav item, no card', async () => {
    const { get, attendedRead } = await setup({ enabled: async () => false });
    expect((await get('/path')).status).toBe(404);
    expect((await get('/path/guide')).status).toBe(404);
    expect((await get('/path/quiz')).status).toBe(404);
    const home = await get('');
    expect(home.status).toBe(200);
    expect(home.text).toContain('Your Wrapped');
    expect(home.text).not.toContain('/host/path');
    expect(home.text).not.toContain('Your path to hosting');
    expect(attendedRead).not.toHaveBeenCalled();
  });

  it('in the audience: the nav item on every page, and the card on Home', async () => {
    const { get, enabled } = await setup();
    const home = await get('');
    expect(home.text).toContain('<a href="/host/path">Hosting path</a>');
    expect(home.text).toContain('Your path to hosting');
    const path = await get('/path');
    expect(path.text).toContain(
      '<a href="/host/path" aria-current="page">Hosting path</a>',
    );
    expect(enabled).toHaveBeenCalledWith('hosting-path', {
      meetupMemberId: '4242',
      leadership: false,
    });
  });

  it('a leader who is a host can open the path', async () => {
    const { get, enabled } = await setup({
      who: hostWith(['leadership']),
      enabled: async (_key, who) => who.leadership,
      attended: 5,
    });
    const { status, text } = await get('/path');
    expect(status).toBe(200);
    expect(enabled).toHaveBeenCalledWith('hosting-path', {
      meetupMemberId: '4242',
      leadership: true,
    });
    expect(currentStep(text)).toContain('Request your own event');
    expect(text).toContain('Not needed');
    expect(text).toContain('href="/host/create"');
    // They can still read the quiz.
    expect(text).toContain('href="/host/path/quiz"');
  });

  it.each<[string, StaffRole[] | undefined]>([
    ['another staff role', ['moderator']],
    ['roles unknown', undefined],
  ])('%s is not leadership', async (_name, staffRoles) => {
    const { get, enabled } = await setup({
      who: hostWith(staffRoles),
      enabled: async (_key, who) => who.leadership,
    });
    expect((await get('/path')).status).toBe(404);
    expect(enabled.mock.calls[0][1].leadership).toBe(false);
  });
});

describe('the steps', () => {
  it('0 events: attend is current', async () => {
    const { text } = await (await setup({ attended: 0 })).get('/path');
    expect(currentStep(text)).toContain('Attend 3 events');
    expect(currentStep(text)).toContain('0 of 3');
  });

  it('2 of 3 events: attend is current and the quiz is not linked', async () => {
    const { get } = await setup({ attended: 2 });
    for (const path of ['', '/path']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get(path);
      expect(currentStep(text), path).toContain('Attend 3 events');
      expect(currentStep(text), path).toContain('2 of 3');
      expect(currentStep(text), path).toContain('Now');
      expect(text, path).not.toContain('href="/host/path/quiz"');
      expect(text, path).toContain('href="/host/path/guide"');
    }
  });

  it('3 events: the quiz is current and linked', async () => {
    const { get } = await setup({ attended: 3 });
    for (const path of ['', '/path']) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { text } = await get(path);
      expect(currentStep(text), path).toContain('pass the quiz');
      expect(text, path).toContain('href="/host/path/quiz"');
      expect(text, path).toContain('Done');
    }
  });

  it('more than 3 events still reads 3 of 3', async () => {
    const { text } = await (await setup({ attended: 12 })).get('/path');
    expect(text).toContain('3 of 3');
    expect(text).not.toContain('12 of');
  });

  it('the quiz passed: co-hosting is current, and says it is coming soon', async () => {
    const { get } = await setup({ attended: 3, passed: true });
    const { text } = await get('/path');
    expect(currentStep(text)).toContain('Co-host an event');
    expect(currentStep(text)).toContain('Coming soon');
    expect(text).not.toContain('href="/host/path/quiz"');
  });

  it('the current step has aria-current="step", and only that one', async () => {
    const { text } = await (await setup({ attended: 3 })).get('/path');
    expect(text.match(/aria-current="step"/g)).toHaveLength(1);
    expect(text.match(/<li/g)).toHaveLength(5);
  });
});

describe('when something cannot be read', () => {
  it.each([
    ['fails', down],
    ['hangs', hangs],
  ])(
    'attendance %s: says so, shows no number and no quiz link',
    async (_name, attended) => {
      const { get } = await setup({ attended });
      for (const path of ['', '/path']) {
        // eslint-disable-next-line no-await-in-loop -- in order
        const { status, text } = await get(path);
        expect(status, path).toBe(200);
        expect(squash(text), path).toContain('check your events right now');
        expect(text, path).not.toMatch(/\d of 3/);
        expect(text, path).not.toContain('href="/host/path/quiz"');
        expect(currentStep(text), path).toBeUndefined();
      }
    },
  );

  it('the quiz result fails: says so, with no quiz link', async () => {
    const { get } = await setup({ attended: 3, passed: down });
    const { status, text } = await get('/path');
    expect(status).toBe(200);
    expect(text).toContain('3 of 3');
    expect(squash(text)).toContain('check your quiz result right now');
    expect(text).not.toContain('href="/host/path/quiz"');
    expect(currentStep(text)).toBeUndefined();
  });

  // The real service over a store that cannot answer.
  it.each([
    ['rejects', () => Promise.reject(new Error('db down'))],
    ['hangs', () => new Promise<never>(() => undefined)],
    [
      'opens but every read fails',
      async () => ({
        get: (): Promise<StoredFlag> => Promise.reject(new Error('db down')),
        isTester: (): Promise<boolean> => Promise.reject(new Error('db down')),
      }),
    ],
  ])(
    'the database down (the store %s): Home loads without the feature',
    async (_name, store) => {
      const service = featureService(store, { deadlineMs: 50 });
      const { get } = await setup({
        enabled: (key, who) => service.enabled(key, who),
        attended: down,
        passed: down,
      });
      const home = await get('');
      expect(home.status).toBe(200);
      expect(home.text).toContain('Your Wrapped');
      expect(home.text).toContain('href="/host/wrapped"');
      expect(home.text).not.toContain('/host/path');
      expect((await get('/path')).status).toBe(404);
    },
  );
});
