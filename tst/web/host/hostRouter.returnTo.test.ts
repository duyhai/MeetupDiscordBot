import type express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { hostLoginPage } from '../../../src/web/host/hostLayout.js';
import {
  HostRouterDeps,
  landingFor,
} from '../../../src/web/host/hostRouter.js';
import { sealNext } from '../../../src/web/host/returnTo.js';
import {
  LoopbackClient,
  LoopbackResponse,
} from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  MEETUP_SELF,
  ORIGIN,
  SECRET,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  signInWithDiscord,
} from './hostHarness.js';

afterEach(closeServers);

const CALENDAR = '/host/calendar?view=list';
const CALENDAR_ENCODED = '%2Fhost%2Fcalendar%3Fview%3Dlist';
const PAY = '/host/pay/k3x9mm';
const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: MEETUP_SELF.id,
  discordUserId: DISCORD_USER.id,
};

/** Addresses that must never be returned to. */
const BAD = [
  '//evil.example',
  '/\\evil.example',
  'https://evil.example/host',
  'https://evil.example',
  '/host/../dashboard',
  '/host%2f%2fevil',
  '/host/%2F%2Fevil.example',
  '/hostile',
  '/dashboard',
  '/host/auth/meetup/start',
  '/host/login',
  '/host/logout',
  '/host/calendar\r\nSet-Cookie: host_sid=x',
  '/host/calendar\n',
  `/host/${'a'.repeat(600)}`,
  'javascript:alert(1)',
  '',
];

const echoPages = (router: express.Router) => {
  for (const path of ['/', '/calendar', '/wrapped', '/create']) {
    router.get(path, (req, res) => {
      res.type('text').send(`GET ${req.originalUrl}`);
    });
  }
};

const app = (overrides: Partial<HostRouterDeps> = {}) =>
  makeHostApp({ pages: echoPages, ...overrides });

const raw = (res: LoopbackResponse) =>
  (res.headers['set-cookie'] ?? []) as unknown as string[];

type Provider = 'meetup' | 'discord';
const ROUTES = {
  meetup: {
    start: '/host/auth/meetup/start',
    done: '/host/auth/meetup/complete',
    cookie: 'host_oauth_meetup',
  },
  discord: {
    start: '/host/auth/discord/start',
    done: '/host/auth/discord/callback',
    cookie: 'host_oauth_discord',
  },
} as const;

async function start(req: LoopbackClient, provider: Provider, query = '') {
  const res = await req.get(`${ROUTES[provider].start}${query}`);
  return {
    res,
    state: locationOf(res).searchParams.get('state') ?? '',
    oauth: setCookie(res, ROUTES[provider].cookie) ?? '',
    next: setCookie(res, 'host_next'),
  };
}

const finish = (
  req: LoopbackClient,
  provider: Provider,
  state: string,
  cookies: Array<string | undefined>,
  extra = '',
) =>
  req
    .get(`${ROUTES[provider].done}?state=${state}&code=c${extra}`)
    .set('Cookie', cookies.filter(Boolean).join('; '));

/** A whole sign-in started with `?next=`; the callback's response. */
async function signIn(req: LoopbackClient, provider: Provider, next?: string) {
  const begun = await start(
    req,
    provider,
    next === undefined ? '' : `?next=${encodeURIComponent(next)}`,
  );
  return {
    begun,
    done: await finish(req, provider, begun.state, [begun.oauth, begun.next]),
  };
}

describe('a signed-out visitor', () => {
  it('a signed-out GET remembers where it was going', async () => {
    const { req } = await app();
    const res = await req.get(CALENDAR);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/host/login?next=${CALENDAR_ENCODED}`);
  });

  it('a pay link is remembered too', async () => {
    const { req } = await app();
    const res = await req.get('/host/pay/aaaaaa');
    expect(res.headers.location).toBe(
      '/host/login?next=%2Fhost%2Fpay%2Faaaaaa',
    );
  });

  it('Home needs no remembering: the address is as it was', async () => {
    const { req } = await app();
    for (const path of ['/host', '/host/']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await req.get(path)).headers.location).toBe('/host/login');
    }
  });

  it.each([
    '/host/calendar?u=%2F%2Fevil.example',
    '/host/calendar?u=https://evil.example',
    '/host/%2F%2Fevil.example',
    '/host//evil.example',
    '/host/calendar/',
    '/host/x%0d%0aSet-Cookie:a=b',
    `/host/${'a'.repeat(300)}`,
  ])('an address that is not plainly ours is forgotten: %s', async (path) => {
    const { req } = await app();
    const res = await req.get(path);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host/login');
  });

  it('a signed-out POST is refused as before, with nowhere to go', async () => {
    const { req } = await app();
    const res = await req.post('/host/calendar').set('Origin', ORIGIN);
    expect(res.status).toBe(403);
    expect(res.headers.location).toBeUndefined();
  });
});

describe('the login page', () => {
  it('passes the address on: the sign-in link carries the next', async () => {
    const { req } = await app();
    const res = await req.get(`/host/login?next=${CALENDAR_ENCODED}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(
      `href="/host/auth/meetup/start?next=${CALENDAR_ENCODED}"`,
    );
  });

  it('from a pay link it speaks to someone paying, and offers Meetup only', async () => {
    const { req } = await app();
    const res = await req.get('/host/login?next=%2Fhost%2Fpay%2Fk3x9mm');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<h1>Sign in to see how to pay</h1>');
    expect(res.text).toContain(
      'Sign in with Meetup to see how to pay for this event.',
    );
    // The page says they go on to the pay page. That holds once the pay
    // page exists (event fees, PR 217): until then the router sends a
    // sign-in from a pay link to the person's front page.
    expect(res.text.replace(/\s+/g, ' ')).toContain(
      'You will go straight to the payment page after you sign in.',
    );
    expect(res.text).toContain(
      'href="/host/auth/meetup/start?next=%2Fhost%2Fpay%2Fk3x9mm"',
    );
    // An attendee is known by their Meetup account; Discord would refuse them.
    expect(res.text).not.toContain('/host/auth/discord/start');
    expect(res.text).not.toContain('Welcome back');
    expect(res.text).not.toContain('hosted with us');
    expect(res.text).not.toContain('Wrapped');
  });

  it('for any other page it is still the host sign-in', async () => {
    const { req } = await app();
    const res = await req.get(`/host/login?next=${CALENDAR_ENCODED}`);
    expect(res.text).toContain('<h1>Welcome back</h1>');
    expect(res.text).toContain('For members who have hosted with us');
    expect(res.text).not.toContain('how to pay');
    expect(res.text).not.toContain('payment page');
  });

  it('without a next it is the page it always was', async () => {
    const { req } = await app();
    const res = await req.get('/host/login');
    expect(res.text).toContain('href="/host/auth/meetup/start"');
    expect(hostLoginPage('n', undefined, undefined)).toBe(hostLoginPage('n'));
  });

  it('offers Meetup only: Discord is linked after signing in', async () => {
    const { req } = await app();
    for (const path of [
      '/host/login',
      `/host/login?next=${CALENDAR_ENCODED}`,
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path);
      expect(res.text).not.toContain('/host/auth/discord/start');
      expect(res.text.match(/class="button go"/g)).toHaveLength(1);
      expect(res.text.replace(/\s+/g, ' ')).toContain(
        'We use your Meetup account, the one you RSVP with. If your accounts are not linked yet, you can link them after you sign in.',
      );
    }
  });

  it.each(BAD)('drops the bad next %j and never echoes it', async (bad) => {
    const { req } = await app();
    const res = await req.get(`/host/login?next=${encodeURIComponent(bad)}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/host/auth/meetup/start"');
    expect(res.text).not.toContain('evil');
    expect(res.text).not.toContain('next=');
  });

  it('a next given twice is no next', async () => {
    const { req } = await app();
    const res = await req.get(
      `/host/login?next=${CALENDAR_ENCODED}&next=${CALENDAR_ENCODED}`,
    );
    expect(res.text).toContain('href="/host/auth/meetup/start"');
    expect(res.text).not.toContain('next=');
  });

  it('the page function checks the address itself', () => {
    for (const bad of BAD) {
      expect(hostLoginPage('n', undefined, bad)).toBe(hostLoginPage('n'));
    }
  });

  it('someone already signed in is sent Home, as before', async () => {
    const { req } = await app();
    const sid = await signInWithDiscord(req);
    const res = await req
      .get(`/host/login?next=${CALENDAR_ENCODED}`)
      .set('Cookie', sid);
    expect(res.headers.location).toBe('/host');
  });
});

describe.each(['meetup', 'discord'] as const)('a %s sign-in', (provider) => {
  it('sign-in lands there', async () => {
    const { req } = await app();
    const { done } = await signIn(req, provider, CALENDAR);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(CALENDAR);
    expect(setCookie(done, 'host_sid')).toBeDefined();
  });

  it('the page then opens, signed in', async () => {
    const { req } = await app();
    const { done } = await signIn(req, provider, CALENDAR);
    const page = await req
      .get(String(done.headers.location))
      .set('Cookie', setCookie(done, 'host_sid') ?? '');
    expect(page.text).toBe(`GET ${CALENDAR}`);
  });

  it('the address rides in its own short-lived cookie, for the sign-in paths only', async () => {
    const { req } = await app();
    const { begun } = await signIn(req, provider, CALENDAR);
    const cookie = raw(begun.res).find((c) => c.startsWith('host_next='));
    expect(cookie).toMatch(/; Path=\/host\/auth; /);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Max-Age=600');
    // The provider is never told where the visitor is going.
    expect(String(begun.res.headers.location)).not.toContain('calendar');
  });

  it.each(BAD)('a bad next is dropped: %j', async (bad) => {
    const { req } = await app();
    const { begun, done } = await signIn(req, provider, bad);
    expect(begun.next).toBeUndefined();
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe('/host');
  });

  it('a tampered cookie is ignored', async () => {
    const { req } = await app();
    const begun = await start(
      req,
      provider,
      `?next=${encodeURIComponent(CALENDAR)}`,
    );
    const [name, value] = (begun.next ?? '').split('=');
    const [, mac] = decodeURIComponent(value).split('.');
    const forgeries = [
      // Another path under the same signature.
      `${Buffer.from('/host/create').toString('base64url')}.${mac}`,
      // An outside address under the same signature.
      `${Buffer.from('//evil.example').toString('base64url')}.${mac}`,
      // The bare address, unsigned.
      '/host/create',
      'https://evil.example',
      // Signed with another secret.
      sealNext('/host/create', begun.state, 'x'.repeat(48)),
      // Signed by us, for another sign-in.
      sealNext('/host/create', 'some-other-state', SECRET),
      '',
    ];
    for (const forged of forgeries) {
      // eslint-disable-next-line no-await-in-loop
      const again = await start(req, provider);
      // eslint-disable-next-line no-await-in-loop
      const done = await finish(req, provider, again.state, [
        again.oauth,
        `${name}=${encodeURIComponent(forged)}`,
      ]);
      expect(`${forged} → ${String(done.headers.location)}`).toBe(
        `${forged} → /host`,
      );
    }
  });

  it('an address sealed for one sign-in does not ride another', async () => {
    const { req } = await app();
    const first = await start(
      req,
      provider,
      `?next=${encodeURIComponent(CALENDAR)}`,
    );
    const second = await start(req, provider);
    const done = await finish(req, provider, second.state, [
      second.oauth,
      first.next,
    ]);
    expect(done.headers.location).toBe('/host');
  });

  it('a next on the callback itself is never read', async () => {
    const { req } = await app();
    const begun = await start(req, provider);
    for (const next of [CALENDAR, '//evil.example', 'https://evil.example']) {
      // eslint-disable-next-line no-await-in-loop
      const again = await start(req, provider);
      // eslint-disable-next-line no-await-in-loop
      const done = await finish(
        req,
        provider,
        again.state,
        [again.oauth],
        `&next=${encodeURIComponent(next)}&redirect=${encodeURIComponent(next)}`,
      );
      expect(done.headers.location).toBe('/host');
    }
    expect(begun.next).toBeUndefined();
  });

  it('the cookie is used once', async () => {
    const { req } = await app();
    const { done } = await signIn(req, provider, CALENDAR);
    expect(raw(done)).toContainEqual(
      expect.stringMatching(/^host_next=; Path=\/host\/auth; .*Max-Age=0/),
    );
  });

  it('a cancelled sign-in clears the cookie and offers the same address again', async () => {
    const { req } = await app();
    const begun = await start(
      req,
      provider,
      `?next=${encodeURIComponent(CALENDAR)}`,
    );
    const done = await req
      .get(`${ROUTES[provider].done}?state=${begun.state}&error=access_denied`)
      .set('Cookie', [begun.oauth, begun.next].join('; '));
    expect(done.status).toBe(400);
    expect(done.text).toContain('Sign-in was cancelled.');
    expect(done.text).toContain(
      `href="/host/auth/meetup/start?next=${CALENDAR_ENCODED}"`,
    );
    expect(raw(done)).toContainEqual(
      expect.stringMatching(/^host_next=; .*Max-Age=0/),
    );
  });

  it('no next, no change', async () => {
    const { req } = await app();
    const { begun, done } = await signIn(req, provider);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe('/host');
    expect(raw(begun.res).join('\n')).not.toContain('host_next');
    expect(raw(done).join('\n')).not.toContain('host_next');
  });

  it('a refused sign-in goes nowhere, whatever it asked for', async () => {
    const { req } = await app({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-a-host' }),
    });
    const { done } = await signIn(req, provider, CALENDAR);
    expect(done.status).toBe(403);
    expect(done.headers.location).toBeUndefined();
  });
});

describe('where each role may land', () => {
  it('a host lands on any host page, a pay address included', async () => {
    const { req } = await app();
    expect((await signIn(req, 'meetup', PAY)).done.headers.location).toBe(PAY);
    expect(
      (await signIn(req, 'meetup', '/host/create')).done.headers.location,
    ).toBe('/host/create');
  });

  it('a member lands on a member page, and otherwise on Home', async () => {
    const { req } = await app({ resolve: vi.fn().mockResolvedValue(MEMBER) });
    const landing = async (next: string) =>
      (await signIn(req, 'discord', next)).done.headers.location;
    expect(await landing('/host/wrapped?year=2026')).toBe(
      '/host/wrapped?year=2026',
    );
    expect(await landing('/host/path/quiz')).toBe('/host/path/quiz');
    // A pay address: sent on to it, as the owner asked ("when we are
    // coming from a payment link, then we should automatically forward to
    // the payment link after signing in"). The pay page is outside the
    // member gate.
    expect(await landing(PAY)).toBe(PAY);
    // Host pages: Home, not a 403 straight after signing in.
    expect(await landing(CALENDAR)).toBe('/host');
    // Their own request and the form: the gate decides when they arrive.
    expect(await landing('/host/create')).toBe('/host/create');
    expect(await landing('/host/create?day=2026-11-20')).toBe(
      '/host/create?day=2026-11-20',
    );
    expect(await landing('/host/requests/12')).toBe('/host/requests/12');
    expect(await landing('/host/requests/12?resent=changed')).toBe(
      '/host/requests/12?resent=changed',
    );
    // A copy is never theirs: Home, not a 403 straight after signing in.
    for (const next of [
      '/host/create?copy=311111111',
      '/host/create?day=2026-11-20&copy=1',
      '/host/create?Copy=1',
      '/host/create?copy%5B%5D=1',
      '/host/create?copy[]=1',
      '/host/create?copy',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      expect(await landing(next), next).toBe('/host');
      expect(landingFor('member', next), next).toBe('/host');
      expect(landingFor('host', next), next).toBe(next);
    }
    // Nothing near them.
    for (const next of [
      '/host/requests/abc',
      '/host/requests/0',
      '/host/requests/12/edit',
      '/host/requests/12/../../calendar',
      '/host/requests',
      '/host/create/x',
      '/host/create/../calendar',
      '/host/created',
      '/host/requests/12%2F..%2F..%2Fcalendar',
      '//evil.example/host/create',
      'https://evil.example/host/requests/12',
      '/host/create\\evil.example',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const to = await landing(next);
      expect(to === '/host' || to === undefined, next).toBe(true);
    }
    expect(await landing('/host/wrapped/x')).toBe('/host');
    expect(await landing('/host/attendee')).toBe('/host');
  });

  it('a member goes back to the check-in page they asked for, with check-in on for them', async () => {
    const CHECKIN = '/host/events/900/checkin';
    const land = async (next: string, checkin?: HostRouterDeps['checkin']) => {
      const { req } = await app({
        resolve: vi.fn().mockResolvedValue(MEMBER),
        checkin,
      });
      return (await signIn(req, 'meetup', next)).done.headers.location;
    };
    const on = vi.fn().mockResolvedValue(true);
    expect(await land(CHECKIN, on)).toBe(CHECKIN);
    // Asked about the person who just signed in.
    expect(on.mock.calls[0][0]).toMatchObject({
      userId: MEETUP_SELF.id,
      role: 'member',
    });
    expect(await land(`${CHECKIN}?edit=1`, on)).toBe(`${CHECKIN}?edit=1`);
    // Off, unreadable, or not wired: Home, as before.
    expect(await land(CHECKIN, vi.fn().mockResolvedValue(false))).toBe('/host');
    expect(await land(CHECKIN, vi.fn().mockRejectedValue(new Error('x')))).toBe(
      '/host',
    );
    expect(await land(CHECKIN)).toBe('/host');
    // The page only, and nothing near it.
    for (const next of [
      `${CHECKIN}/mark`,
      `${CHECKIN}/finish`,
      `${CHECKIN}/photo/12`,
      `${CHECKIN}/`,
      '/host/events/0900/checkin',
      '/host/events/900',
      '/host/events/900/fee',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      expect(await land(next, on), next).toBe('/host');
    }
    // The flag is read for that page only.
    const unread = vi.fn().mockResolvedValue(true);
    await land(CALENDAR, unread);
    expect(unread).not.toHaveBeenCalled();
    expect(landingFor('attendee', CHECKIN, true)).toBe('/host/attendee');
  });

  it('only a member is sent to the request form or a request page', () => {
    for (const next of ['/host/create', '/host/requests/12']) {
      expect(landingFor('member', next), next).toBe(next);
      expect(landingFor('host', next), next).toBe(next);
      // An attendee's session only ever starts from a pay address; were
      // one to carry another, it goes to their own page.
      expect(landingFor('attendee', next), next).toBe('/host/attendee');
    }
    expect(landingFor('attendee', undefined)).toBe('/host/attendee');
    expect(landingFor('member', undefined)).toBe('/host');
  });

  it('an attendee lands on the pay address they came from', async () => {
    const { req } = await app({
      resolve: vi
        .fn()
        .mockResolvedValue({ kind: 'refused', reason: 'not-linked' }),
      attendees: vi.fn().mockResolvedValue(true),
    });
    const { done } = await signIn(req, 'meetup', PAY);
    expect(done.status).toBe(302);
    expect(done.headers.location).toBe(PAY);
    // Their own page is still there, for a session with nowhere to go.
    const page = await req
      .get('/host/attendee')
      .set('Cookie', setCookie(done, 'host_sid') ?? '');
    expect(page.status).toBe(200);
  });
});
