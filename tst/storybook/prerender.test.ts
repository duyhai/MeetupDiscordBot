/**
 * storybook/prerender.ts itself, on a folder made the way `storybook build`
 * leaves one (its story list, and here stand-ins for its bundles): it
 * writes every story's page, with the page's own content security policy
 * and the day and commit it was built from; it publishes no compressed
 * copies and no source map name; and it fails when anything in the folder
 * is not fit to be public.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { JSDOM, VirtualConsole } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FETCHES, STORY_LINKS, pageFile } from '../../storybook/links.js';
import { builtStamp, prerender } from '../../storybook/prerender.js';
import { contentPolicy } from '../../storybook/render.js';

import { storyList } from './storyList.js';

const EMAIL = ['someone', 'example.org'].join('@');

/** The little of a parsed page these tests read. */
interface El {
  textContent: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
}
const parsed = (text: string) =>
  (new JSDOM(text).window as { document: El }).document;

const made: string[] = [];
async function build(extra: Record<string, string> = {}): Promise<string> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-build-'));
  made.push(out);
  const files: Record<string, string> = {
    'index.json': JSON.stringify({ v: 5, entries: await storyList() }),
    'index.html': '<!doctype html><title>Storybook</title>',
    'assets/iframe-abc.js': 'var max=2147483647;',
    ...extra,
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true });
    fs.writeFileSync(path.join(out, file), text);
  }
  return out;
}
function all(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const full = path.join(dir, item.name);
    return item.isDirectory() ? all(full) : [full];
  });
}

afterAll(() => {
  made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe('page previews: the pages as the build writes them', () => {
  let out = '';
  let done = { stories: 0, pages: 0 };
  let pages: string[] = [];
  beforeAll(async () => {
    out = await build();
    done = await prerender(out, '2026-12-23 18:05 UTC from abc1234');
    pages = all(path.join(out, 'page')).filter((f) => f.endsWith('.html'));
  }, 120_000);

  it('the story list here has every story the link table names', async () => {
    const ids = Object.keys(await storyList());
    expect(ids.length).toBeGreaterThan(40);
    for (const id of Object.values(STORY_LINKS).flatMap((t) =>
      Object.values(t),
    )) {
      expect(ids).toContain(id);
    }
  });

  it('every story has its page, and the fold has its rows', () => {
    expect(done.stories).toBeGreaterThan(40);
    const answers = Object.values(FETCHES).map((f) =>
      pageFile(f.page, f.query),
    );
    expect(new Set(answers).size).toBe(4);
    for (const file of answers) {
      expect(fs.readFileSync(path.join(out, file), 'utf8')).toMatch(
        /^\s*<table class="stack leaderboard" data-total="64"/,
      );
    }
    expect(done.pages).toBe(done.stories + answers.length);
    const list = JSON.parse(
      fs.readFileSync(path.join(out, 'page/pages.json'), 'utf8'),
    ) as Record<string, string>;
    expect(Object.keys(list)).toHaveLength(done.stories);
    for (const file of Object.values(list)) {
      expect(fs.statSync(path.join(out, file)).size).toBeGreaterThan(500);
    }
    expect(pages).toHaveLength(done.pages);
  });

  it('only a staff page has the side menu, and only one with it is laid out for it', () => {
    const withMenu = pages.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      const laidOut = /<body class="[^"]*has-side/.test(text);
      expect(text.includes('<nav class="side"'), file).toBe(laidOut);
      return laidOut;
    });
    const name = (file: string) => path.relative(path.join(out, 'page'), file);
    expect(withMenu.map(name).filter((f) => !f.startsWith('staff/'))).toEqual(
      [],
    );
    // Every staff page but the two before the sign-in and the plain
    // not-found ones, which have no menu on the site either.
    const without = pages
      .map(name)
      .filter((f) => f.startsWith('staff/'))
      .filter((f) => !withMenu.map(name).includes(f));
    expect(without.sort()).toEqual([
      'staff/data-empty.show-eventhistory.who-leadership.html',
      'staff/data-empty.show-promotionhost.who-leadership.html',
      'staff/data-empty.show-suspend.who-leadership.html',
      'staff/data-usual.show-login.who-leadership.html',
      'staff/data-usual.show-notstaff.who-leadership.html',
    ]);
    expect(withMenu.length).toBeGreaterThan(80);
  });

  it('beside the staff menu the lines on top get rows of their own', () => {
    // The body is a grid there: without these the header would be stretched.
    const text = fs.readFileSync(
      path.join(
        out,
        pageFile('staff', { show: 'home', who: 'leadership', data: 'usual' }),
      ),
      'utf8',
    );
    expect(text).toContain(
      'body.has-side>:is([data-preview-banner],[data-preview-off]){grid-column:1/-1}',
    );
    expect(text).toContain(
      'body.has-side:has(>[data-preview-banner]){grid-template-rows:auto auto 1fr}',
    );
    expect(text).toContain(
      'body.has-side:has(>[data-preview-off]){grid-template-rows:auto auto auto 1fr}',
    );
  });

  it('no compressed copy and no source map is published, or named', () => {
    const files = all(out).map((f) => path.relative(out, f));
    expect(files.filter((f) => /\.(br|gz|map)$/.test(f))).toEqual([]);
    const library = fs.readFileSync(
      path.join(out, 'page/assets/leaflet.js'),
      'utf8',
    );
    expect(library.length).toBeGreaterThan(100_000);
    expect(library).not.toContain('sourceMappingURL');
  });

  it('every page carries its own policy, first in the head, naming each script it has', () => {
    for (const file of pages.filter((f) => !f.includes('/allhosts/'))) {
      const text = fs.readFileSync(file, 'utf8');
      const document = parsed(text);
      const meta = document.querySelector(
        'meta[http-equiv="Content-Security-Policy"]',
      );
      const policy = meta?.getAttribute('content') ?? '';
      expect(policy, file).toBe(contentPolicy(text));
      for (const rule of [
        "default-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "form-action 'none'",
        "base-uri 'none'",
        "object-src 'none'",
      ]) {
        expect(policy.split('; '), file).toContain(rule);
      }
      expect(policy, file).not.toMatch(/unsafe|https?:|\*|nonce-/);
      // Nothing that runs or is loaded comes before the policy.
      const before = text.slice(0, text.indexOf('<meta http-equiv='));
      expect(before, file).not.toMatch(/<(script|link|style|img)\b/);
      // Each script written in the page is allowed by its hash, and only those.
      const allowed =
        /script-src 'self'((?: 'sha256-[A-Za-z0-9+/]{43}=')*)(;|$)/.exec(
          policy,
        );
      expect(allowed, file).not.toBeNull();
      const inline = [...document.querySelectorAll('script:not([src])')];
      expect(inline.length, file).toBeGreaterThan(1);
      expect(
        (allowed?.[1] ?? '').trim().split(' ').length,
        file,
      ).toBeLessThanOrEqual(inline.length);
    }
  }, 120_000);

  it('every page says it is made up, and when and from what it was built', () => {
    for (const file of pages.filter((f) => !f.includes('/allhosts/'))) {
      const document = parsed(fs.readFileSync(file, 'utf8'));
      const banner = document.querySelector('[data-preview-banner]');
      expect(banner?.textContent, file).toContain('made-up data');
      expect(
        banner?.querySelector('[data-preview-built]')?.textContent,
        file,
      ).toBe('Built 2026-12-23 18:05 UTC from abc1234.');
      expect(banner?.getAttribute('style'), file).toBeNull();
    }
  }, 120_000);

  it('no page changes its address to one outside the previews', async () => {
    const root = 'https://sample.example/previews/';
    const moved: string[] = [];
    for (const file of pages) {
      const address = `${root}${path.relative(out, file)}`;
      const { window } = new JSDOM(fs.readFileSync(file, 'utf8'), {
        url: address,
        runScripts: 'dangerously',
        // What jsdom cannot do (scrolling, a canvas) is not looked at here.
        virtualConsole: new VirtualConsole(),
      }) as unknown as {
        window: { location: { href: string }; close: () => void };
      };
      if (!window.location.href.startsWith(root)) {
        moved.push(`${path.relative(out, file)}: ${window.location.href}`);
      }
      window.close();
    }
    expect(moved).toEqual([]);
  }, 120_000);

  it('the map asks nobody for tiles, also when a page draws one', () => {
    const withMap = pages.filter((f) =>
      fs.readFileSync(f, 'utf8').includes('L.tileLayer('),
    );
    expect(withMap.length).toBeGreaterThan(0);
    for (const file of withMap) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text, file).not.toContain('tile.openstreetmap.org');
      expect(text, file).toContain("L.tileLayer('data:image/gif;base64,");
    }
  });

  it('the stamp is the day and the commit CI names, or what git says', () => {
    const now = new Date('2026-12-23T23:59:00Z');
    const sha = process.env.GITHUB_SHA;
    try {
      process.env.GITHUB_SHA = `abc1234${'0'.repeat(33)}`;
      expect(builtStamp(now)).toBe('2026-12-23 23:59 UTC from abc1234');
      delete process.env.GITHUB_SHA;
      expect(builtStamp(now)).toMatch(
        /^2026-12-23 23:59 UTC from ([0-9a-f]{7}( with local changes)?|an unknown commit)$/,
      );
    } finally {
      if (sha === undefined) {
        delete process.env.GITHUB_SHA;
      } else {
        process.env.GITHUB_SHA = sha;
      }
    }
  });
});

describe('page previews: the build fails on what is not fit to publish', () => {
  it.each([
    [
      'real-looking data in a bundle Storybook made',
      { 'assets/iframe-abc.js': `var owner="${EMAIL}";` },
      /assets\/iframe-abc\.js: "someone@example\.org" looks like real data/,
    ],
    [
      'a Discord-sized id in a file of Storybook itself',
      { 'sb-manager/runtime.js': `var id="${'1'.repeat(18)}";` },
      /sb-manager\/runtime\.js: "1{18}" looks like real data/,
    ],
    [
      'a page that points outside the previews',
      {
        'page/extra/a.html':
          '<!doctype html><form><button formaction="/host/cohost/decline">x</button></form>',
      },
      /page\/extra\/a\.html: formaction="\/host\/cohost\/decline" is not a preview file/,
    ],
    [
      'a Meetup-sized id in a link to a member',
      {
        'page/extra/a.html': `<!doctype html><a href="../note/default.html#kind=out&amp;path=${encodeURIComponent('https://www.meetup.com/members/312345678/')}">x</a>`,
      },
      /page\/extra\/a\.html: "312345678" looks like real data/,
    ],
    [
      'a Meetup-sized id in a link to an event',
      {
        'page/extra/a.html': `<!doctype html><a href="../note/default.html#kind=out&amp;path=${encodeURIComponent('https://www.meetup.com/sample-group/events/312345678/')}">x</a>`,
      },
      /page\/extra\/a\.html: "312345678" looks like real data/,
    ],
    [
      'a compressed copy left in the folder',
      { 'index.html.br': 'x' },
      /index\.html\.br: not a file the previews publish/,
    ],
  ])(
    '%s',
    async (_name, extra, message) => {
      const out = await build(extra);
      const failed: unknown = await prerender(out, 'a test').catch(
        (error: unknown) => error,
      );
      expect(String(failed)).toContain(
        'the built previews are not fit to publish',
      );
      expect(String(failed)).toMatch(message);
    },
    120_000,
  );

  it('and on a link table that names a story that is not there', async () => {
    const out = await build({ 'index.json': '{"v":5,"entries":{}}' });
    await expect(prerender(out, 'a test')).rejects.toThrow(
      'links.ts names stories that do not exist',
    );
  });
});
