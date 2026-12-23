import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { baseSecurityHeaders } from '../../../src/web/dashboardRouter.js';
import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import {
  LEADER_MEMO_MS,
  PreviewFiles,
  diskPreviewFiles,
  previewCsp,
} from '../../../src/web/routes/storybook.js';
import { LEADERSHIP_CHECK_DEADLINE_MS } from '../../../src/web/routes/workspaceActions.js';
import {
  closeServers,
  makeApp,
  rawRequest,
  signIn,
} from '../dashboardHarness.js';
import { PAGE_NOW, fakeOrganizerDeps, fakePageDeps } from './pageFakes.js';

afterEach(async () => {
  vi.useRealTimers();
  await closeServers();
});

const BASE = '/dashboard/storybook';
const INLINE = "window.CONFIG_TYPE = 'PRODUCTION';";
const INDEX =
  `<!doctype html><title>Previews</title><script>${INLINE}</script>` +
  '<script type="module" src="./sb-manager/runtime.js"></script>';
const RUNTIME = 'console.log("made-up runtime");\n'.repeat(40);

/** A small made-up build: the shape of Storybook's output, none of its code. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-'));
const dir = path.join(root, 'build');
const write = (name: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
write('index.html', INDEX);
write('iframe.html', '<!doctype html><title>Frame</title>');
write('index.json', '{"v":5,"entries":{}}');
write('sb-manager/runtime.js', RUNTIME);
write('sb-manager/runtime.js.br', zlib.brotliCompressSync(RUNTIME));
write('assets/font.woff2', Buffer.from([1, 2, 3]));
write('page/home/case-busy.html', '<!doctype html><p>Dee Sample</p>');
write('.env', 'SECRET=1');
write('.hidden.html', 'SECRET page');
write('notes.txt', 'not a type that is sent');
fs.writeFileSync(path.join(root, 'outside.html'), 'outside the build');
fs.symlinkSync(path.join(root, 'outside.html'), path.join(dir, 'linked.html'));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** The real reader over the made-up build, counting every look at a file. */
function counted(): { files: PreviewFiles; reads: () => number } {
  const disk = diskPreviewFiles(dir);
  let reads = 0;
  return {
    files: {
      find: (segments) => {
        reads += 1;
        return disk.find(segments);
      },
    },
    reads: () => reads,
  };
}

/** The production hook behind the real session gate, as a signed-in staff member. */
async function setup(
  options: {
    isLeadership?: (id: string) => Promise<boolean>;
    previews?: PreviewFiles | null;
    badges?: ('leadership' | 'moderator')[];
  } = {},
) {
  let clock = PAGE_NOW.getTime();
  const { files, reads } = counted();
  const isLeadership = vi.fn(
    options.isLeadership ?? (() => Promise.resolve(true)),
  );
  const { req, server, deps } = await makeApp({
    now: () => clock,
    staffRoles: options.badges ? async () => options.badges ?? [] : undefined,
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          now: () => new Date(clock),
          isLeadership,
          previews: options.previews === null ? undefined : files,
        }),
      }),
  });
  const cookie = await signIn(req);
  return {
    req,
    server,
    deps,
    cookie,
    reads,
    isLeadership,
    get: (url: string) => req.get(url).set('Cookie', cookie),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const sha = (text: string) =>
  `'sha256-${crypto.createHash('sha256').update(text).digest('base64')}'`;

describe('page previews: who gets in', () => {
  it('signed out goes to sign-in, for the folder and for a file, and reads nothing', async () => {
    const { req, reads, isLeadership } = await setup();
    for (const url of [BASE, `${BASE}/`, `${BASE}/sb-manager/runtime.js`]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await req.get(url);
      expect(res.status, url).toBe(302);
      expect(res.headers.location, url).toBe('/dashboard/login');
    }
    expect(reads()).toBe(0);
    expect(isLeadership).not.toHaveBeenCalled();
  });

  it('a Moderator gets the dashboard 404 for every address, and no file is looked at', async () => {
    const { get, reads } = await setup({ isLeadership: async () => false });
    for (const url of [
      BASE,
      `${BASE}/`,
      `${BASE}/index.html`,
      `${BASE}/sb-manager/runtime.js`,
      `${BASE}/no-such-file.js`,
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(url);
      expect(res.status, url).toBe(404);
      expect(res.text, url).toContain('Back to the dashboard');
      expect(res.text, url).not.toContain('Previews');
      expect(res.headers['cache-control'], url).toBe('no-store');
      expect(res.headers['x-frame-options'], url).toBe('DENY');
    }
    expect(reads()).toBe(0);
  });

  it('refuses when the role check throws, and asks again next time', async () => {
    const { get, reads, isLeadership } = await setup({
      isLeadership: async () => {
        throw new Error('Discord is down');
      },
    });
    const res = await get(`${BASE}/`);
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('Discord is down');
    expect(res.text).not.toContain('Previews');
    expect((await get(`${BASE}/index.json`)).status).toBe(503);
    expect(isLeadership).toHaveBeenCalledTimes(2);
    expect(reads()).toBe(0);
  });

  it('refuses when the role check does not answer in time', async () => {
    const { get, reads, isLeadership } = await setup({
      isLeadership: () => new Promise<boolean>(() => undefined),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = get(`${BASE}/`).then((res) => res);
    await vi.waitFor(() => expect(isLeadership).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(LEADERSHIP_CHECK_DEADLINE_MS);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(reads()).toBe(0);
  });

  it('a leader gets the folder page, a script and a font', async () => {
    const { get } = await setup();
    const page = await get(`${BASE}/`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.text).toBe(INDEX);
    const script = await get(`${BASE}/sb-manager/runtime.js`);
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(script.text).toBe(RUNTIME);
    const font = await get(`${BASE}/assets/font.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers['content-type']).toBe('font/woff2');
    const story = await get(`${BASE}/page/home/case-busy.html?theme=dark`);
    expect(story.status).toBe(200);
    expect(story.text).toContain('Dee Sample');
  });

  it('sends the address without a slash on to the one with it, keeping the story', async () => {
    const { get, reads } = await setup();
    const res = await get(`${BASE}?path=/story/host-home--busy`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      '/dashboard/storybook/?path=/story/host-home--busy',
    );
    expect(reads()).toBe(0);
  });

  it('asks Discord once for a burst of files, not once per file', async () => {
    const { get, isLeadership } = await setup();
    await get(`${BASE}/`);
    await get(`${BASE}/sb-manager/runtime.js`);
    await get(`${BASE}/index.json`);
    expect(isLeadership).toHaveBeenCalledTimes(1);
  });

  it('a leader whose role is removed mid-session is refused within the memo time', async () => {
    let leader = true;
    const { get, reads, advance } = await setup({
      isLeadership: async () => leader,
    });
    expect((await get(`${BASE}/`)).status).toBe(200);
    leader = false;
    advance(LEADER_MEMO_MS - 1);
    expect((await get(`${BASE}/index.json`)).status).toBe(200);
    const before = reads();
    advance(1);
    const res = await get(`${BASE}/sb-manager/runtime.js`);
    expect(res.status).toBe(404);
    expect(res.text).toContain('Back to the dashboard');
    expect((await get(`${BASE}/`)).status).toBe(404);
    expect(reads()).toBe(before);
  });

  it('one leader being let in does not let the next person in', async () => {
    const { req, get, deps } = await setup({
      isLeadership: async (id) => id === '123456789012345678',
    });
    expect((await get(`${BASE}/`)).status).toBe(200);
    deps.oauth.fetchIdentity = async () => ({
      id: '987654321098765432',
      username: 'Sample Mod',
    });
    const other = await signIn(req);
    const res = await req.get(`${BASE}/`).set('Cookie', other);
    expect(res.status).toBe(404);
  });

  it('answers a POST like any address that takes none', async () => {
    const { req, cookie, reads } = await setup();
    const res = await req.post(`${BASE}/`).set('Cookie', cookie);
    expect([403, 404]).toContain(res.status);
    expect(reads()).toBe(0);
  });
});

describe('page previews: only the built files', () => {
  it.each([
    ['..%2f', '/..%2foutside.html'],
    ['..%2F twice', '/..%2F..%2Fpackage.json'],
    ['%2e%2e', '/%2e%2e/outside.html'],
    ['.. plain', '/../outside.html'],
    ['.. inside', '/sb-manager/../../outside.html'],
    ['encoded backslash', '/..%5coutside.html'],
    ['encoded backslashes', '/..%5c..%5cpackage.json'],
    ['a backslash folder', '/sb-manager%5cruntime.js'],
    ['an absolute path', '//etc/passwd'],
    ['an encoded absolute path', '/%2fetc%2fpasswd'],
    ['a drive path', '/C:%5cWindows%5cwin.ini'],
    ['a null byte', '/index.html%00.js'],
    ['a null byte first', '/%00index.html'],
    ['a dotfile', '/.env'],
    ['a dotfile of a type that is sent', '/.hidden.html'],
    ['a type that is not sent', '/notes.txt'],
    ['a Brotli copy by name', '/sb-manager/runtime.js.br'],
    ['a folder', '/sb-manager'],
    ['a folder with a slash', '/sb-manager/'],
    ['a link out of the build', '/linked.html'],
    ['a missing file', '/sb-manager/nope.js'],
    ['too deep', '/a/b/c/d/e/f/g.js'],
  ])('%s is not served', async (_name, suffix) => {
    const { server, cookie } = await setup();
    const res = await rawRequest(server, 'GET', `${BASE}${suffix}`, {
      Cookie: cookie,
    });
    expect([400, 404]).toContain(res.status);
    expect(res.body).not.toContain('outside the build');
    expect(res.body).not.toContain('SECRET');
    expect(res.body).not.toContain('made-up runtime');
    expect(res.body).not.toContain('not a type');
    expect(res.body).not.toContain('root:');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('lists no folder', async () => {
    const { get } = await setup();
    const res = await get(`${BASE}/sb-manager/`);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('runtime.js');
  });

  it('without a build, everything is a plain 404 that says so', async () => {
    const { get } = await setup({ previews: null });
    for (const url of [`${BASE}/`, `${BASE}/index.html`, `${BASE}/a.js`]) {
      // eslint-disable-next-line no-await-in-loop -- one request at a time
      const res = await get(url);
      expect(res.status, url).toBe(404);
      expect(res.headers['content-type'], url).toBe(
        'text/plain; charset=utf-8',
      );
      expect(res.text, url).toContain('were not built');
      expect(res.headers['cache-control'], url).toBe('no-store');
    }
  });

  it('a build folder that does not exist is the same plain 404', async () => {
    const files = diskPreviewFiles(path.join(root, 'never-built'));
    expect(await files.find(['index.html'])).toBeUndefined();
  });
});

describe('page previews: headers', () => {
  it('a page is private and never stored, framed only by this site, and its inline script is allowed by hash', async () => {
    const { get } = await setup();
    const res = await get(`${BASE}/`);
    const h = res.headers as Record<string, string | undefined>;
    expect(h['cache-control']).toBe('private, no-store');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['x-frame-options']).toBe('SAMEORIGIN');
    expect(h['x-robots-tag']).toBe('noindex, nofollow');
    expect(h['referrer-policy']).toBe('same-origin');
    expect(h['strict-transport-security']).toBe('max-age=15552000');
    expect(h['content-security-policy']).toBe(
      `default-src 'none'; script-src 'self' ${sha(INLINE)}; ` +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "font-src 'self'; connect-src 'self'; frame-src 'self'; " +
        "form-action 'none'; frame-ancestors 'self'; base-uri 'none'",
    );
  });

  it('the policy has no unsafe script source and no other site', () => {
    const csp = previewCsp(INDEX);
    const scripts = /script-src ([^;]+);/.exec(csp)?.[1] ?? '';
    expect(scripts).not.toContain('unsafe');
    expect(csp).not.toContain('http');
    expect(csp).not.toContain('*');
    // A script with a src is not hashed; two different inline ones both are.
    expect(previewCsp('<script src="a.js"></script>')).toContain(
      "script-src 'self';",
    );
    expect(
      previewCsp('<script>a</script><script nonce="x">b</script>'),
    ).toContain(`script-src 'self' ${sha('a')} ${sha('b')};`);
  });

  it('the story list is never stored either', async () => {
    const { get } = await setup();
    const res = await get(`${BASE}/index.json`);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('a script is private, asked about every time, and a 304 still needs the role', async () => {
    let leader = true;
    const { get, advance } = await setup({ isLeadership: async () => leader });
    const first = await get(`${BASE}/sb-manager/runtime.js`);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    expect(first.headers['cache-control']).not.toContain('public');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    const { etag } = first.headers;
    expect(etag).toBeTruthy();
    const again = await get(`${BASE}/sb-manager/runtime.js`).set(
      'If-None-Match',
      etag,
    );
    expect(again.status).toBe(304);
    expect(again.headers['cache-control']).toBe('private, no-cache');
    leader = false;
    advance(LEADER_MEMO_MS);
    const later = await get(`${BASE}/sb-manager/runtime.js`).set(
      'If-None-Match',
      etag,
    );
    expect(later.status).toBe(404);
  });

  it('sends the Brotli copy only to a browser that takes it', async () => {
    const { server, cookie } = await setup();
    const br = await rawRequest(
      server,
      'GET',
      `${BASE}/sb-manager/runtime.js`,
      {
        Cookie: cookie,
        'Accept-Encoding': 'gzip, br',
      },
    );
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.vary).toContain('Accept-Encoding');
    const plain = await rawRequest(
      server,
      'GET',
      `${BASE}/sb-manager/runtime.js`,
      { Cookie: cookie, 'Accept-Encoding': 'identity' },
    );
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toContain('made-up runtime');
  });

  it('changes no other page: the dashboard home keeps the dashboard policy', async () => {
    const { get } = await setup();
    await get(`${BASE}/`);
    const home = await get('/dashboard');
    expect(home.status).toBe(200);
    const h = home.headers as Record<string, string | undefined>;
    const nonce = /script-src 'nonce-([^']+)'/.exec(
      h['content-security-policy'] ?? '',
    )?.[1];
    expect(nonce).toBeTruthy();
    const expected = baseSecurityHeaders(nonce ?? '');
    for (const [name, value] of Object.entries(expected)) {
      expect(h[name.toLowerCase()], name).toBe(value);
    }
    expect(h['cache-control']).toBe('no-store');
  });
});

describe('page previews: the nav link', () => {
  const LINK =
    '<a href="/dashboard/storybook/?panel=false">Page previews (Storybook)</a>';

  it('shows under Settings for the 1.5 Leadership Team', async () => {
    const { get } = await setup({ badges: ['leadership'] });
    const { text } = await get('/dashboard/settings');
    const settings = text.slice(text.indexOf('>Settings</summary>'));
    expect(settings).toContain(LINK);
    expect(settings.indexOf(LINK)).toBeGreaterThan(
      settings.indexOf('>Features</a>'),
    );
    // The link opens the folder page itself, with no redirect on the way.
    const href = /href="([^"]+)">Page previews/.exec(text)?.[1] ?? '';
    expect((await get(href)).status).toBe(200);
  });

  it.each([
    ['a Moderator', ['moderator'] as const],
    ['a session with no roles read', undefined],
  ])('does not show for %s', async (_who, badges) => {
    const { get } = await setup({ badges: badges ? [...badges] : undefined });
    const { text } = await get('/dashboard/settings');
    expect(text).toContain('>Features</a>');
    expect(text).not.toContain('storybook');
    expect(text).not.toContain('Page previews');
  });
});
