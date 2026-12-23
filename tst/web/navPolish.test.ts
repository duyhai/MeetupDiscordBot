import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HOST_NAV_ITEMS, hostLayout } from '../../src/web/host/hostLayout.js';
import { html } from '../../src/web/html.js';
import {
  PRELOAD_PATHS,
  PRELOAD_RULES,
  clearPreloadsOnPost,
  refuseOtherPreloads,
} from '../../src/web/navPolish.js';
import { layout } from '../../src/web/pages.js';
import { clientFor, closeServers, listen } from '../setup/loopbackServer.js';
import {
  makeHostApp,
  signInWithDiscord,
  signInWithMeetup,
} from './host/hostHarness.js';

afterEach(closeServers);

interface Rule {
  where: { and: Record<string, unknown>[] };
  eagerness: string;
}
const rules = JSON.parse(String(PRELOAD_RULES)) as { prefetch: Rule[] };
const rule = rules.prefetch[0];
const patterns = (rule.where.and.find((c) => 'href_matches' in c)
  ?.href_matches ?? []) as string[];
const BASE = 'https://example.test/host';
/** As the browser decides it: each string is a URL pattern on the page's own site. */
const preloaded = (href: string) =>
  patterns.some((p) => new URLPattern(p, BASE).test(new URL(href, BASE)));

describe('the preload rules', () => {
  it('are one prefetch rule: menu links, on hover, never the page you are on', () => {
    expect(Object.keys(rules)).toEqual(['prefetch']);
    expect(rules.prefetch).toHaveLength(1);
    expect(rule.eagerness).toBe('moderate');
    expect(rule.where.and).toContainEqual({
      selector_matches: 'nav.site a',
    });
    expect(rule.where.and).toContainEqual({
      not: { selector_matches: '[aria-current]' },
    });
  });

  it('name exactly the allow-list, and the list is the three slow-changing pages', () => {
    expect(patterns).toEqual([...PRELOAD_PATHS]);
    expect([...PRELOAD_PATHS]).toEqual([
      '/host/calendar',
      '/host/history',
      '/host/leaderboard',
    ]);
  });

  it.each(['/host/calendar', '/host/history', '/host/leaderboard'])(
    'match %s, also with a query',
    (path) => {
      expect(preloaded(path)).toBe(true);
      expect(preloaded(`${path}?view=list`)).toBe(true);
    },
  );

  it.each([
    '/host',
    '/host/',
    '/host/path',
    '/host/path/cohost',
    '/host/wrapped',
    '/host/wrapped?year=2026',
    '/host/calendar/new',
    '/host/history/2026',
    '/host/logout',
    '/dashboard',
    '/dashboard/leaderboard',
  ])('do not match %s', (path) => {
    expect(preloaded(path)).toBe(false);
  });

  it('every menu page is either on the allow-list or not preloaded: nothing matches by accident', () => {
    const hit = HOST_NAV_ITEMS.map((i) => i.path).filter(preloaded);
    expect(hit.sort()).toEqual([...PRELOAD_PATHS].sort());
  });
});

describe('where the rules are served', () => {
  const body = html`<p>x</p>`;
  const page = (role: 'host' | 'member' | undefined) =>
    hostLayout({
      title: 'T',
      nonce: 'bm9uY2U=',
      ...(role ? { user: { username: 'Sam', csrfToken: 't', role } } : {}),
      body,
    });
  const block = `<script type="speculationrules" nonce="bm9uY2U=">${String(PRELOAD_RULES)}</script>`;

  it('a signed-in host page carries them once, under the page nonce', () => {
    expect(page('host').split('speculationrules')).toHaveLength(2);
    expect(page('host')).toContain(block);
  });

  it('a member, a signed-out visitor and the staff site get none', () => {
    expect(page('member')).not.toContain('speculationrules');
    expect(page(undefined)).not.toContain('speculationrules');
    const staff = layout({
      title: 'T',
      nonce: 'abc',
      user: { username: 'Sam', csrfToken: 't' },
      body,
    });
    expect(staff).not.toContain('speculationrules');
  });
});

describe('the server guards', () => {
  async function tiny() {
    const seen: string[] = [];
    const app = express();
    const router = express.Router();
    router.use(refuseOtherPreloads, clearPreloadsOnPost);
    router.use((req, res) => {
      seen.push(`${req.method} ${req.path}`);
      res.send('ok');
    });
    app.use('/host', router);
    return { req: clientFor(await listen(app)), seen };
  }

  it.each(['prefetch', 'prefetch;anonymous-client-ip', 'Prefetch;prerender'])(
    'refuse a "%s" request for a page off the list before anything else runs',
    async (purpose) => {
      const { req, seen } = await tiny();
      const answers = await Promise.all(
        ['/host', '/host/wrapped', '/host/path/cohost'].map((path) =>
          req.get(path).set('Sec-Purpose', purpose),
        ),
      );
      answers.forEach((res) => {
        expect(res.status).toBe(403);
        expect(res.headers['cache-control']).toBe('no-store');
      });
      expect(seen).toEqual([]);
    },
  );

  it('let a preload of the three listed pages through, and every ordinary request', async () => {
    const { req, seen } = await tiny();
    const answers = await PRELOAD_PATHS.reduce(
      async (done, path) => [
        ...(await done),
        (await req.get(path).set('Sec-Purpose', 'prefetch')).status,
      ],
      Promise.resolve<number[]>([]),
    );
    expect(answers).toEqual([200, 200, 200]);
    expect((await req.get('/host/wrapped')).status).toBe(200);
    expect(seen).toEqual([
      'GET /calendar',
      'GET /history',
      'GET /leaderboard',
      'GET /wrapped',
    ]);
  });

  it('refuse a preload that is not a GET, even of a listed page', async () => {
    const { req, seen } = await tiny();
    const res = await req.post('/host/calendar').set('Sec-Purpose', 'prefetch');
    expect(res.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('tell the browser to drop preloaded pages on every POST, and only on a POST', async () => {
    const { req } = await tiny();
    expect((await req.post('/host/anything')).headers['clear-site-data']).toBe(
      '"prefetchCache"',
    );
    expect(
      (await req.get('/host/calendar')).headers['clear-site-data'],
    ).toBeUndefined();
  });
});

describe('the host site, wired', () => {
  it('signing out drops preloaded pages', async () => {
    const { req, cache } = await makeHostApp();
    const sid = await signInWithMeetup(req);
    const csrf = [...cache.values]
      .filter(([k]) => k.startsWith('host-session-'))
      .map(
        ([, raw]) => (JSON.parse(raw) as { csrfToken: string }).csrfToken,
      )[0];
    const res = await req
      .post('/host/logout')
      .set('Cookie', sid)
      .type('form')
      .send({ _csrf: csrf });
    expect(res.status).toBe(303);
    expect(res.headers['clear-site-data']).toBe('"prefetchCache"');
  });

  it('a refused POST still carries the header: it costs nothing and is one place', async () => {
    const { req } = await makeHostApp();
    const sid = await signInWithDiscord(req);
    const res = await req.post('/host/logout').set('Cookie', sid);
    expect(res.status).toBe(403);
    expect(res.headers['clear-site-data']).toBe('"prefetchCache"');
  });

  it('a preload of Home is refused before the session is read', async () => {
    const { req, cache } = await makeHostApp();
    const sid = await signInWithDiscord(req);
    const read = vi.spyOn(cache, 'get');
    const res = await req
      .get('/host')
      .set('Cookie', sid)
      .set('Sec-Purpose', 'prefetch');
    expect(res.status).toBe(403);
    expect(res.text).not.toContain('<html');
    expect(read).not.toHaveBeenCalled();
  });
});
