import nock from 'nock';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import app from '../../src/app.js';
import {
  createOAuthState,
  createStaffLinkState,
} from '../../src/lib/client/oauth/state.js';
import { ApplicationCache } from '../../src/util/cache.js';
import {
  LoopbackClient,
  closeServers,
  serve,
} from '../setup/loopbackServer.js';

// Made-up accounts. Every request is a fresh client with no cookies, as when
// a phone finishes a step in another browser.
const ASKER = '100000000000000001';
const SOMEONE_ELSE = '100000000000000002';
const KEY = `${ASKER}-meetup-tokens`;
const CALLBACK = '/host/auth/discord/callback';

let http: LoopbackClient;
beforeAll(async () => {
  http = await serve(app);
});
afterAll(closeServers);

beforeEach(async () => {
  const cache = await ApplicationCache();
  await cache.remove(KEY);
  await cache.remove(`${SOMEONE_ELSE}-meetup-tokens`);
});
afterEach(() => {
  nock.cleanAll();
  vi.restoreAllMocks();
});

const saved = async (key = KEY) => (await ApplicationCache()).get(key);

const nockMeetup = () =>
  nock('https://secure.meetup.com').post('/oauth2/access').reply(200, {
    access_token: 'meetup-access',
    refresh_token: 'meetup-refresh',
    expires_in: 3600,
  });

const nockDiscord = (id: string, name = 'Sample Person') => {
  nock('https://discord.com')
    .post('/api/oauth2/token')
    .reply(200, { access_token: 'discord-access' });
  nock('https://discord.com')
    .get('/api/v10/users/@me')
    .reply(200, { id, username: 'sample', global_name: name });
};

/** The page's Discord sign-in link, as a browser would read it. */
const signInLink = (page: string): URL => {
  const href = /href="(https:\/\/discord\.com\/oauth2\/authorize[^"]*)"/.exec(
    page,
  )?.[1];
  expect(href, 'a Discord sign-in link on the page').toBeDefined();
  return new URL((href ?? '').replaceAll('&amp;', '&'));
};

/** Approves on Meetup; returns the state of the Discord step that follows. */
const approveOnMeetup = async () => {
  const state = await createOAuthState(ASKER);
  nockMeetup();
  const page = await http.get(
    `/connect/meetup/callback?state=${state}&code=mcode`,
  );
  return { page, state };
};

const discordState = (page: string) =>
  signInLink(page).searchParams.get('state');

describe('Connect to Meetup is confirmed with Discord', () => {
  it('saves nothing when only Meetup has approved', async () => {
    const { page } = await approveOnMeetup();
    expect(await saved()).toBeUndefined();
    expect(page.status).toBe(200);
    expect(page.text).toContain('One more step');
    const url = signInLink(page.text);
    expect(url.searchParams.get('scope')).toBe('identify');
    expect(url.searchParams.get('redirect_uri')).toMatch(
      /\/host\/auth\/discord\/callback$/,
    );
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(page.headers['set-cookie']).toBeUndefined();
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
  });

  it('gives the Discord step its own state, never the one in the link', async () => {
    const { page, state } = await approveOnMeetup();
    expect(page.text).not.toContain(state);
    const res = await http.get(`${CALLBACK}?state=connect-${state}&code=c`);
    // Not a state of this step, so it is left to the host site's sign-in.
    expect(res.text).not.toContain('Connected to Meetup');
    expect(await saved()).toBeUndefined();
  });

  it('connects once the same Discord account signs in, without cookies', async () => {
    const { page } = await approveOnMeetup();
    const next = discordState(page.text);
    const cache = await ApplicationCache();
    const set = vi.spyOn(cache, 'set');
    nockDiscord(ASKER);
    const done = await http.get(`${CALLBACK}?state=${next}&code=dcode`);
    expect(done.status).toBe(200);
    expect(done.text).toContain('Connected to Meetup');
    expect(JSON.parse(await saved())).toMatchObject({
      accessToken: 'meetup-access',
    });
    expect(set.mock.calls.find(([key]) => key === KEY)?.[2]).toBe(
      30 * 24 * 60 * 60,
    );

    const replay = await http.get(`${CALLBACK}?state=${next}&code=dcode`);
    expect(replay.status).toBe(400);
    expect(replay.text).toContain('expired');
  });

  it('connects nobody when a different Discord account signs in', async () => {
    const { page } = await approveOnMeetup();
    nockDiscord(SOMEONE_ELSE, '<b>Other</b>');
    const res = await http.get(
      `${CALLBACK}?state=${discordState(page.text)}&code=dcode`,
    );
    expect(res.status).toBe(403);
    expect(res.text).toContain('Nothing was connected');
    expect(res.text).toContain('&lt;b&gt;Other&lt;/b&gt;');
    expect(res.text).not.toContain(ASKER);
    expect(await saved()).toBeUndefined();
    expect(await saved(`${SOMEONE_ELSE}-meetup-tokens`)).toBeUndefined();

    // Signed in to the wrong account by mistake: the page's link still works.
    nockDiscord(ASKER);
    const again = await http.get(
      `${CALLBACK}?state=${discordState(res.text)}&code=dcode2`,
    );
    expect(again.status).toBe(200);
    expect(await saved()).toBeDefined();
  });

  it('offers another try when Discord was cancelled', async () => {
    const { page } = await approveOnMeetup();
    const next = discordState(page.text);
    const res = await http.get(`${CALLBACK}?state=${next}&error=access_denied`);
    expect(res.status).toBe(400);
    expect(discordState(res.text)).toBe(next);
    expect(await saved()).toBeUndefined();
  });

  it('saves nothing when Discord cannot say who signed in', async () => {
    const { page } = await approveOnMeetup();
    nock('https://discord.com').post('/api/oauth2/token').reply(500, {});
    const res = await http.get(
      `${CALLBACK}?state=${discordState(page.text)}&code=dcode`,
    );
    expect(res.status).toBe(502);
    expect(signInLink(res.text)).toBeDefined();
    expect(await saved()).toBeUndefined();
  });

  it('refuses an unknown state before asking Discord anything', async () => {
    const res = await http.get(
      `${CALLBACK}?state=connect-${'a'.repeat(43)}&code=c`,
    );
    expect(res.status).toBe(400);
    expect(res.text).toContain('expired');
  });

  it("leaves the host site's own Discord sign-in alone", async () => {
    const res = await http.get(`${CALLBACK}?state=${'a'.repeat(43)}&code=c`);
    expect(res.text).not.toContain('discord://-/channels/');
  });
});

describe('a link started on the staff dashboard', () => {
  it('goes on to the dashboard, with nothing exchanged or stored here', async () => {
    const state = await createStaffLinkState(ASKER, 'a'.repeat(64), 'home');
    // No nock: a token exchange here would fail the request.
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode`,
    );
    expect(res.status).toBe(302);
    const to = new URL(res.headers.location, 'https://sample.test');
    expect(to.pathname).toBe('/dashboard/link/meetup/complete');
    expect(to.searchParams.get('state')).toBe(state);
    expect(to.searchParams.get('code')).toBe('mcode');
    expect(await saved()).toBeUndefined();
  });

  it('a cancel at Meetup goes on to the dashboard too', async () => {
    const state = await createStaffLinkState(ASKER, 'a'.repeat(64), 'home');
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&error=access_denied`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=access_denied');
  });
});
