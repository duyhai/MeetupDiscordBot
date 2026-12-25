import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LinkMeetupResult } from '../../../src/lib/hosts/linkMeetup.js';
import type { HostResolution } from '../../../src/lib/hosts/eligibility.js';
import { HOST_LINK_COOKIE } from '../../../src/web/host/linkProof.js';
import type { HostRouterDeps } from '../../../src/web/host/hostRouter.js';
import { LoopbackClient } from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  HOST,
  MEETUP_SELF,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  startMeetup,
} from './hostHarness.js';

afterEach(closeServers);

const NOT_LINKED: HostResolution = { kind: 'refused', reason: 'not-linked' };
const MEMBER: HostResolution = {
  kind: 'member',
  meetupMemberId: MEETUP_SELF.id,
  discordUserId: DISCORD_USER.id,
};
const LINKED: LinkMeetupResult = {
  kind: 'linked',
  meetupId: MEETUP_SELF.id,
  meetupName: 'Ann Sample',
  summary: {
    meetupName: 'Ann Sample',
    meetupMemberUrl: 'https://www.meetup.com/members/4242/',
    rolesGranted: ['Guest Host'],
    hostedCount: 3,
    attendedCount: 12,
  },
};

/** A site where the Discord account has no link yet, and `after` once it has. */
async function setup(
  result: LinkMeetupResult = LINKED,
  after: HostResolution = HOST,
  over: Partial<HostRouterDeps> = {},
) {
  const linkMeetup = vi
    .fn<HostRouterDeps['linkMeetup']>()
    .mockResolvedValue(result);
  const resolve = vi.fn<HostRouterDeps['resolve']>(async (who) => {
    return 'discordUserId' in who ? NOT_LINKED : after;
  });
  const app = await makeHostApp({ linkMeetup, resolve, ...over });
  return { ...app, linkMeetup, resolve };
}

/** The Discord sign-in, up to the page it answers with. */
async function discordSignIn(req: LoopbackClient, next?: string) {
  const start = await req.get(
    `/host/auth/discord/start${next ? `?next=${encodeURIComponent(next)}` : ''}`,
  );
  const state = locationOf(start).searchParams.get('state') ?? '';
  const cookies = ['host_oauth_discord', 'host_next']
    .map((name) => setCookie(start, name))
    .filter(Boolean)
    .join('; ');
  const page = await req
    .get(`/host/auth/discord/callback?state=${state}&code=c`)
    .set('Cookie', cookies);
  const href = /href="(https:\/\/secure\.meetup\.com\/[^"]+)"/.exec(
    page.text,
  )?.[1];
  return {
    page,
    cookie: setCookie(page, HOST_LINK_COOKIE) ?? '',
    state: href
      ? (new URL(href.replaceAll('&amp;', '&')).searchParams.get('state') ?? '')
      : '',
  };
}

const finish = (
  req: LoopbackClient,
  state: string,
  cookie: string,
  query = '&code=m',
) =>
  req
    .get(`/host/auth/meetup/complete?state=${state}${query}`)
    .set('Cookie', cookie);

describe('signed in with Discord, no Meetup account linked', () => {
  it('one press opens Meetup, with the steps folded away', async () => {
    const { req, cache } = await setup();
    const { page, cookie, state } = await discordSignIn(req);
    expect(page.status).toBe(403);
    expect(page.text).toContain('<h1>Link your Meetup account</h1>');
    expect(page.text).toMatch(/Signed in to Discord as[\s\S]*Dee/);
    expect(page.text).toContain('Not you?');
    expect(page.text).toContain('What happens next?');
    expect(page.text).not.toContain('<details class="ui-collapsible" open>');
    expect(page.text).not.toContain('press Verify');
    expect(state).toMatch(/^host-/);
    expect(cookie).not.toBe('');
    // Nothing kept on our side before both accounts are proven.
    expect(setCookie(page, 'host_sid')).toBeUndefined();
    expect(cache.values.size).toBe(0);
  });

  it('links the proven account, signs them in and says so', async () => {
    const { req, linkMeetup, resolve, cache } = await setup();
    const { cookie, state } = await discordSignIn(req);
    const done = await finish(req, state, cookie);
    expect(linkMeetup).toHaveBeenCalledWith({
      discordUserId: DISCORD_USER.id,
      code: 'm',
    });
    expect(resolve).toHaveBeenLastCalledWith({ meetupMemberId: '4242' });
    expect(done.status).toBe(200);
    expect(done.text).toContain('Your accounts are linked');
    expect(done.text).toContain('Ann Sample');
    expect(done.text).toContain('Dee');
    expect(done.text).toContain('Guest Host');
    expect(done.text).toContain('12 attended, 3 hosted. Badges added.');
    expect(done.text).toMatch(/class="button" href="\/host"/);
    const sid = setCookie(done, 'host_sid') ?? '';
    expect(sid).not.toBe('');
    // The Meetup account is proven too, so every Meetup step is open.
    expect([...cache.values.values()].join()).toContain('"via":"meetup"');
  });

  it('goes on to the page the sign-in was for', async () => {
    const { req } = await setup(LINKED, MEMBER);
    const { cookie, state } = await discordSignIn(req, '/host/wrapped');
    const done = await finish(req, state, cookie);
    expect(done.text).toMatch(/class="button" href="\/host\/wrapped"/);
  });

  it.each([
    [true, '/host/events/777/checkin'],
    [false, '/host'],
  ])(
    'a member who came for a check-in, with it on: %s, goes to %s',
    async (on, landing) => {
      const { req } = await setup(LINKED, MEMBER, { checkin: async () => on });
      const { cookie, state } = await discordSignIn(
        req,
        '/host/events/777/checkin',
      );
      const done = await finish(req, state, cookie);
      expect(done.text).toContain(`class="button" href="${landing}"`);
    },
  );

  it('not in our server: linked, and the way in is a button', async () => {
    const { req } = await setup(
      { kind: 'not-in-server', meetupId: '4242', meetupName: 'Ann Sample' },
      MEMBER,
    );
    const { cookie, state } = await discordSignIn(req);
    const done = await finish(req, state, cookie);
    expect(done.text).toContain('Linked, not in our server yet');
    expect(done.text).toContain('action="/host/link/discord"');
    expect(done.text).toContain('Continue without joining');
    expect(done.text).not.toContain('<dt>Roles</dt>');
  });

  it('roles not updated: linked, and a button that finishes it', async () => {
    const { req } = await setup(
      { kind: 'roles-failed', meetupId: '4242', meetupName: 'Ann Sample' },
      MEMBER,
    );
    const { cookie, state } = await discordSignIn(req);
    const done = await finish(req, state, cookie);
    expect(done.text).toContain('Linked, roles not updated yet');
    expect(done.text).toContain('action="/host/verify/finish"');
    expect(done.text).toContain('Continue for now');
  });

  it('linked, but who they are cannot be checked: no session', async () => {
    const { req, resolve } = await setup();
    const { cookie, state } = await discordSignIn(req);
    resolve.mockRejectedValue(new Error('down'));
    const done = await finish(req, state, cookie);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Your accounts are linked');
    expect(done.text).toContain('Sign in with Meetup');
    expect(setCookie(done, 'host_sid')).toBeUndefined();
  });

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
    '%j: no session, and a way to try again',
    async (result, status, text) => {
      const { req } = await setup(result);
      const { cookie, state } = await discordSignIn(req, '/host/wrapped');
      const done = await finish(req, state, cookie);
      expect(done.status).toBe(status);
      expect(done.text).toContain(text);
      expect(done.text).toContain(
        'href="/host/auth/discord/start?next=%2Fhost%2Fwrapped"',
      );
      expect(done.text).toContain('Back to sign-in');
      expect(setCookie(done, 'host_sid')).toBeUndefined();
    },
  );

  it('cancelled at Meetup: nothing changed, then a new try works', async () => {
    const { req, linkMeetup } = await setup();
    const first = await discordSignIn(req);
    const cancelled = await finish(
      req,
      first.state,
      first.cookie,
      '&error=access_denied',
    );
    expect(cancelled.status).toBe(400);
    expect(cancelled.text).toContain('Cancelled. Nothing was changed.');
    expect(linkMeetup).not.toHaveBeenCalled();
    // The cookie went with the return.
    expect(setCookie(cancelled, HOST_LINK_COOKIE)).toBe(`${HOST_LINK_COOKIE}=`);
    const again = await discordSignIn(req);
    expect((await finish(req, again.state, again.cookie)).status).toBe(200);
  });

  it('links nothing without this browser’s own cookie and state', async () => {
    const exchangeCode = vi.fn();
    const { req, linkMeetup, deps } = await setup();
    deps.meetup.exchangeCode = exchangeCode;
    const mine = await discordSignIn(req);
    const other = await discordSignIn(req);
    const signIn = await startMeetup(req);
    for (const [state, cookie] of [
      [mine.state, ''],
      [mine.state, `${mine.cookie}x`],
      [mine.state, other.cookie],
      [other.state, mine.cookie],
      [mine.state, `${HOST_LINK_COOKIE}=${signIn.cookie.split('=')[1]}`],
      [signIn.state, mine.cookie],
      ['', mine.cookie],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const res = await finish(req, state, cookie);
      expect(res.status).toBe(400);
    }
    expect(linkMeetup).not.toHaveBeenCalled();
    expect(exchangeCode).not.toHaveBeenCalled();
  });

  it('a cookie past its 15 minutes links nothing', async () => {
    let at = Date.now();
    const { req, linkMeetup } = await setup(LINKED, HOST, { now: () => at });
    const { state, cookie } = await discordSignIn(req);
    at += 15 * 60_000;
    expect((await finish(req, state, cookie)).status).toBe(400);
    expect(linkMeetup).not.toHaveBeenCalled();
  });

  it('five finished tries an hour for one Discord account', async () => {
    const { req, linkMeetup } = await setup({ kind: 'cannot-link' });
    // Cancelling at Meetup is not a try.
    const first = await discordSignIn(req);
    await finish(req, first.state, first.cookie, '&error=access_denied');
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- in order
      const { state, cookie } = await discordSignIn(req);
      // eslint-disable-next-line no-await-in-loop -- in order
      statuses.push((await finish(req, state, cookie)).status);
    }
    expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
    expect(linkMeetup).toHaveBeenCalledTimes(5);
  });

  it('a banned person is refused before any link page', async () => {
    const { req } = await setup(LINKED, HOST, {
      resolve: vi.fn().mockResolvedValue({ kind: 'refused', reason: 'banned' }),
    });
    const { page, cookie } = await discordSignIn(req);
    expect(page.status).toBe(403);
    expect(page.text).not.toContain('Link your');
    expect(cookie).toBe('');
  });

  it('someone refused right after linking gets no session', async () => {
    const { req } = await setup(LINKED, { kind: 'refused', reason: 'banned' });
    const { state, cookie } = await discordSignIn(req);
    const done = await finish(req, state, cookie);
    expect(done.status).toBe(403);
    expect(setCookie(done, 'host_sid')).toBeUndefined();
  });
});

describe('signed in with Meetup, no Discord account linked', () => {
  const signIn = async (
    refusal: HostResolution,
    next = '',
    over: Partial<HostRouterDeps> = {},
  ) => {
    const forget = vi.fn().mockResolvedValue(undefined);
    const keep = vi.fn().mockResolvedValue(undefined);
    const app = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(refusal),
      meetupTokens: { keep, forget, usable: vi.fn(), move: vi.fn() },
      ...over,
    });
    const start = await app.req.get(`/host/auth/meetup/start${next}`);
    const state = locationOf(start).searchParams.get('state') ?? '';
    const cookies = ['host_oauth_meetup', 'host_next']
      .map((name) => setCookie(start, name))
      .filter(Boolean)
      .join('; ');
    const page = await finish(app.req, state, cookies);
    return { ...app, page, forget, keep };
  };

  it('offers Discord next, keeps where they were going, and keeps no tokens', async () => {
    const { page, forget, keep } = await signIn(
      NOT_LINKED,
      '?next=%2Fhost%2Fwrapped',
    );
    expect(page.status).toBe(403);
    expect(page.text).toContain('<h1>Link your Discord account</h1>');
    expect(page.text).toMatch(/Signed in to Meetup as[\s\S]*Ann/);
    expect(page.text).toContain(
      'class="button" href="/host/auth/discord/start?next=%2Fhost%2Fwrapped"',
    );
    expect(page.text).toContain('Continue with Discord');
    expect(page.text).not.toContain('<details class="ui-collapsible" open>');
    expect(forget).toHaveBeenCalledWith({ meetup: '4242' });
    expect(keep).not.toHaveBeenCalled();
    expect(setCookie(page, 'host_sid')).toBeUndefined();
  });

  it('"Not you?" says how to use another Meetup account', async () => {
    const { req, page } = await signIn(NOT_LINKED);
    const href = /href="(\/host\/login\?switch=meetup[^"]*)"/.exec(
      page.text,
    )?.[1];
    const login = await req.get(href ?? '/missing');
    expect(login.text).toContain(
      'To use another Meetup account, sign out at meetup.com first.',
    );
    expect((await req.get('/host/login')).text).not.toContain('sign out at');
  });

  it('the page is the same for an unlinked account that may not host', async () => {
    const plain = (text: string) =>
      text.replace(/nonce="[^"]*"/g, '').replace(/host-[\w-]{20,}/g, '');
    const [unlinked, listed] = await Promise.all([
      signIn(NOT_LINKED),
      signIn({ kind: 'refused', reason: 'blacklisted', linked: false }),
    ]);
    expect(listed.page.status).toBe(unlinked.page.status);
    expect(plain(listed.page.text)).toBe(plain(unlinked.page.text));
  });

  it('a linked account that may not host is not told to link', async () => {
    const { page } = await signIn({
      kind: 'refused',
      reason: 'blacklisted',
      linked: true,
    });
    expect(page.text).not.toContain('Link your');
  });

  it('two people on one connection can both link inside a minute', async () => {
    // The limits production has, not the harness's wide one.
    const { req } = await setup(LINKED, HOST, {
      loginLimiter: undefined,
    });
    const statuses: number[] = [];
    for (let person = 0; person < 2; person += 1) {
      for (let round = 0; round < 2; round += 1) {
        /* eslint-disable no-await-in-loop -- in order */
        const meetup = await startMeetup(req);
        statuses.push((await finish(req, meetup.state, meetup.cookie)).status);
        const { state, cookie } = await discordSignIn(req);
        statuses.push((await finish(req, state, cookie)).status);
        /* eslint-enable no-await-in-loop */
      }
    }
    expect(statuses).not.toContain(429);
  });
});
