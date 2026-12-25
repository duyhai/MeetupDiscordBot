import type { RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HostIdentity,
  HostResolution,
  HostResolveDeps,
  resolveHost,
} from '../../../src/lib/hosts/eligibility.js';
import {
  BAN_CHECK_MS,
  HostRouterDeps,
} from '../../../src/web/host/hostRouter.js';
import { LoopbackClient } from '../../setup/loopbackServer.js';
import {
  DISCORD_USER,
  HOST,
  MEETUP_SELF,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
  signInWithDiscord,
  signInWithMeetup,
} from './hostHarness.js';

afterEach(closeServers);

const PAY = '/host/pay/k3x9mm';
const PLAIN = 'The host dashboard is for members who have hosted an event';
const PAY_REFUSED = 'show you how to pay for this event yet';
const ENDED = 'Host dashboard session ended';
const REFUSED = 'Host dashboard sign-in refused';

type Ids = Parameters<HostRouterDeps['isBanned']>[0];

/** A ban list of made-up accounts, and a real resolveHost over it. */
function world(over: Partial<HostRouterDeps> = {}) {
  const banned = new Set<string>();
  const state = { down: false, linked: true, t: Date.now() };
  const isBanned = vi.fn(async ({ meetupIds, discordIds }: Ids) => {
    if (state.down) throw new Error('ban list down');
    return [...meetupIds, ...discordIds].some((id) => banned.has(id));
  });
  const linkedTo = async (id: string) => [id].find(() => state.linked);
  const sources: HostResolveDeps = {
    isBanned,
    discordIdForMeetup: () => linkedTo(DISCORD_USER.id),
    meetupIdForDiscord: () => linkedTo(MEETUP_SELF.id),
    hasGuestHostRole: async () => true,
    pastHostedCount: async () => 3,
    isPromoted: async () => false,
  };
  const audit = vi.fn().mockResolvedValue(true);
  const overrides: Partial<HostRouterDeps> = {
    isBanned,
    resolve: vi.fn((who: HostIdentity) => resolveHost(sources, who)),
    audit,
    now: () => state.t,
    pages: (router) => {
      router.get(['/', '/calendar', '/photo'], (_req, res) => {
        res.send('a host page');
      });
    },
    ...over,
  };
  const audits = (title: string) =>
    audit.mock.calls
      .map(([entry]) => entry as { title: string; description: string })
      .filter((entry) => entry.title === title);
  return { banned, state, isBanned, overrides, audits };
}

async function discordCallback(req: LoopbackClient) {
  const start = await req.get('/host/auth/discord/start');
  const state = locationOf(start).searchParams.get('state') ?? '';
  return req
    .get(`/host/auth/discord/callback?state=${state}&code=c`)
    .set('Cookie', setCookie(start, 'host_oauth_discord') ?? '');
}

async function meetupCallback(req: LoopbackClient, next?: string) {
  const start = await req.get(
    `/host/auth/meetup/start${next ? `?next=${encodeURIComponent(next)}` : ''}`,
  );
  const state = locationOf(start).searchParams.get('state') ?? '';
  const cookies = ['host_oauth_meetup', 'host_next']
    .map((name) => setCookie(start, name))
    .filter(Boolean)
    .join('; ');
  return req
    .get(`/host/auth/meetup/complete?state=${state}&code=m`)
    .set('Cookie', cookies);
}

const withoutNonce = (text: string) =>
  text.replace(/nonce="[^"]*"/g, 'nonce=""');

describe('signing in while on the ban list', () => {
  it.each([
    ['Discord', 'the account used', DISCORD_USER.id, discordCallback],
    ['Discord', 'the linked account', MEETUP_SELF.id, discordCallback],
    ['Meetup', 'the account used', MEETUP_SELF.id, meetupCallback],
    ['Meetup', 'the linked account', DISCORD_USER.id, meetupCallback],
  ])('with %s, %s listed: refused, no session', async (_v, _w, id, signIn) => {
    const { banned, overrides, audits } = world();
    banned.add(id);
    const { req } = await makeHostApp(overrides);
    const res = await signIn(req);
    expect(res.status).toBe(403);
    expect(setCookie(res, 'host_sid')).toBeUndefined();
    expect(res.text).toContain(PLAIN);
    expect(res.text).not.toMatch(/\bban|blacklist/i);
    expect(audits(REFUSED)).toHaveLength(1);
    expect(audits(REFUSED)[0].description).toContain('(banned)');
    await signIn(req);
    expect(audits(REFUSED)).toHaveLength(1);
  });

  it('answers the same page as another plain refusal', async () => {
    const other = await makeHostApp({
      resolve: vi.fn(async (): Promise<HostResolution> => ({
        kind: 'refused',
        reason: 'not-a-host',
      })),
    });
    const plain = await meetupCallback(other.req);
    const { banned, overrides } = world();
    banned.add(MEETUP_SELF.id);
    const { req } = await makeHostApp(overrides);
    const res = await meetupCallback(req);
    expect(res.status).toBe(plain.status);
    expect(withoutNonce(res.text)).toBe(withoutNonce(plain.text));
  });

  it('an unlinked account is not told to link one', async () => {
    const { banned, state, overrides } = world();
    state.linked = false;
    banned.add(DISCORD_USER.id).add(MEETUP_SELF.id);
    const { req } = await makeHostApp(overrides);
    for (const signIn of [discordCallback, meetupCallback]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await signIn(req);
      expect(res.status).toBe(403);
      expect(res.text).not.toMatch(/not linked|Verify/);
      expect(res.text).toContain(PLAIN);
    }
  });

  it('from a pay link: no attendee session, admission not even asked, the usual words', async () => {
    const attendees = vi.fn().mockResolvedValue(true);
    const { banned, overrides } = world({ attendees });
    banned.add(MEETUP_SELF.id);
    const { req } = await makeHostApp(overrides);
    const res = await meetupCallback(req, PAY);
    expect(res.status).toBe(403);
    expect(setCookie(res, 'host_sid')).toBeUndefined();
    expect(attendees).not.toHaveBeenCalled();
    expect(res.text).toContain(PAY_REFUSED);
  });

  it('from a check-in page: refused as well', async () => {
    const { banned, overrides } = world({ checkin: async () => true });
    banned.add(MEETUP_SELF.id);
    const { req } = await makeHostApp(overrides);
    const res = await meetupCallback(req, '/host/events/12/checkin');
    expect(res.status).toBe(403);
    expect(setCookie(res, 'host_sid')).toBeUndefined();
  });

  it('a ban list that cannot be read: try again, no session', async () => {
    const { state, overrides } = world();
    state.down = true;
    const { req } = await makeHostApp(overrides);
    const res = await meetupCallback(req);
    expect(res.status).toBe(503);
    expect(res.text).toContain('try again');
    expect(setCookie(res, 'host_sid')).toBeUndefined();
  });

  it('a lifted ban lets them in again, at once', async () => {
    const { banned, state, overrides } = world();
    const { req } = await makeHostApp(overrides);
    const old = await signInWithMeetup(req);
    banned.add(MEETUP_SELF.id);
    state.t += BAN_CHECK_MS;
    expect((await req.get('/host/calendar').set('Cookie', old)).status).toBe(
      403,
    );
    banned.clear();
    state.t += 1;
    const sid = await signInWithMeetup(req);
    expect((await req.get('/host/calendar').set('Cookie', sid)).status).toBe(
      200,
    );
    expect((await req.get('/host/calendar').set('Cookie', old)).status).toBe(
      302,
    );
  });
});

describe('a session already open when the ban is recorded', () => {
  it('is looked at again within a minute, not later', () => {
    expect(BAN_CHECK_MS).toBeLessThanOrEqual(60_000);
  });

  it.each([
    ['the Meetup account', MEETUP_SELF.id],
    ['the linked Discord account', DISCORD_USER.id],
  ])('%s: every session ends within a minute', async (_what, id) => {
    const { banned, state, overrides, audits } = world();
    const { req } = await makeHostApp(overrides);
    const one = await signInWithMeetup(req);
    const two = await signInWithDiscord(req);
    expect((await req.get('/host/calendar').set('Cookie', one)).status).toBe(
      200,
    );
    banned.add(id);
    state.t += BAN_CHECK_MS - 1;
    expect((await req.get('/host/calendar').set('Cookie', one)).status).toBe(
      200,
    );
    state.t += 1;
    const ended = await req.get('/host/calendar').set('Cookie', one);
    expect(ended.status).toBe(403);
    expect(ended.text).toContain(PLAIN);
    expect(ended.text).not.toMatch(/\bban|blacklist/i);
    expect(setCookie(ended, 'host_sid')).toBe('host_sid=');
    // The other browser: signed out too.
    expect((await req.get('/host/calendar').set('Cookie', two)).status).toBe(
      302,
    );
    expect(audits(ENDED)).toHaveLength(1);
    expect(audits(ENDED)[0].description).toContain('(banned)');
  });

  it('a form post is refused and does nothing', async () => {
    const posted = vi.fn();
    const { banned, overrides } = world({
      pages: (router) => {
        router.post('/create', (_req, res) => {
          posted();
          res.send('made');
        });
      },
    });
    const { req } = await makeHostApp(overrides);
    const sid = await signInWithMeetup(req);
    banned.add(MEETUP_SELF.id);
    const res = await req.post('/host/create').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.text).toContain(PLAIN);
    expect(posted).not.toHaveBeenCalled();
  });

  it('a page outside the gate (the pay page) sees no session', async () => {
    const seen: (string | undefined)[] = [];
    const { banned, overrides } = world({
      publicPages: (router, tools) => {
        router.get('/pay/:slug', (async (req, res) => {
          seen.push((await tools.session(req))?.userId);
          res.send('ok');
        }) as RequestHandler);
      },
    });
    const { req } = await makeHostApp(overrides);
    const sid = await signInWithMeetup(req);
    banned.add(MEETUP_SELF.id);
    await req.get(PAY).set('Cookie', sid);
    expect(seen).toEqual([undefined]);
  });

  it('an attendee session ends too, and admission is not asked again', async () => {
    const attendees = vi.fn().mockResolvedValue(true);
    const { banned, state, overrides } = world({
      attendees,
      resolve: vi.fn(async (): Promise<HostResolution> => ({
        kind: 'refused',
        reason: 'not-linked',
      })),
    });
    const { req } = await makeHostApp(overrides);
    const sid = setCookie(await meetupCallback(req, PAY), 'host_sid') ?? '';
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      200,
    );
    attendees.mockClear();
    banned.add(MEETUP_SELF.id);
    state.t += BAN_CHECK_MS;
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      403,
    );
    expect(attendees).not.toHaveBeenCalled();
  });

  it('an attendee whose Discord link came later ends at the ten-minute re-check', async () => {
    const attendees = vi.fn().mockResolvedValue(true);
    let answer: HostResolution = { kind: 'refused', reason: 'not-linked' };
    const { state, overrides, audits } = world({
      attendees,
      resolve: vi.fn(async () => answer),
    });
    const { req } = await makeHostApp(overrides);
    const sid = setCookie(await meetupCallback(req, PAY), 'host_sid') ?? '';
    attendees.mockClear();
    answer = { kind: 'refused', reason: 'banned' };
    state.t += 10 * 60 * 1000;
    expect((await req.get('/host/attendee').set('Cookie', sid)).status).toBe(
      403,
    );
    expect(attendees).not.toHaveBeenCalled();
    expect(audits(ENDED)).toHaveLength(1);
  });

  it('one read a minute, however many pages and pictures are asked for', async () => {
    const { state, isBanned, overrides, audits, banned } = world();
    const { req } = await makeHostApp(overrides);
    const sid = await signInWithMeetup(req);
    isBanned.mockClear();
    const load = () =>
      Promise.all(
        Array.from({ length: 12 }, async () =>
          req.get('/host/photo').set('Cookie', sid),
        ),
      );
    await load();
    await load();
    expect(isBanned).toHaveBeenCalledTimes(1);
    expect(isBanned).toHaveBeenCalledWith({
      meetupIds: [MEETUP_SELF.id],
      discordIds: [DISCORD_USER.id],
    });
    state.t += BAN_CHECK_MS;
    banned.add(MEETUP_SELF.id);
    const last = await load();
    expect(last.every((res) => res.status !== 200)).toBe(true);
    expect(isBanned).toHaveBeenCalledTimes(2);
    expect(audits(ENDED)).toHaveLength(1);
  });

  it('a ban list that cannot be read: try again, and the session is kept', async () => {
    const { state, overrides } = world();
    const { req } = await makeHostApp(overrides);
    const sid = await signInWithMeetup(req);
    state.down = true;
    for (const path of ['/host/calendar', '/host/login']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await req.get(path).set('Cookie', sid);
      expect(res.status).toBe(503);
      expect(setCookie(res, 'host_sid')).toBeUndefined();
    }
    // Asked again at once, not a minute later.
    state.down = false;
    expect((await req.get('/host/calendar').set('Cookie', sid)).status).toBe(
      200,
    );
  });

  it('signing out needs no ban list', async () => {
    const { state, overrides } = world();
    const { req, cache } = await makeHostApp(overrides);
    const sid = await signInWithMeetup(req);
    const [stored] = [...cache.values.entries()]
      .filter(([key]) => key.startsWith('host-session-'))
      .map(([, value]) => value);
    const { csrfToken } = JSON.parse(stored) as { csrfToken: string };
    state.down = true;
    const res = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .type('form')
      .send({ _csrf: csrfToken });
    expect(res.status).toBe(303);
  });
});

describe('Link your Discord account while on the ban list', () => {
  const linkWorld = () => {
    const linkDiscord = vi.fn();
    const runVerify = vi.fn();
    const w = world({
      members: async () => linkDiscord() as never,
      runVerify,
    });
    w.state.linked = false;
    return { ...w, linkDiscord, runVerify };
  };

  it('the Discord account about to be linked is listed: nothing is linked, every session ends', async () => {
    const { banned, overrides, linkDiscord, runVerify, audits } = linkWorld();
    const { req, cache } = await makeHostApp({
      ...overrides,
      resolve: vi.fn(async () => {
        const { discordUserId: _none, ...unlinked } = HOST as Extract<
          HostResolution,
          { kind: 'host' }
        >;
        return unlinked;
      }),
    });
    const sid = await signInWithMeetup(req);
    const [stored] = [...cache.values.entries()]
      .filter(([key]) => key.startsWith('host-session-'))
      .map(([, value]) => value);
    const { csrfToken } = JSON.parse(stored) as { csrfToken: string };
    const start = await req
      .post('/host/link/discord')
      .set('Cookie', sid)
      .type('form')
      .send({ _csrf: csrfToken });
    const state = /state=(link\.[A-Za-z0-9_.-]+)/.exec(start.text)?.[1] ?? '';
    const oauth = setCookie(start, 'host_oauth_discord') ?? '';
    banned.add(DISCORD_USER.id);
    const res = await req
      .get(`/host/auth/discord/callback?state=${state}&code=c`)
      .set('Cookie', `${sid}; ${oauth}`);
    expect(res.status).toBe(403);
    expect(res.text).toContain(PLAIN);
    expect(linkDiscord).not.toHaveBeenCalled();
    expect(runVerify).not.toHaveBeenCalled();
    expect(audits(ENDED)[0].description).toContain('(banned)');
    expect((await req.get('/host/calendar').set('Cookie', sid)).status).toBe(
      302,
    );
  });
});
