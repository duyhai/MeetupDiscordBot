import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OAuthStateRecord } from '../../../src/lib/client/oauth/state.js';
import type { LinkMeetupResult } from '../../../src/lib/hosts/linkMeetup.js';
import { FixedWindowLimiter } from '../../../src/web/rateLimit.js';
import {
  LinkMeetupRouteDeps,
  registerLinkMeetupRoutes,
} from '../../../src/web/routes/linkMeetup.js';
import { USER, closeServers, makeApp, signIn } from '../dashboardHarness.js';

afterEach(closeServers);

const MEETUP = 'https://secure.meetup.com/oauth2/authorize';
const LINKED: LinkMeetupResult = {
  kind: 'linked',
  meetupId: '4242',
  meetupName: 'Sam Sample',
  summary: {
    meetupName: 'Sam Sample',
    meetupMemberUrl: 'https://www.meetup.com/members/4242/',
    rolesGranted: [],
    hostedCount: 0,
    attendedCount: 7,
  },
};
/** What a browser says about a press on a link of ours. */
const PRESSED = {
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
};

async function setup(
  result: LinkMeetupResult = LINKED,
  over: Partial<LinkMeetupRouteDeps> = {},
) {
  const states = new Map<string, OAuthStateRecord>();
  const claimed = new Set<string>();
  const deps = {
    createState: vi.fn(
      async (discordUserId: string, sessionHash: string, back: string) => {
        const state = `state-${states.size + 1}`;
        states.set(state, {
          discordUserId,
          sessionHash,
          back,
          purpose: 'staff-link',
        });
        return state;
      },
    ),
    resolveState: vi.fn(async (state: string) => states.get(state)),
    claimState: vi.fn(async (state: string) => {
      const first = !claimed.has(state);
      claimed.add(state);
      return first;
    }),
    buildAuthUrl: (state: string) => `${MEETUP}?state=${state}&client_id=k`,
    link: vi.fn<LinkMeetupRouteDeps['link']>().mockResolvedValue(result),
  };
  Object.assign(deps, over);
  const app = await makeApp({
    protectedRoutes: (r) => registerLinkMeetupRoutes(r, deps),
  });
  const cookie = await signIn(app.req);
  const start = (back?: string, headers: Record<string, string> = PRESSED) =>
    app.req
      .get(
        `/dashboard/link/meetup/start${back === undefined ? '' : `?back=${encodeURIComponent(back)}`}`,
      )
      .set({ Cookie: cookie, ...headers });
  const complete = (state: string, query = '&code=m', as = cookie) =>
    app.req
      .get(`/dashboard/link/meetup/complete?state=${state}${query}`)
      .set('Cookie', as);
  return { ...app, deps, states, cookie, start, complete };
}

describe('starting', () => {
  it('a press on our own page goes straight to Meetup', async () => {
    const { start, deps } = await setup();
    const res = await start('new-hosts');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${MEETUP}?state=state-1&client_id=k`);
    expect(deps.createState).toHaveBeenCalledWith(
      USER.id,
      expect.stringMatching(/^[0-9a-f]{64}$/),
      'new-hosts',
    );
  });

  it.each([
    ['nothing said', {}],
    ['another site', { ...PRESSED, 'Sec-Fetch-Site': 'cross-site' }],
    ['a sister site', { ...PRESSED, 'Sec-Fetch-Site': 'same-site' }],
    ['a typed address', { ...PRESSED, 'Sec-Fetch-Site': 'none' }],
    ['not a page', { ...PRESSED, 'Sec-Fetch-Dest': 'image' }],
    ['not a visit', { ...PRESSED, 'Sec-Fetch-Mode': 'no-cors' }],
  ])('%s: a page with a button instead', async (_, headers) => {
    const { start } = await setup();
    const res = await start('new-hosts', headers);
    expect(res.status).toBe(200);
    expect(res.text).toContain('<h1>Continue to Meetup</h1>');
    expect(res.text).toContain(USER.username);
    expect(res.text).toContain('action="/dashboard/logout"');
    expect(res.text).toContain(
      `href="${MEETUP}?state=state-1&amp;client_id=k"`,
    );
    expect(res.text).toContain('Back to New hosts');
  });

  it('a page fetched ahead, or only asked about, starts nothing', async () => {
    const { start, req, cookie, deps } = await setup();
    const ahead = await start('home', {
      ...PRESSED,
      'Sec-Purpose': 'prefetch;prerender',
    });
    expect(ahead.status).toBe(403);
    const head = await req
      .head('/dashboard/link/meetup/start')
      .set({ Cookie: cookie, ...PRESSED });
    expect(head.status).toBe(403);
    expect(deps.createState).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 'home'],
    ['home', 'home'],
    ['new-hosts', 'new-hosts'],
    ['host-requests', 'host-requests'],
    ['request-31', 'request-31'],
    ['request-0', 'home'],
    ['request-31#x', 'home'],
    ['https://example.com/', 'home'],
    ['//example.com', 'home'],
  ])('back=%s is kept as %s', async (back, kept) => {
    const { start, deps } = await setup();
    await start(back);
    expect(deps.createState.mock.calls[0][2]).toBe(kept);
  });

  it('has its own limit for each person', async () => {
    const { start } = await setup(LINKED, {
      startLimiter: new FixedWindowLimiter(1, 60_000),
    });
    expect((await start()).status).toBe(302);
    const second = await start();
    expect(second.status).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();
  });

  it('says so when it cannot be started', async () => {
    const { start } = await setup(LINKED, {
      createState: vi.fn().mockRejectedValue(new Error('down')),
    });
    const res = await start();
    expect(res.status).toBe(503);
    expect(res.text).toContain('link accounts right now');
  });

  it('never leads anywhere but Meetup', async () => {
    const { start } = await setup(LINKED, {
      buildAuthUrl: () => 'https://example.com/',
    });
    expect((await start()).status).toBe(503);
  });
});

describe('back from Meetup', () => {
  it.each([
    ['home', '/dashboard', 'Back to Home'],
    ['new-hosts', '/dashboard/hosts/new', 'Back to New hosts'],
    ['host-requests', '/dashboard/hosts/requests', 'Back to Host requests'],
    [
      'request-31',
      '/dashboard/hosts/requests#request-31',
      'Back to the request',
    ],
  ])('linked, then back to %s', async (back, href, label) => {
    const { start, complete, deps } = await setup();
    await start(back);
    const res = await complete('state-1');
    expect(deps.link).toHaveBeenCalledWith({
      discordUserId: USER.id,
      code: 'm',
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Your accounts are linked');
    expect(res.text).toContain('nickname may have changed too.');
    expect(res.text).toContain('Sam Sample');
    expect(res.text).toContain('Verified member');
    expect(res.text).toContain('7 attended. Badges added.');
    expect(res.text).toContain(`href="${href}"`);
    expect(res.text).toContain(label);
  });

  it.each(['roles-failed', 'not-in-server'] as const)(
    '%s: linked, and Finish verification runs it again',
    async (kind) => {
      const { start, complete } = await setup({
        kind,
        meetupId: '4242',
        meetupName: 'Sam Sample',
      });
      await start('host-requests');
      const res = await complete('state-1');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Linked, roles not updated yet');
      expect(res.text).toContain(
        'href="/dashboard/link/meetup/start?back=host-requests"',
      );
      expect(res.text).toContain('Finish verification');
      expect(res.text).toContain('Back to Host requests');
      // The same button, a second time, with the accounts already linked.
      expect((await start('host-requests')).status).toBe(302);
    },
  );

  it.each([
    [{ kind: 'cannot-link' }, 403, 'We could not link these accounts'],
    [
      { kind: 'not-in-group', message: 'Join us first.' },
      403,
      'Join us first.',
    ],
    [{ kind: 'meetup-failed' }, 502, 'Nothing was changed.'],
    [{ kind: 'unavailable' }, 503, 'link accounts right now'],
  ] as const)(
    '%j: why, and a way to try again',
    async (result, status, text) => {
      const { start, complete } = await setup(result);
      await start('new-hosts');
      const res = await complete('state-1');
      expect(res.status).toBe(status);
      expect(res.text).toContain(text);
      expect(res.text).toContain(
        'href="/dashboard/link/meetup/start?back=new-hosts"',
      );
      expect(res.text).toContain('Back to New hosts');
    },
  );

  it('cancelled at Meetup: nothing changed', async () => {
    const { start, complete, deps } = await setup();
    await start('new-hosts');
    const res = await complete('state-1', '&error=access_denied');
    expect(res.status).toBe(400);
    expect(res.text).toContain('Cancelled. Nothing was changed.');
    expect(res.text).toContain('Back to New hosts');
    expect(deps.link).not.toHaveBeenCalled();
  });

  it('works once', async () => {
    const { start, complete, deps } = await setup();
    await start();
    expect((await complete('state-1')).status).toBe(200);
    const again = await complete('state-1');
    expect(again.status).toBe(400);
    expect(again.text).toContain('expired or was already used');
    expect(deps.link).toHaveBeenCalledTimes(1);
  });

  it('only in the session, for the person and for the purpose it was started', async () => {
    const { req, start, complete, states, deps } = await setup();
    await start();
    const mine = states.get('state-1');
    if (!mine) {
      throw new Error('no state');
    }
    const elsewhere = await signIn(req);
    states.set('other-person', { ...mine, discordUserId: '999' });
    states.set('renewal', { ...mine, purpose: 'organizer-renew' });
    states.set('no-session', { ...mine, sessionHash: undefined });
    const answers = [
      await complete('state-1', '&code=m', elsewhere),
      await complete('other-person'),
      await complete('renewal'),
      await complete('no-session'),
      await complete('made-up'),
      await complete(''),
    ];
    expect(answers.map(({ status }) => status)).toEqual(Array(6).fill(400));
    expect(deps.link).not.toHaveBeenCalled();
    expect(deps.claimState).not.toHaveBeenCalled();
    // Still good where it was started.
    expect((await complete('state-1')).status).toBe(200);
  });

  it('says so when the state cannot be read', async () => {
    const { complete } = await setup(LINKED, {
      resolveState: vi.fn().mockRejectedValue(new Error('down')),
    });
    expect((await complete('state-1')).status).toBe(503);
  });
});
