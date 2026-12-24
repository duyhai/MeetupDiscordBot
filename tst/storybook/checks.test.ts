/**
 * The checks on a built copy of the previews before it is public: the
 * widened "looks like real data" rules and the widened "leaves the
 * previews" rules, each on a planted case; then both checks that CI runs
 * (storybook/checks.ts in the build, scripts/check-previews-public.sh as a
 * step) on the same planted folders.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  allowedNumbers,
  checkPublished,
  findLeaks,
  strayInCss,
  strayLinks,
} from '../../storybook/checks.js';

// Put together here so that no line of this file looks like a secret.
const EMAIL = ['someone', 'example.org'].join('@');
const DISCORD_ID = '1'.repeat(18);
const BOT_TOKEN = `M${'a'.repeat(23)}.${'b'.repeat(6)}.${'c'.repeat(27)}`;
const PAY_KEY = `sk_${'live'}_${'d'.repeat(24)}`;
const MEMBER_ID = '312345678';

describe('page previews: what looks like real data', () => {
  it('an email address in any spelling', () => {
    for (const text of [
      EMAIL,
      'someone&#64;example.org',
      'someone&#x40;example.org',
      'someone&commat;example.org',
      'someone%40example.org',
      'someone[at]example.org',
      'someone [at] example [dot] org',
      'someone(at)example.org',
    ]) {
      expect(findLeaks(`write to ${text} today`), text).toHaveLength(1);
    }
  });

  it('a Discord bot token and keys that say what they are', () => {
    expect(findLeaks(`token="${BOT_TOKEN}"`)).toEqual([BOT_TOKEN]);
    expect(findLeaks(`key ${PAY_KEY}.`)).toEqual([PAY_KEY]);
    expect(findLeaks(`ghp_${'e'.repeat(36)}`)).toHaveLength(1);
    expect(findLeaks(`xoxb-${'1a'.repeat(12)}`)).toHaveLength(1);
  });

  it('a Discord-sized number anywhere, listed or not', () => {
    expect(findLeaks(`id ${DISCORD_ID}`)).toEqual([DISCORD_ID]);
    expect(
      findLeaks(`id ${DISCORD_ID}`, {
        own: true,
        allowed: new Set([DISCORD_ID]),
      }),
    ).toEqual([DISCORD_ID]);
  });

  it('in our own output a number of 9 or more digits, unless it is listed', () => {
    expect(findLeaks(`member ${MEMBER_ID}`)).toEqual([]);
    expect(findLeaks(`member ${MEMBER_ID}`, { own: true })).toEqual([
      MEMBER_ID,
    ]);
    expect(
      findLeaks(`member ${MEMBER_ID}`, {
        own: true,
        allowed: new Set([MEMBER_ID]),
      }),
    ).toEqual([]);
    expect(findLeaks('"+14155550123"', { own: true })).toEqual(['14155550123']);
  });

  it('nothing in ordinary page text and code', () => {
    expect(
      findLeaks(
        'Sample Ann, id 5001, event 2062, 2026-12-01T18:00:00Z, 12345678, ' +
          'site.0ebfc65fc4247d92.css 0.123456789012 save&&remember(at),at!==null ' +
          'a[at]=b; x(at).y Math.floor.apply',
        { own: true },
      ),
    ).toEqual([]);
  });

  it('the list of allowed numbers is short, and every line of it is a number with a note', () => {
    const allowed = allowedNumbers();
    expect(allowed.size).toBeLessThan(12);
    for (const number of allowed) {
      expect(number).toMatch(/^[0-9]{9,16}$/);
    }
  });
});

describe('page previews: what leaves the previews', () => {
  const exists = (file: string) => file.startsWith('../');
  const stray = (page: string) => strayLinks(page, exists);

  it('a button that sends its form somewhere of its own', () => {
    expect(
      stray(
        '<form><button formaction="/host/cohost/decline">x</button></form>',
      ),
    ).toEqual(['formaction="/host/cohost/decline"']);
    expect(
      stray(
        '<form><button data-preview-formaction="/host/cohost/decline">x</button></form>',
      ),
    ).toEqual([]);
  });

  it('a link however it is written: single quotes, no quotes, capitals', () => {
    expect(stray("<a href='/host/a'>a</a>")).toEqual(['href="/host/a"']);
    expect(stray('<a href=/host/b>b</a>')).toEqual(['href="/host/b"']);
    expect(stray('<A HREF="https://x.example/">c</A>')).toEqual([
      'href="https://x.example/"',
    ]);
    expect(stray('<a\nhref="//x.example/">d</a>')).toEqual([
      'href="//x.example/"',
    ]);
    expect(stray('<a href="\\\\x.example\\a">e</a>')).toHaveLength(1);
    expect(stray('<a href=" https://x.example/">f</a>')).toHaveLength(1);
    expect(stray('<a href="javascript:alert(1)">g</a>')).toHaveLength(1);
    // Also when a file by that name is there: these are not file names.
    for (const href of [
      '\\\\x.example\\a',
      '\\/x.example/a',
      'HTTPS://X.EXAMPLE/',
      ' //x.example/a',
    ]) {
      expect(
        strayLinks(`<a href="${href}">x</a>`, () => true),
        href,
      ).toEqual([`href="${href}"`]);
    }
  });

  it('pictures: srcset, and data: only where a picture goes', () => {
    expect(
      stray('<img srcset="../a.png 1x, https://x.example/b.png 2x">'),
    ).toEqual(['srcset="../a.png 1x, https://x.example/b.png 2x"']);
    expect(stray('<img src="data:image/png;base64,AAAA">')).toEqual([]);
    expect(stray('<a href="data:text/html,hello">x</a>')).toHaveLength(1);
    expect(
      stray('<video poster="https://x.example/p.png"></video>'),
    ).toHaveLength(1);
  });

  it('a timed redirect, a <base>, an object, a page inside the page, a ping', () => {
    expect(
      stray('<meta http-equiv="Refresh" content="0; url=https://x.example/">'),
    ).toEqual(['meta refresh "0; url=https://x.example/"']);
    expect(stray('<base href="../">')).toEqual(['<base>']);
    expect(stray('<object data="https://x.example/o"></object>')).toEqual([
      'data="https://x.example/o"',
    ]);
    expect(stray('<iframe srcdoc="<a href=/x>x</a>"></iframe>')).toEqual([
      'srcdoc on <iframe>',
    ]);
    expect(
      stray('<a href="../a.html" ping="https://x.example/p">x</a>'),
    ).toEqual(['ping="https://x.example/p"']);
    expect(
      stray('<svg><use xlink:href="https://x.example/s.svg#a"></use></svg>'),
    ).toEqual(['xlink:href="https://x.example/s.svg#a"']);
    expect(stray('<svg><use href="#a"></use></svg>')).toEqual([]);
  });

  it('styles: url() and @import, in an attribute, a <style> and a stylesheet', () => {
    expect(
      stray('<p style="background:url(https://x.example/a.png)">x</p>'),
    ).toEqual(['style url(https://x.example/a.png)']);
    expect(
      stray("<style>@import 'https://x.example/a.css';p{color:red}</style>"),
    ).toEqual(['<style> @import']);
    expect(
      stray('<style>p{background:url("//x.example/a.png")}</style>'),
    ).toEqual(['<style> url(//x.example/a.png)']);
    expect(
      stray('<style>p{background:url(data:image/png;base64,AA)}</style>'),
    ).toEqual([]);
    expect(
      strayInCss(
        'a{background:url(images/a.png)}b{background:url(data:image/png;base64,AA)}' +
          'c{background:url( "https://x.example/c.png" )}/* url(https://in.a.comment/) */',
      ),
    ).toEqual(['url(https://x.example/c.png)']);
    expect(strayInCss('@import url(other.css);')).toEqual(['@import']);
  });

  it('an address a script of the page holds, such as the map tiles', () => {
    expect(
      stray(
        "<script>L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png')</script>",
      ),
    ).toEqual(['script text https://tile.openstreetmap.org/{z}/{x}/{y}.png']);
    expect(
      stray(
        '<script>var ns="http://www.w3.org/2000/svg",credit=\'<a href="https://www.openstreetmap.org/copyright">x</a>\'</script>',
      ),
    ).toEqual([]);
  });
});

/** A small built copy: one page, one story bundle, Storybook's own files. */
const made: string[] = [];
function copy(plant?: { file: string; text: string | Buffer }): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-check-'));
  made.push(out);
  const files: Record<string, string | Buffer> = {
    'index.json': '{"v":5,"entries":{}}',
    'index.html': '<!doctype html><title>Storybook</title>',
    'project.json': '{"generatedAt":1798076183573}',
    'page/pages.json': '{}',
    'page/home/a.html':
      '<!doctype html><html><head><link rel="stylesheet" href="../assets/site.css"></head>' +
      '<body><a href="../home/a.html">Home</a><img src="data:image/png;base64,AAAA"></body></html>',
    'page/assets/site.css': 'p{color:red}',
    // Not ours: an address in it is not data.
    'page/assets/leaflet.js': `/* ${EMAIL} */`,
    'assets/home.stories-abc.js': 'export const Busy={args:{id:"4242"}};',
    'assets/iframe-abc.js': 'var max=2147483647,seed=2166136261;',
    'sb-manager/runtime.js': 'var big=4294967295,t=1798076183573;',
    'sb-common-assets/font.woff2': Buffer.concat([
      Buffer.from([0, 1, 2, 0]),
      Buffer.from(` ${EMAIL} ${DISCORD_ID} `),
    ]),
  };
  if (plant) {
    files[plant.file] = plant.text;
  }
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(out, file)), { recursive: true });
    fs.writeFileSync(path.join(out, file), text);
  }
  return out;
}
afterAll(() => {
  made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

const SCRIPT = path.resolve('scripts/check-previews-public.sh');
function step(out: string): { status: number | null; text: string } {
  const run = spawnSync('bash', [SCRIPT, out], { encoding: 'utf8' });
  return { status: run.status, text: `${run.stdout}${run.stderr}` };
}

/** What a real leak would look like, and where it would end up. */
const PLANTS: [string, { file: string; text: string }, string][] = [
  [
    'an email and an id written in preview.ts, as Storybook bundles it',
    {
      file: 'assets/iframe-abc.js',
      text: `var max=2147483647,owner="${EMAIL}",id="${DISCORD_ID}";`,
    },
    'iframe-abc.js',
  ],
  [
    'the same written in stories/page.ts',
    {
      file: 'assets/page-abc.js',
      text: `const who="${EMAIL}";const id=${DISCORD_ID};`,
    },
    'page-abc.js',
  ],
  [
    'an id in a file of Storybook itself',
    { file: 'sb-manager/runtime.js', text: `var id="${DISCORD_ID}"` },
    'runtime.js',
  ],
  [
    'an email with its @ as &#64; in a page',
    {
      file: 'page/home/b.html',
      text: '<!doctype html><p>someone&#64;example.org</p>',
    },
    'b.html',
  ],
  [
    'an email with its @ as %40 in a link',
    {
      file: 'page/home/b.html',
      text: '<!doctype html><a href="../home/a.html?to=someone%40example.org">x</a>',
    },
    'b.html',
  ],
  [
    'an email spelled with [at]',
    {
      file: 'assets/home.stories-abc.js',
      text: 'export const Busy={args:{mail:"someone [at] example.org"}};',
    },
    'home.stories-abc.js',
  ],
  [
    'a Discord bot token',
    { file: 'assets/iframe-abc.js', text: `var t="${BOT_TOKEN}"` },
    'iframe-abc.js',
  ],
  [
    'a payment key',
    { file: 'index.json', text: `{"entries":{},"k":"${PAY_KEY}"}` },
    'index.json',
  ],
  [
    'a Meetup-sized member id in a story',
    {
      file: 'assets/home.stories-abc.js',
      text: `export const Busy={args:{id:"${MEMBER_ID}"}};`,
    },
    'home.stories-abc.js',
  ],
  [
    'a Meetup-sized member id in a page',
    {
      file: 'page/home/b.html',
      text: `<!doctype html><a href="../home/a.html">member ${MEMBER_ID}</a>`,
    },
    'b.html',
  ],
  [
    'a compressed copy',
    { file: 'page/home/a.html.br', text: 'x' },
    'a.html.br',
  ],
  [
    'a library that names its source map',
    {
      file: 'page/assets/leaflet.js',
      text: 'var L;\n//# sourceMappingURL=leaflet.js.map\n',
    },
    'leaflet.js',
  ],
];

describe('page previews: the two checks on a built copy', () => {
  it('a copy with only made-up data passes both', () => {
    const out = copy();
    expect(checkPublished(out)).toEqual([]);
    const run = step(out);
    expect(run.text).toContain('looks like real data: no email');
    expect(run.status).toBe(0);
  });

  it.each(PLANTS)('both fail on %s', (_name, plant, where) => {
    const out = copy(plant);
    const problems = checkPublished(out);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).toContain(where);
    const run = step(out);
    expect(run.status).toBe(1);
    expect(run.text).toContain(
      '::error title=The previews may hold real data::',
    );
    expect(run.text).toContain(where);
  });

  it('the build check also fails on an address that leaves the previews', () => {
    const beside = path.join(
      os.tmpdir(),
      `previews-beside-${process.pid}.html`,
    );
    fs.writeFileSync(beside, 'not part of the previews');
    made.push(beside);
    const page = (body: string) => ({
      file: 'page/home/b.html',
      text: `<!doctype html><html><body>${body}</body></html>`,
    });
    for (const body of [
      '<a href="/host/calendar">x</a>',
      '<form><button formaction="/host/cohost/decline">x</button></form>',
      "<a href='https://x.example/'>x</a>",
      '<a href="../home/missing.html">x</a>',
      // A file that is there, but outside the folder that is published.
      `<a href="../../../${path.basename(beside)}">x</a>`,
      "<script>L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png')</script>",
    ]) {
      const problems = checkPublished(copy(page(body)));
      expect(problems, body).toHaveLength(1);
      expect(problems[0]).toContain('page/home/b.html');
    }
    expect(
      checkPublished(
        copy({
          file: 'page/assets/site.css',
          text: 'p{background:url(https://x.example/a.png)}',
        }),
      ),
    ).toEqual([
      'page/assets/site.css: url(https://x.example/a.png) leaves the previews',
    ]);
  });

  it('the step says so when there is no build to check', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-none-'));
    made.push(empty);
    const run = step(empty);
    expect(run.status).toBe(1);
    expect(run.text).toContain('No built previews to check');
  });
});
