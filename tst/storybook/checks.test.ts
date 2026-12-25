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
const SIGN_IN_TOKEN = `ey${'J'}hbGciOi.ey${'J'}zdWIiOi.${'g'.repeat(20)}`;
const PHONE = ['425', '555', '0123'].join('-');
const MAC_PATH = ['', 'Users', 'sample', 'notes.txt'].join('/');
const LINUX_PATH = ['', 'home', 'sample', 'notes.txt'].join('/');
/** An outside link as a page holds it: the note page's, with the address encoded. */
const noted = (address: string, times = 1) => {
  let text = address;
  for (let i = 0; i < times; i += 1) {
    text = encodeURIComponent(text);
  }
  return `<a href="../note/default.html#kind=out&amp;path=${text}">x</a>`;
};
const MEMBER_LINK = `https://www.meetup.com/members/${MEMBER_ID}/`;
const EVENT_LINK = `https://www.meetup.com/sample-group/events/${MEMBER_ID}/`;
/** Ways a bundle writes a new line, a tab, a slash or a space in a string. */
const ESCAPES = [
  ...['n', 't', 'r', 'b', 'f', 'v'].map((letter) => `\\${letter}`),
  '\\x2F',
  '\\x20',
  '\\u002f',
  '\\u0020',
  // As in a string inside a string.
  '\\\\n',
];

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
      // As the app's own html helper writes an entity that was typed in.
      'someone&amp;#64;example.org',
      'someone&amp;#x40;example.org',
      'someone&amp;commat;example.org',
      // The wide at-sign.
      'someone\uFF20example.org',
    ]) {
      expect(findLeaks(`write to ${text} today`), text).toHaveLength(1);
    }
  });

  it('a Discord bot token and keys that say what they are', () => {
    expect(findLeaks(`token="${BOT_TOKEN}"`)).toEqual([BOT_TOKEN]);
    expect(findLeaks(`key ${PAY_KEY}.`)).toEqual([PAY_KEY]);
    expect(findLeaks(`ghp_${'e'.repeat(36)}`)).toHaveLength(1);
    expect(findLeaks(`xoxb-${'1a'.repeat(12)}`)).toHaveLength(1);
    expect(findLeaks(`github_${'pat'}_${'f1_'.repeat(10)}`)).toHaveLength(1);
  });

  it('a Discord-sized number anywhere, listed or not', () => {
    expect(findLeaks(`id ${DISCORD_ID}`)).toEqual([DISCORD_ID]);
    expect(
      findLeaks(`id ${DISCORD_ID}`, {
        own: true,
        allowed: new Set([DISCORD_ID]),
      }),
    ).toEqual([DISCORD_ID]);
    // Glued to letters, after a dot, or longer: the digits are found.
    expect(findLeaks(`user${DISCORD_ID}x`)).toEqual([DISCORD_ID]);
    expect(findLeaks(`id.${DISCORD_ID}`)).toEqual([DISCORD_ID]);
    expect(findLeaks(`n=${'7'.repeat(22)};`)).toEqual(['7'.repeat(22)]);
    expect(findLeaks(`n=${'7'.repeat(16)}a;`)).toEqual([]);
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
    // Eight digits too (a short member id); seven is an ordinary number.
    expect(findLeaks('member 31234567.', { own: true })).toEqual(['31234567']);
    expect(findLeaks('member 3123456.', { own: true })).toEqual([]);
  });

  it('a number inside a link, however often its address was encoded', () => {
    const own = { own: true, allowed: new Set<string>() };
    for (const address of [MEMBER_LINK, EVENT_LINK]) {
      for (const times of [0, 1, 2, 3]) {
        expect(findLeaks(noted(address, times), own), `${times}`).toEqual([
          MEMBER_ID,
        ]);
      }
    }
    // Small letters in the escape, and digits that are escapes themselves.
    expect(findLeaks(`members%2f${MEMBER_ID}`, own)).toEqual([MEMBER_ID]);
    expect(findLeaks('%33%31%32%33%34%35%36%37%38', own)).toEqual([MEMBER_ID]);
    // A letter of a language with its own letters stands before it.
    expect(findLeaks(`%C3%A9${MEMBER_ID}`, own)).toEqual([MEMBER_ID]);
    // What is no escape is left alone, and a short id is still fine.
    expect(findLeaks('100% of %zz and %F', own)).toEqual([]);
    expect(findLeaks(noted('https://x.example/members/2009/'), own)).toEqual(
      [],
    );
  });

  it('an email or a Discord id hidden the same way, said once', () => {
    expect(findLeaks(encodeURIComponent(encodeURIComponent(EMAIL)))).toEqual([
      encodeURIComponent(EMAIL),
    ]);
    expect(findLeaks(`path=%2F${DISCORD_ID}`)).toEqual([DISCORD_ID]);
  });

  it('a phone number with separators', () => {
    for (const phone of [
      PHONE,
      PHONE.replaceAll('-', '.'),
      PHONE.replaceAll('-', ' '),
      '(425) 555-0123',
      '(425)555-0123',
      `+1 ${PHONE}`,
      `1-${PHONE}`,
      '+1.425.555.0123',
      '425 - 555 - 0123',
      '+44 20 7946 0958',
      '+49 (30) 1234 567',
      '+33 6 12 34 56 78',
      encodeURIComponent('(425) 555-0123'),
    ]) {
      expect(findLeaks(`call ${phone} today`), phone).toHaveLength(1);
    }
  });

  it('a login token, and a path on somebody\u2019s computer', () => {
    expect(findLeaks(`token=${SIGN_IN_TOKEN};`)).toHaveLength(1);
    for (const where of [
      MAC_PATH,
      LINUX_PATH,
      `file://${LINUX_PATH}`,
      LINUX_PATH.replace('/notes.txt', ''),
      encodeURIComponent(MAC_PATH),
      encodeURIComponent(LINUX_PATH),
    ]) {
      expect(findLeaks(`see "${where}"`), where).toHaveLength(1);
    }
    // The previews' own folder for Home, and a file name in it.
    expect(
      findLeaks('"../home/default.html" "page/home/a.html" "/home" /users/1'),
    ).toEqual([]);
  });

  it('a number right after a JavaScript escape, whose last letter is no letter of the text', () => {
    const rules = { own: true, allowed: new Set(['2147483647']) };
    for (const escape of ESCAPES) {
      const text = `x="id${escape}${MEMBER_ID}"`;
      expect(findLeaks(text, rules), escape).toEqual([MEMBER_ID]);
      // A listed number stays allowed there, and a short one is no leak.
      expect(findLeaks(`"${escape}2147483647"`, rules), escape).toEqual([]);
      expect(findLeaks(`"${escape}3123456"`, rules), escape).toEqual([]);
    }
  });

  it('nothing in ordinary page text and code', () => {
    expect(
      findLeaks(
        'Sample Ann, id 5001, event 2062, 2026-12-01T18:00:00Z, 1234567, ' +
          'site.0ebfc65fc4247d92.css 0.123456789012 save&&remember(at),at!==null ' +
          'a[at]=b; x(at).y Math.floor.apply 2026-12-01 2026 12 01 1000 ' +
          '10-20-30 1.5.2 M100 200 300 400 +5 10 Dec 1, 2026 7:00 #12345678x %23a1b2c3',
        { own: true },
      ),
    ).toEqual([]);
  });

  it('the list of allowed numbers is short, and every line of it is a number with a note', () => {
    const allowed = allowedNumbers();
    expect(allowed.size).toBeLessThan(12);
    for (const number of allowed) {
      expect(number).toMatch(/^[0-9]{8,16}$/);
    }
  });
});

describe('page previews: what leaves the previews', () => {
  const exists = (file: string) => file.startsWith('../');
  const stray = (page: string) => strayLinks(page, exists);

  it('the address a page gives itself in place of its own', () => {
    expect(
      stray(
        '<script data-address="/dashboard/bans">history.replaceState(null,"",1)</script>',
      ),
    ).toEqual(['data-address="/dashboard/bans"']);
  });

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
  // (a plant may be bytes: a file that is not text)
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
    'iframe.html': '<!doctype html><script>var z=2147483647;</script>',
    // Storybook's own font: the one kind of file that is not text.
    'sb-common-assets/nunito-sans-bold.woff2': Buffer.concat([
      Buffer.from('wOF2'),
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
function step(
  out: string,
  ...list: string[]
): { status: number | null; text: string } {
  const run = spawnSync('bash', [SCRIPT, out, ...list], { encoding: 'utf8' });
  return { status: run.status, text: `${run.stdout}${run.stderr}` };
}

/**
 * The same step with one of its tools breaking (exit 2, nothing said) the
 * nth time it is called; 0: never. Also how often the tool was called.
 */
function brokenStep(
  out: string,
  tool: string,
  nth: number,
): { status: number | null; text: string; calls: number } {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-tools-'));
  made.push(bin);
  const count = path.join(bin, 'calls');
  fs.writeFileSync(count, '');
  const real = spawnSync('sh', ['-c', `command -v ${tool}`], {
    encoding: 'utf8',
  }).stdout.trim();
  fs.writeFileSync(
    path.join(bin, tool),
    `#!/bin/sh\necho x >> '${count}'\n` +
      `[ "$(wc -l < '${count}')" -eq ${nth} ] && exit 2\n` +
      `exec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const run = spawnSync('bash', [SCRIPT, out], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  return {
    status: run.status,
    text: `${run.stdout}${run.stderr}`,
    calls: fs.readFileSync(count, 'utf8').length / 2,
  };
}

/** What a real leak would look like, and where it would end up. */
const PLANTS: [string, { file: string; text: string | Buffer }, string][] = [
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
  ...[',', ' ', '"', '|', '-'].map((between): (typeof PLANTS)[number] => [
    `a member id one character (${between}) after a listed number`,
    {
      file: 'assets/iframe-abc.js',
      text: `var list=[2147483647${between}${MEMBER_ID}];`,
    },
    MEMBER_ID,
  ]),
  [
    'a member id one character after two short numbers',
    { file: 'page/home/b.html', text: `<p>12,2009,${MEMBER_ID}</p>` },
    MEMBER_ID,
  ],
  ...ESCAPES.map((escape): (typeof PLANTS)[number] => [
    `a member id right after ${escape} in a story`,
    {
      file: 'assets/home.stories-abc.js',
      text: `export const Busy={args:{note:"Sample${escape}${MEMBER_ID}"}};`,
    },
    `${MEMBER_ID}`,
  ]),
  [
    'a member id in a link that goes to the note page',
    { file: 'page/home/b.html', text: noted(MEMBER_LINK) },
    'b.html',
  ],
  [
    'an event id in a link that goes to the note page',
    { file: 'page/home/b.html', text: noted(EVENT_LINK) },
    'b.html',
  ],
  [
    'a member id in an address encoded twice',
    { file: 'page/home/b.html', text: noted(MEMBER_LINK, 2) },
    'b.html',
  ],
  [
    'an event id in an address encoded three times, in a story',
    { file: 'assets/home.stories-abc.js', text: noted(EVENT_LINK, 3) },
    'home.stories-abc.js',
  ],
  [
    'a member id encoded in the story list, and nothing else encoded',
    { file: 'index.json', text: `{"a":"members%2F${MEMBER_ID}"}` },
    'index.json',
  ],
  [
    'an email encoded twice',
    { file: 'page/pages.json', text: '{"a":"someone%2540example.org"}' },
    'pages.json',
  ],
  ...(
    [
      ['a phone number with dashes', PHONE],
      ['a phone number with brackets', '(425) 555-0123'],
      ['a phone number with dots', PHONE.replaceAll('-', '.')],
      ['a phone number of another country', '+44 20 7946 0958'],
      ['a login token', SIGN_IN_TOKEN],
      ['a path on a Mac', MAC_PATH],
      ['a path on Linux', LINUX_PATH],
      ['a home folder and nothing after it', '/home/sample'],
      ['a path on a Mac in a link', encodeURIComponent(MAC_PATH)],
    ] as const
  ).map(([name, leak]): (typeof PLANTS)[number] => [
    name,
    { file: 'page/home/b.html', text: `<!doctype html><p>see ${leak}</p>` },
    'b.html',
  ]),
  [
    'an email as the app would escape a typed entity',
    {
      file: 'page/home/b.html',
      text: '<!doctype html><p>someone&amp;#64;example.org</p>',
    },
    'b.html',
  ],
  [
    'an email with the wide at-sign',
    {
      file: 'assets/home.stories-abc.js',
      text: 'export const Busy={args:{mail:"someone\uFF20example.org"}};',
    },
    'home.stories-abc.js',
  ],
  [
    'a GitHub token of the newer kind',
    {
      file: 'sb-manager/runtime.js',
      text: `var t="github_${'pat'}_${'f1_'.repeat(10)}"`,
    },
    'runtime.js',
  ],
  [
    'a Discord-sized id glued to letters',
    { file: 'sb-manager/runtime.js', text: `var a=user${DISCORD_ID}x` },
    'runtime.js',
  ],
  [
    'a Discord-sized id after a dot',
    {
      file: 'page/home/b.html',
      text: `<!doctype html><p>id.${DISCORD_ID}</p>`,
    },
    'b.html',
  ],
  [
    'a member-sized id in iframe.html',
    {
      file: 'iframe.html',
      text: `<!doctype html><script>var m=${MEMBER_ID};</script>`,
    },
    'iframe.html',
  ],
  [
    'an eight digit id in a page',
    {
      file: 'page/home/b.html',
      text: '<!doctype html><p>member 31234567</p>',
    },
    'b.html',
  ],
  [
    'an email in a page behind a NUL byte',
    {
      file: 'page/home/b.html',
      text: Buffer.concat([
        Buffer.from('<!doctype html>'),
        Buffer.from([0]),
        Buffer.from(`<p>${EMAIL}</p>`),
      ]),
    },
    'b.html',
  ],
  [
    'an id in a bundle behind a NUL byte',
    {
      file: 'assets/iframe-abc.js',
      text: Buffer.concat([
        Buffer.from([0, 0]),
        Buffer.from(`var id="${DISCORD_ID}"`),
      ]),
    },
    'iframe-abc.js',
  ],
  [
    'a clean text file with a NUL byte in it',
    {
      file: 'sb-manager/runtime.js',
      text: Buffer.concat([Buffer.from('var a=1;'), Buffer.from([0])]),
    },
    'runtime.js',
  ],
  [
    'a file that is not text and not a known font',
    {
      file: 'sb-common-assets/picture.png',
      text: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]),
    },
    'picture.png',
  ],
  [
    'a kind of file the previews do not have',
    { file: 'page/notes.txt', text: 'nothing wrong in here' },
    'notes.txt',
  ],
  [
    'a font where Storybook has none',
    {
      file: 'page/assets/font.woff2',
      text: Buffer.concat([Buffer.from('wOF2'), Buffer.from([0, 1])]),
    },
    'font.woff2',
  ],
  [
    'a file named like a font that is not one',
    {
      file: 'sb-common-assets/nunito-sans-bold.woff2',
      text: `${EMAIL}`,
    },
    'nunito-sans-bold.woff2',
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

// Each of these starts the real script, which starts a program or more for
// every file of the copy: seconds on a busy machine, so more than the usual 5.
const MANY_PROGRAMS = { timeout: 60_000 };

describe('page previews: the two checks on a built copy', MANY_PROGRAMS, () => {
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

  it('a listed number is found on the list each time, and only a listed one', () => {
    // Asked through a pipe, the answer was now and then "not listed" on a
    // busy machine: grep stops at its match, and what still writes to it
    // fails. A list longer than a pipe holds made that happen every time.
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-list-'));
    made.push(folder);
    const list = path.join(folder, 'numbers.txt');
    const others = Array.from({ length: 30_000 }, (_, i) => 30_000_000 + i);
    fs.writeFileSync(list, [2147483647, 2166136261, ...others].join('\n'));
    const listed = step(copy(), list);
    expect(listed.text).toContain('looks like real data: no email');
    expect(listed.status).toBe(0);
    // The start, the end and the middle of a listed number, and one longer.
    const near = ['21474836', '47483647', '14748364', '21474836470'];
    const run = step(
      copy({
        file: 'page/home/b.html',
        text: near.map((number) => `<p>${number}</p>`).join('\n'),
      }),
      list,
    );
    expect(run.status).toBe(1);
    for (const number of near) {
      expect(run.text).toContain(`: ${number}\n`);
    }
  });

  it('every number on a line is looked up, and named as it is', () => {
    const run = step(
      copy({
        file: 'page/home/b.html',
        text: '<p>31234567,2147483647,31234568 31234569\\n31234570</p>',
      }),
    );
    expect(run.status).toBe(1);
    for (const number of ['31234567', '31234568', '31234569', '31234570']) {
      expect(run.text).toContain(`page/home/b.html:1: ${number}\n`);
    }
    expect(run.text).not.toContain('2147483647');
  });

  // A tool that breaks finds nothing, which must not read as "nothing there".
  it.each(['grep', 'sed', 'find', 'tr', 'perl', 'mktemp'])(
    'the step fails when a %s in it breaks, whichever one',
    (tool) => {
      // With a harmless encoded address, so the decoded copy is read too.
      const out = copy({
        file: 'page/home/b.html',
        text: noted('https://x.example/members/2009/'),
      });
      const clean = brokenStep(out, tool, 0);
      expect(clean.status, clean.text).toBe(0);
      expect(clean.calls).toBeGreaterThan(0);
      // tr runs once a file: the first, and the last ones, are enough.
      const calls = Array.from({ length: clean.calls }, (_, i) => i + 1);
      const tried = calls.length > 8 ? [1, ...calls.slice(-4)] : calls;
      for (const nth of tried) {
        const run = brokenStep(out, tool, nth);
        expect(run.status, `${tool} number ${nth}: ${run.text}`).toBe(1);
        expect(run.text).toContain('::error title=');
        expect(run.text).not.toContain('looks like real data: no email');
      }
    },
  );

  it('the step fails on a file it cannot read, and on a missing part', () => {
    const locked = copy();
    fs.chmodSync(path.join(locked, 'assets/iframe-abc.js'), 0o000);
    expect(step(locked).status).toBe(1);
    const part = copy();
    fs.rmSync(path.join(part, 'iframe.html'));
    const run = step(part);
    expect(run.status).toBe(1);
    expect(run.text).toContain('The previews could not be checked');
  });

  it('a NUL byte hides nothing: the file is read all the same, by both', () => {
    const out = copy({
      file: 'assets/iframe-abc.js',
      text: Buffer.concat([
        Buffer.from([0, 0]),
        Buffer.from(`var owner="${EMAIL}";\n`),
        Buffer.from([0]),
        Buffer.from(`var id="${DISCORD_ID}";`),
      ]),
    });
    const problems = checkPublished(out).join('\n');
    const run = step(out);
    for (const leak of [EMAIL, DISCORD_ID]) {
      expect(problems).toContain(`assets/iframe-abc.js: "${leak}" looks like`);
      expect(run.text).toContain(leak);
    }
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
