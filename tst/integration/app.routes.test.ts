import nock from 'nock';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import app, { appErrorHandler } from '../../src/app.js';
import {
  BASE_DISCORD_BOT_URL,
  PUBLIC_APP_ORIGIN,
} from '../../src/constants.js';
import {
  claimOAuthState,
  createOAuthState,
  createOrganizerRenewState,
  resolveOAuthState,
} from '../../src/lib/client/oauth/state.js';
import { ApplicationCache } from '../../src/util/cache.js';
import {
  LoopbackClient,
  closeServers,
  serve,
} from '../setup/loopbackServer.js';

let http: LoopbackClient;
beforeAll(async () => {
  http = await serve(app);
});
afterAll(closeServers);

// Every request below is a FRESH supertest client with no cookie jar: the
// chain must work when each hop arrives from a different browser context
// (the iOS failure mode that killed the grant/session flow). Assertions on
// set-cookie prove the app never even tries to establish a session.

afterEach(() => {
  nock.cleanAll();
});

const nockMeetupExchange = () =>
  nock('https://secure.meetup.com').post('/oauth2/access').reply(200, {
    access_token: 'meetup-access',
    refresh_token: 'meetup-refresh',
    expires_in: 3600,
  });

/** The Discord hop after Meetup: signs in as `id` from the page's own link. */
const confirmWithDiscord = async (page: string, id: string) => {
  nock('https://discord.com')
    .post('/api/oauth2/token')
    .reply(200, { access_token: 'discord-access' });
  nock('https://discord.com')
    .get('/api/v10/users/@me')
    .reply(200, { id, username: 'sample' });
  const state = /[?&;]state=(connect-[A-Za-z0-9_-]+)/.exec(page)?.[1];
  return http.get(`/host/auth/discord/callback?state=${state}&code=dcode`);
};

describe('cookie-free OAuth chain', () => {
  it('rejects a replayed state after the Meetup callback consumes it', async () => {
    const state = await createOAuthState('user-1b');

    nockMeetupExchange();
    const first = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode`,
    );
    expect(first.status).toBe(200);

    const replay = await http.get(
      `/connect/meetup/callback?state=${state}&code=another-code`,
    );
    expect(replay.status).toBe(400);
    expect(replay.text).toContain('expired');
  });

  it('completes the Meetup chain with a fresh client per hop and no cookies', async () => {
    const id = '100000000000000011';
    const state = await createOAuthState(id);

    const meetupAuthorize = await http.get(`/connect/meetup?state=${state}`);
    expect(meetupAuthorize.status).toBe(302);
    expect(meetupAuthorize.headers.location).toContain(
      'https://secure.meetup.com/oauth2/authorize',
    );

    nockMeetupExchange();
    const meetupCb = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode`,
    );
    expect(meetupCb.status).toBe(200);
    const cache = await ApplicationCache();
    expect(await cache.get(`${id}-meetup-tokens`)).toBeFalsy();

    const discordCb = await confirmWithDiscord(meetupCb.text, id);
    expect(discordCb.status).toBe(200);
    expect(JSON.parse(await cache.get(`${id}-meetup-tokens`))).toMatchObject({
      accessToken: 'meetup-access',
    });
  });

  it('keeps the token set long enough for its refresh token to be used', async () => {
    const id = '100000000000000012';
    const state = await createOAuthState(id);
    const cache = await ApplicationCache();
    const set = vi.spyOn(cache, 'set');

    nockMeetupExchange();
    const meetupCb = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode`,
    );
    expect(meetupCb.status).toBe(200);
    expect((await confirmWithDiscord(meetupCb.text, id)).status).toBe(200);

    // The cache default (12 hours) discards the refresh token before it has
    // ever been needed twice; the set is stored for 30 days instead.
    const tokenWrite = set.mock.calls.find(
      ([key]) => key === `${id}-meetup-tokens`,
    );
    expect(tokenWrite?.[2]).toBe(30 * 24 * 60 * 60);
    set.mockRestore();
  });

  it('rejects an unknown state with the expired-link page', async () => {
    for (const path of [
      '/connect/meetup?state=nope',
      '/connect/meetup/callback?state=nope&code=x',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await http.get(path);
      expect(res.status).toBe(400);
      expect(res.text).toContain('expired');
    }
  });

  it('shows the denied page when the provider returns an error', async () => {
    const state = await createOAuthState('user-3');
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&error=access_denied`,
    );
    expect(res.status).toBe(400);
    expect(res.text).toContain('cancelled or denied');
  });

  it('shows the failure page when the token exchange fails', async () => {
    const state = await createOAuthState('user-4');
    nock('https://secure.meetup.com').post('/oauth2/access').reply(500, {});
    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=bad`,
    );
    expect(res.status).toBe(502);
    expect(res.text).toContain('Could not complete');
  });

  it('renders the branded page when the cache is unreachable', async () => {
    const cache = await ApplicationCache();
    const getSpy = vi
      .spyOn(cache, 'get')
      .mockRejectedValueOnce(new Error('cache down'));

    const res = await http.get('/connect/meetup?state=whatever');

    expect(res.status).toBe(500);
    expect(res.text).toContain('discord://-/channels/');
    expect(res.text).not.toContain('<pre>');
    getSpy.mockRestore();
  });

  it('keeps the /redirect trampoline working', async () => {
    const encoded = Buffer.from('http://localhost:5000/target').toString(
      'base64',
    );
    const res = await http.get(`/redirect/${encoded}?a=1`);
    expect(res.status).toBe(307);
    expect(res.headers.location).toBe('http://localhost:5000/target?a=1');
  });

  const trampoline = (target: string) =>
    `/redirect/${Buffer.from(target).toString('base64')}`;

  it('still redirects the production Meetup callback through the trampoline', async () => {
    const res = await http.get(
      `${trampoline(`${PUBLIC_APP_ORIGIN}/connect/meetup/callback`)}?code=c&state=s`,
    );
    expect(res.status).toBe(307);
    expect(res.headers.location).toBe(
      `${PUBLIC_APP_ORIGIN}/connect/meetup/callback?code=c&state=s`,
    );
  });

  it('redirects to a 127.0.0.1 dev target', async () => {
    const res = await http.get(trampoline('http://127.0.0.1:5055/x'));
    expect(res.status).toBe(307);
    expect(res.headers.location).toBe('http://127.0.0.1:5055/x');
  });

  it('refuses targets outside the allow-list with the branded page', async () => {
    const targets = [
      'https://evil.example/',
      `https://${new URL(PUBLIC_APP_ORIGIN).host}.evil.example/`,
      `https://${new URL(PUBLIC_APP_ORIGIN).host}@evil.example/`,
      `blob:${PUBLIC_APP_ORIGIN}/x`,
      'javascript:alert(1)',
      'https://localhost/',
    ];
    const responses = await Promise.all(
      targets.map((target) => http.get(trampoline(target))),
    );
    responses.forEach((res, i) => {
      expect(res.status, targets[i]).toBe(400);
      expect(res.headers.location, targets[i]).toBeUndefined();
      expect(res.text).toContain('This link is not valid');
    });
  });

  it('answers malformed input with 400, not 500', async () => {
    const res = await http.get('/redirect/@@@');
    expect(res.status).toBe(400);
  });

  it('the root sends visitors to the host sign-in front door', async () => {
    const res = await http.get('/');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host');
  });

  it('a host- state that came back through the herokuapp address is forwarded to the main origin', async () => {
    const state = `host-${'b'.repeat(43)}`;
    const res = await http
      .get(`/connect/meetup/callback?state=${state}&code=mcode`)
      .set('Host', 'meetup-discord-bot.herokuapp.com');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `${PUBLIC_APP_ORIGIN}/host/auth/meetup/complete?state=${state}&code=mcode`,
    );
  });

  it('never shows the default Express 404 for a stale or mistyped URL', async () => {
    const res = await http.get('/no-such-page');
    expect(res.status).toBe(404);
    expect(res.text).toContain('discord://-/channels/');
    expect(res.text).not.toContain('<pre>');
  });
});

describe('Meetup callback: organizer login renewal', () => {
  const HASH = 'c'.repeat(64);

  it('the Meetup callback hands an organizer-renew state to the dashboard completion path (only state/code/error forwarded)', async () => {
    const state = await createOrganizerRenewState('user-org-1', HASH);
    const exchange = nockMeetupExchange();

    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode&error=access_denied` +
        '&next=https%3A%2F%2Fevil.example&redirect=%2F%2Fevil.example&code_verifier=x&sid=y',
    );

    expect(res.status).toBe(302);
    // Absolute, on the main origin: the dashboard session cookie lives there
    // even when Meetup came back through the herokuapp address.
    const location = new URL(res.headers.location);
    expect(location.origin).toBe(new URL(BASE_DISCORD_BOT_URL).origin);
    expect(location.pathname).toBe('/dashboard/organizer-login/complete');
    expect([...location.searchParams.entries()]).toEqual([
      ['state', state],
      ['code', 'mcode'],
      ['error', 'access_denied'],
    ]);
    expect(res.headers['set-cookie']).toBeUndefined();
    // Neither exchanged nor consumed nor claimed: the dashboard does that.
    expect(exchange.isDone()).toBe(false);
    expect(await resolveOAuthState(state)).toMatchObject({
      purpose: 'organizer-renew',
    });
    expect(await claimOAuthState(state)).toBe(true);
  });

  it('forwards only the parameters Meetup actually sent', async () => {
    const state = await createOrganizerRenewState('user-org-2', HASH);

    const withCode = await http.get(
      `/connect/meetup/callback?state=${state}&code=only-code`,
    );
    const repeated = await http.get(
      `/connect/meetup/callback?state=${state}&code=a&code=b`,
    );

    expect(withCode.headers.location).toBe(
      `${BASE_DISCORD_BOT_URL}/dashboard/organizer-login/complete?state=${state}&code=only-code`,
    );
    expect(repeated.headers.location).toBe(
      `${BASE_DISCORD_BOT_URL}/dashboard/organizer-login/complete?state=${state}`,
    );
  });

  it('member-link states are not handed to the dashboard', async () => {
    const state = await createOAuthState('user-link-1');
    nockMeetupExchange();

    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode&next=%2Fdashboard`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('Continue with Discord');
    expect(await resolveOAuthState(state)).toBeUndefined();
  });
});

describe('Meetup callback: host dashboard sign-in', () => {
  it('forwards a host- state to the host completion path without reading Redis', async () => {
    const state = `host-${'a'.repeat(43)}`;
    const cache = await ApplicationCache();
    const get = vi.spyOn(cache, 'get');
    const exchange = nockMeetupExchange();

    const res = await http.get(
      `/connect/meetup/callback?state=${state}&code=mcode&next=%2F%2Fevil.example`,
    );

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      `${BASE_DISCORD_BOT_URL}/host/auth/meetup/complete?state=${state}&code=mcode`,
    );
    expect(get).not.toHaveBeenCalled();
    expect(exchange.isDone()).toBe(false);
    get.mockRestore();
  });

  it('a malformed host- state is not forwarded', async () => {
    const res = await http.get(
      '/connect/meetup/callback?state=host-short&code=mcode',
    );
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });
});

describe('host dashboard mount', () => {
  it('mounts the host dashboard ahead of the generic 404 page, with the framing headers', async () => {
    for (const path of ['/host', '/host/login', '/host/x']) {
      // eslint-disable-next-line no-await-in-loop -- one path at a time
      const res = await http.get(path).set('X-Forwarded-Proto', 'https');
      expect([200, 302, 503], path).toContain(res.status);
      expect(res.headers['x-frame-options'], path).toBe('DENY');
      expect(res.headers['content-security-policy'], path).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.headers['cache-control'], path).toBe('no-store');
    }
  });
});

describe('staff dashboard mount', () => {
  it('mounts the dashboard ahead of the generic 404 page', async () => {
    // Heroku's router marks HTTPS; without it a configured dashboard
    // answers 308 to the HTTPS origin.
    const res = await http
      .get('/dashboard/login')
      .set('X-Forwarded-Proto', 'https');
    expect([200, 503]).toContain(res.status);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('sends the framing headers through the real app, configured or not', async () => {
    for (const path of ['/dashboard', '/dashboard/login', '/dashboard/x']) {
      // eslint-disable-next-line no-await-in-loop -- one path at a time
      const res = await http.get(path).set('X-Forwarded-Proto', 'https');
      expect(res.headers['x-frame-options'], path).toBe('DENY');
      expect(res.headers['content-security-policy'], path).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.headers['x-content-type-options'], path).toBe('nosniff');
      expect(res.headers['cache-control'], path).toBe('no-store');
    }
  });

  it('the app-level error handler is the exported guarded one', () => {
    const stack = (
      app as unknown as { router: { stack: { handle: unknown }[] } }
    ).router.stack;
    expect(stack.at(-1)?.handle).toBe(appErrorHandler);
  });

  it('trusts exactly one proxy hop, never all of them', () => {
    expect(app.get('trust proxy')).toBe(1);
  });
});
