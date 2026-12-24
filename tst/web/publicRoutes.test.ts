import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import app from '../../src/app.js';
import {
  APP_ORIGINS,
  COMMUNITY_RULES_URL,
  COMMUNITY_WIKI_URL,
  GUEST_HOST_GUIDE_URL,
  LEGACY_APP_ORIGIN,
  NO_SHOW_APPEAL_URL,
  NO_SHOW_POLICY_URL,
  PUBLIC_APP_ORIGIN,
} from '../../src/constants.js';
import {
  keptOnLegacyHost,
  legacyHostRedirect,
} from '../../src/web/publicRoutes.js';
import {
  LoopbackClient,
  closeServers,
  serve,
} from '../setup/loopbackServer.js';

const LEGACY_HOST = 'meetup-discord-bot.herokuapp.com';
const MAIN_HOST = '1.5genasians.org';

let http: LoopbackClient;
beforeAll(async () => {
  http = await serve(app);
});
afterAll(closeServers);

describe('origins', () => {
  it('1.5genasians.org is the main origin; herokuapp stays accepted', () => {
    expect(PUBLIC_APP_ORIGIN).toBe('https://1.5genasians.org');
    expect(LEGACY_APP_ORIGIN).toBe('https://meetup-discord-bot.herokuapp.com');
    expect(APP_ORIGINS).toEqual([PUBLIC_APP_ORIGIN, LEGACY_APP_ORIGIN]);
  });
});

describe('origins on a rollback', () => {
  it('PUBLIC_APP_ORIGIN set back to herokuapp keeps 1.5genasians.org accepted', async () => {
    vi.resetModules();
    vi.stubEnv('PUBLIC_APP_ORIGIN', 'https://meetup-discord-bot.herokuapp.com');
    try {
      const rolled = await import('../../src/constants.js');
      const { allowedRedirectTarget } =
        await import('../../src/util/redirectTarget.js');
      expect(rolled.PUBLIC_APP_ORIGIN).toBe(
        'https://meetup-discord-bot.herokuapp.com',
      );
      expect([...rolled.APP_ORIGINS].sort()).toEqual(
        [
          'https://1.5genasians.org',
          'https://meetup-discord-bot.herokuapp.com',
        ].sort(),
      );
      expect(
        allowedRedirectTarget(
          'https://1.5genasians.org/connect/meetup/callback',
        ),
      ).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('short links', () => {
  it('/noshow and /appeal 302 to the policy page and the appeal form', async () => {
    const noshow = await http.get('/noshow').set('Host', MAIN_HOST);
    expect(noshow.status).toBe(302);
    expect(noshow.headers.location).toBe(NO_SHOW_POLICY_URL);
    const appeal = await http.get('/appeal').set('Host', MAIN_HOST);
    expect(appeal.status).toBe(302);
    expect(appeal.headers.location).toBe(NO_SHOW_APPEAL_URL);
  });

  it('/wiki, /rules and /guest-host 302 to their Notion pages', async () => {
    const targets: Record<string, string> = {
      '/wiki': COMMUNITY_WIKI_URL,
      '/rules': COMMUNITY_RULES_URL,
      '/guest-host': GUEST_HOST_GUIDE_URL,
    };
    expect(COMMUNITY_WIKI_URL).toBe(
      'https://15genasian.notion.site/1-5-Community-Wiki-e9fc71cb71324c00a4115f595d16b7a9',
    );
    expect(COMMUNITY_RULES_URL).toBe(
      'https://15genasian.notion.site/Community-Rules-b2ae9756fac6452480473b4736c559fd',
    );
    expect(GUEST_HOST_GUIDE_URL).toBe(
      'https://15genasian.notion.site/Guide-to-Hosting-00727b5297f94894bbf9f6f5142872d3',
    );
    const entries = Object.entries(targets);
    const responses = await Promise.all(
      entries.map(([path]) => http.get(path).set('Host', MAIN_HOST)),
    );
    responses.forEach((res, i) => {
      const [path, target] = entries[i];
      expect(res.status, path).toBe(302);
      expect(res.headers.location, path).toBe(target);
    });
  });

  it('/wiki, /rules and /guest-host pass no query on', async () => {
    const paths = ['/wiki', '/rules', '/guest-host'];
    const responses = await Promise.all(
      paths.map((path) =>
        http
          .get(`${path}?next=https://evil.example&utm=x`)
          .set('Host', MAIN_HOST),
      ),
    );
    responses.forEach((res, i) => {
      expect(res.status, paths[i]).toBe(302);
      expect(res.headers.location, paths[i]).not.toContain('?');
      expect(res.headers.location, paths[i]).not.toContain('evil');
    });
  });

  it('/host is still the host area, not the hosting guide', async () => {
    const res = await http.get('/host').set('Host', MAIN_HOST);
    expect(res.headers.location ?? '').not.toBe(GUEST_HOST_GUIDE_URL);
  });

  it('pass no query on and set no cookie', async () => {
    const res = await http
      .get('/noshow?next=https://evil.example&utm=x')
      .set('Host', MAIN_HOST);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(NO_SHOW_POLICY_URL);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a trailing slash still works; other cases and methods do not', async () => {
    expect((await http.get('/noshow/')).headers.location).toBe(
      NO_SHOW_POLICY_URL,
    );
    expect((await http.get('/NoShow')).status).toBe(404);
    expect((await http.post('/noshow')).status).toBe(404);
    expect((await http.get('/Rules')).status).toBe(404);
    expect((await http.get('/faq')).status).toBe(404);
  });
});

describe('root', () => {
  it('/ 302s to the host and member sign-in front door', async () => {
    const res = await http.get('/').set('Host', MAIN_HOST);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host');
  });

  it('an unknown path still gets the branded 404', async () => {
    const res = await http.get('/no-such-page').set('Host', MAIN_HOST);
    expect(res.status).toBe(404);
    expect(res.text).toContain('discord://-/channels/');
  });
});

describe("a request post's Dashboard button", () => {
  it("/requests/<id> hands on to the staff dashboard's hop, reading no cookie", async () => {
    const res = await http
      .get('/requests/17')
      .set('Host', MAIN_HOST)
      .set('Cookie', 'dash_sid=x; host_sid=y');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/dashboard/request-link/17');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('passes no query on', async () => {
    const res = await http
      .get('/requests/17?next=https://evil.example')
      .set('Host', MAIN_HOST);
    expect(res.headers.location).toBe('/dashboard/request-link/17');
  });

  it('anything but a request id is the 404', async () => {
    for (const path of [
      '/requests/0',
      '/requests/abc',
      '/requests/17x',
      '/requests/%2F%2Fevil.example',
      '/requests/1234567890123456789',
      '/requests',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one path at a time
      const res = await http.get(path).set('Host', MAIN_HOST);
      expect(res.status, path).toBe(404);
    }
  });
});

describe('the pay link in an event description', () => {
  it('/pay/<slug> goes to the pay page, reading and setting no cookie', async () => {
    const res = await http
      .get('/pay/k3x9mm')
      .set('Host', MAIN_HOST)
      .set('Cookie', 'dash_sid=x; host_sid=y');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/host/pay/k3x9mm');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('passes no query on', async () => {
    const res = await http
      .get('/pay/k3x9mm?next=https://evil.example')
      .set('Host', MAIN_HOST);
    expect(res.headers.location).toBe('/host/pay/k3x9mm');
  });

  it('anything but a slug is the 404', async () => {
    for (const path of [
      '/pay/NOPE',
      '/pay/K3X9MM',
      '/pay/k3x9m',
      '/pay/k3x9mmm',
      '/pay/k3x9ml',
      '/pay/%2F%2Fevil.example',
      '/pay/k3x9mm/x',
      '/pay',
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one path at a time
      const res = await http.get(path).set('Host', MAIN_HOST);
      expect(res.status, path).toBe(404);
    }
  });
});

describe('the herokuapp address', () => {
  it('302s GET to the same path and query on 1.5genasians.org', async () => {
    const paths = [
      '/',
      '/noshow',
      '/dashboard',
      '/dashboard/no-shows/2026-09?x=1',
      '/host/login',
      '/connect/meetup?state=s',
      '/host/auth/meetup/complete?state=s&code=c',
    ];
    const responses = await Promise.all(
      paths.map((path) => http.get(path).set('Host', LEGACY_HOST)),
    );
    responses.forEach((res, i) => {
      expect(res.status, paths[i]).toBe(302);
      expect(res.headers.location, paths[i]).toBe(
        `https://${MAIN_HOST}${paths[i]}`,
      );
    });
  });

  it('matches the Host case-insensitively and with a port', async () => {
    const res = await http
      .get('/dashboard')
      .set('Host', 'Meetup-Discord-Bot.HerokuApp.com:443');
    expect(res.headers.location).toBe(`https://${MAIN_HOST}/dashboard`);
  });

  it('keeps serving the OAuth callbacks and the /redirect trampoline itself', async () => {
    const paths = [
      '/dashboard/auth/callback?state=s&code=c',
      '/host/auth/discord/callback?state=s&code=c',
      '/connect/meetup/callback?state=s&code=c',
      `/redirect/${Buffer.from('http://localhost:5000/x').toString('base64')}`,
    ];
    const responses = await Promise.all(
      paths.map((path) => http.get(path).set('Host', LEGACY_HOST)),
    );
    responses.forEach((res, i) => {
      expect(res.headers.location ?? '', paths[i]).not.toContain(MAIN_HOST);
    });
  });

  it('lets POSTs through (a form loaded there still submits)', async () => {
    const res = await http.post('/dashboard/logout').set('Host', LEGACY_HOST);
    expect(res.headers.location ?? '').not.toContain(MAIN_HOST);
  });

  it('ignores X-Forwarded-Host: only the Host header decides', async () => {
    const res = await http
      .get('/dashboard')
      .set('Host', MAIN_HOST)
      .set('X-Forwarded-Host', LEGACY_HOST);
    expect(res.headers.location ?? '').not.toBe(
      `https://${MAIN_HOST}/dashboard`,
    );
  });
});

describe('legacyHostRedirect, absolute-form request line', () => {
  it('falls back to the root instead of gluing a host onto the origin', () => {
    const handler = legacyHostRedirect(LEGACY_APP_ORIGIN, PUBLIC_APP_ORIGIN);
    const redirect = vi.fn();
    const next = vi.fn();
    handler(
      {
        method: 'GET',
        headers: { host: LEGACY_HOST },
        path: '/',
        originalUrl: 'https://evil.example/x',
      } as never,
      { redirect } as never,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledWith(302, `${PUBLIC_APP_ORIGIN}/`);
  });
});

describe('keptOnLegacyHost', () => {
  it('is exactly the callbacks and anything under /redirect/', () => {
    for (const path of [
      '/dashboard/auth/callback',
      '/host/auth/discord/callback',
      '/connect/meetup/callback',
      '/redirect/abc',
    ]) {
      expect(keptOnLegacyHost(path), path).toBe(true);
    }
    for (const path of [
      '/',
      '/redirect',
      '/dashboard/auth/callbackx',
      '/dashboard/auth',
      '/connect/meetup',
      '/host/auth/meetup/complete',
    ]) {
      expect(keptOnLegacyHost(path), path).toBe(false);
    }
  });
});

describe('legacyHostRedirect', () => {
  it('does nothing once the main origin is rolled back to herokuapp', async () => {
    const rolledBack = express();
    rolledBack.use(legacyHostRedirect(LEGACY_APP_ORIGIN, LEGACY_APP_ORIGIN));
    rolledBack.get('/dashboard', (_req, res) => {
      res.send('served');
    });
    const client = await serve(rolledBack);
    const res = await client.get('/dashboard').set('Host', LEGACY_HOST);
    expect(res.status).toBe(200);
    expect(res.text).toBe('served');
  });
});
