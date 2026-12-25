/**
 * The checks on a built copy of the previews before it may be public: no
 * address in it leaves the previews, and nothing in it looks like real data.
 * Node only (reads files, parses pages); links.ts is the part a browser
 * bundle may import.
 *
 * The same rules are checked a second time, by other code, in
 * scripts/check-previews-public.sh (the CI step). Both read the numbers that
 * are allowed from storybook/made-up-numbers.txt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The numbers that may be in our own output: one a line, `#` starts a note. */
export function allowedNumbers(
  file = path.join(here, 'made-up-numbers.txt'),
): Set<string> {
  return new Set(
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.split('#')[0].trim())
      .filter((line) => /^[0-9]+$/.test(line)),
  );
}

export interface LeakRules {
  /**
   * Our own output (pages, stories, the story list, Storybook's two
   * pages): a run of 8 to 16 digits standing alone is a leak too (a Meetup
   * member id, a phone number), unless it is in `allowed`. Elsewhere only
   * 17 or more digits in a row (a Discord id) count.
   */
  own?: boolean;
  allowed?: ReadonlySet<string>;
}

const EMAIL_END = '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}';
const LEAKS: RegExp[] = [
  // An email address, as written or with its @ spelled another way.
  new RegExp(`[A-Za-z0-9._%+-]+@${EMAIL_END}`, 'g'),
  new RegExp(
    // `&amp;#64;` is what the app's own html helper makes of a typed
    // `&#64;`; the last is the wide at-sign.
    `[A-Za-z0-9._+-]+(?:&(?:amp;)?(?:#0*64|#[xX]0*40|commat);|%40|\uFF20)${EMAIL_END}`,
    'g',
  ),
  /[A-Za-z0-9._+-]+\s?(?:\[at\]|\(at\))\s?[A-Za-z0-9-]+\s?(?:\.|\[dot\]|\(dot\))\s?[A-Za-z]{2,}/gi,
  // A Discord bot token: three parts, the first an encoded id.
  /[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}/g,
  // Keys that say what they are.
  /(?:sk|rk)_live_[0-9A-Za-z]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{30,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  // A login token (a JWT): it starts with an encoded `{"`.
  /eyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]+)*/g,
  // A phone number with separators: as in North America, and with a `+` and
  // a country's number in front.
  /(?<![0-9A-Za-z.])(?:\+?1[-. ]{1,3})?(?:\([0-9]{3}\)[-. ]{0,3}|[0-9]{3}[-. ]{1,3})[0-9]{3}[-. ]{1,3}[0-9]{4}(?![0-9A-Za-z])/g,
  /\+[0-9]{1,3}[-. ]{1,3}\(?[0-9]{1,4}\)?(?:[-. ]{1,3}[0-9]{2,4}){2,5}(?![0-9A-Za-z])/g,
  // A path on somebody's computer. `../home/` is the previews' own folder.
  /\/Users\/[A-Za-z0-9._-]+/g,
  /\/home\/[A-Za-z0-9._-]+\/|(?<![A-Za-z0-9._/-])\/home\/[A-Za-z0-9._-]+/g,
];

/** `%2F` is `/`: every run of percent escapes becomes what it stands for. */
const decoded = (text: string) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'),
  );

/**
 * The text as it is, then with its percent escapes decoded, again and again
 * until none is left. An outside link holds its address encoded, some of
 * them twice; there `%2F` puts a letter right before a member's number.
 */
function readings(text: string): string[] {
  const all = [text];
  for (;;) {
    const last = all[all.length - 1];
    const next = decoded(last);
    if (next === last) {
      return all;
    }
    all.push(next);
  }
}

/**
 * A number of 8 to 16 digits standing alone. A JavaScript escape before it
 * (`\n`, `\x2F`, `\u002F`) ends in a letter or a digit that is not one of the
 * text, so a number right after it stands alone too.
 */
const ALONE =
  /(?<=(?<![0-9A-Za-z.])|\\(?:[bfnrtv]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}))[0-9]{8,16}(?![0-9A-Za-z])/g;

/**
 * Things that look like real data in text that will be public: 17 or more
 * digits in a row wherever they are (a Discord id, also glued to letters or
 * after a dot), an email address in any spelling, a token or key, a phone
 * number with separators, a path on somebody's computer; and in our own
 * output any number of 8 to 16 digits that is not on the allowed list. Each
 * is looked for in the text as it is and with its percent escapes decoded.
 * Made-up data has none of them.
 */
export function findLeaks(text: string, rules: LeakRules = {}): string[] {
  const found = new Set<string>();
  const known = new Set<string>();
  for (const reading of readings(text)) {
    for (const leak of leaksIn(reading, rules)) {
      // The same thing, only decoded a little further, is said once.
      const plain = readings(leak).at(-1) ?? leak;
      if (!known.has(plain)) {
        found.add(leak);
      }
    }
    found.forEach((leak) => known.add(readings(leak).at(-1) ?? leak));
  }
  return [...found];
}

function leaksIn(text: string, rules: LeakRules): string[] {
  const found: string[] = text.match(/[0-9]{17,}/g) ?? [];
  if (rules.own) {
    for (const [run] of text.matchAll(ALONE)) {
      if (!rules.allowed?.has(run)) {
        found.push(run);
      }
    }
  }
  for (const pattern of LEAKS) {
    found.push(...(text.match(pattern) ?? []));
  }
  return found;
}

/** The little of a parsed page that is used here (no DOM types in this project). */
interface El {
  localName: string;
  textContent: string | null;
  getAttributeNames(): string[];
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}
interface Doc {
  querySelectorAll(selector: string): Iterable<El>;
}

/** Text in a page's own scripts that is an address but is never asked for. */
const INERT_IN_SCRIPTS = [
  // SVG and XHTML names.
  /^http:\/\/www\.w3\.org\//,
  // The map's credit line: a link the page makes, which a click sends to
  // the note page like any other outside link.
  /^https:\/\/www\.openstreetmap\.org\/copyright$/,
];

/** Attributes whose value is an address the browser may ask for or go to. */
const ADDRESSES = [
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'data',
  'poster',
  'ping',
  'background',
  'manifest',
  'cite',
  'longdesc',
  'codebase',
  'archive',
  'icon',
  // The dashboard's own: the address a page gives itself (pageKit.ts).
  'data-address',
];

/** `data:` is a picture written into the page: fine where pictures go. */
const PICTURES = new Set(['img', 'image', 'source', 'input']);

const outside = (value: string) =>
  /^([a-z][a-z0-9+.-]*:|\/)/i.test(value.trim().replace(/\\/g, '/'));

/** The addresses in CSS text: every `url(...)` and `@import`. */
function cssAddresses(css: string): { imports: boolean; urls: string[] } {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return {
    imports: /@import\b/i.test(plain),
    urls: [
      ...plain.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)/gi),
    ].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').trim()),
  };
}

/**
 * What a stylesheet asks for outside the previews: an `@import`, or a
 * `url()` that is not a picture written into it or a file beside it.
 */
export function strayInCss(css: string): string[] {
  const { imports, urls } = cssAddresses(css);
  return [
    ...(imports ? ['@import'] : []),
    ...urls
      .filter((u) => !u.startsWith('data:') && !u.startsWith('#') && outside(u))
      .map((u) => `url(${u})`),
  ];
}

/**
 * What a built page still points to that is not a preview file. The page is
 * read the way a browser reads it (any quoting, any letter case), and every
 * place an address can be is looked at: links, forms and their buttons,
 * pictures and their `srcset`, frames, objects, a timed redirect, `<base>`,
 * styles, and the addresses written in the page's own scripts. A link
 * within the page (`#main`) and a picture written into the page (`data:`)
 * are fine. `exists` is asked about each relative address (without its
 * query and fragment), from the page's own folder.
 */
export function strayLinks(
  page: string,
  exists: (relative: string) => boolean,
): string[] {
  const stray: string[] = [];
  const { document } = new JSDOM(page).window as { document: Doc };
  const address = (value: string, shown: string, picture: boolean) => {
    const v = value.trim();
    if (v === '' || v.startsWith('#') || (picture && /^data:/i.test(v))) {
      return;
    }
    if (outside(v) || !exists(v.split('#')[0].split('?')[0])) {
      stray.push(shown);
    }
  };
  for (const el of document.querySelectorAll('*')) {
    const tag = el.localName;
    for (const name of el.getAttributeNames()) {
      const value = el.getAttribute(name) ?? '';
      const lower = name.toLowerCase();
      const shown = `${lower}="${value}"`;
      if (ADDRESSES.includes(lower)) {
        address(value, shown, PICTURES.has(tag) && lower === 'src');
      } else if (lower === 'srcset' || lower === 'imagesrcset') {
        value
          .split(',')
          .map((part) => part.trim().split(/\s+/)[0])
          .forEach((one) => address(one, shown, true));
      } else if (lower === 'srcdoc') {
        // A page inside the page: nothing in the previews needs one.
        stray.push(`srcdoc on <${tag}>`);
      } else if (lower === 'style') {
        const css = cssAddresses(value);
        css.urls.forEach((u) => address(u, `style url(${u})`, true));
        if (css.imports) {
          stray.push('style @import');
        }
      }
    }
    if (tag === 'base') {
      stray.push('<base>');
    }
    if (
      tag === 'meta' &&
      (el.getAttribute('http-equiv') ?? '').toLowerCase() === 'refresh'
    ) {
      stray.push(`meta refresh "${el.getAttribute('content') ?? ''}"`);
    }
    if (tag === 'style') {
      const css = cssAddresses(el.textContent ?? '');
      css.urls.forEach((u) => address(u, `<style> url(${u})`, true));
      if (css.imports) {
        stray.push('<style> @import');
      }
    }
    if (tag === 'script' && !el.hasAttribute('src')) {
      // Not markup, but an address a script holds is one it may ask for
      // (the map's tiles): none but the known harmless ones.
      const text = el.textContent ?? '';
      for (const [found] of text.matchAll(
        /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>\\)]+/gi,
      )) {
        if (!INERT_IN_SCRIPTS.some((ok) => ok.test(found))) {
          stray.push(`script text ${found}`);
        }
      }
    }
  }
  return stray;
}

/** What a built copy is made of. Every one of these is read as text. */
const TEXT = /\.(html|js|json|css|svg)$/;

/**
 * The only files that are not text: the fonts Storybook's own frame uses.
 * They are not read (a font holds no data of ours), so nothing else may
 * pass as one: the name, the folder and the first bytes have to fit.
 */
const FONT = /^sb-common-assets\/nunito-sans-[a-z-]+\.woff2$/;
const isFont = (shown: string, bytes: Buffer) =>
  FONT.test(shown) && bytes.subarray(0, 4).toString('latin1') === 'wOF2';

/** Not ours and holds no data: the map library, as the app serves it. */
const MAP_LIBRARY = /^page\/assets\/leaflet\.[a-z.]+$/;

/** Our own output, where the stricter number rule holds. */
const OWN = /^(page\/|assets\/|(index\.json|index\.html|iframe\.html)$)/;

/**
 * Everything wrong with a built copy, as lines to show: every file in the
 * folder is read (not only the pages), so text that Storybook bundled from
 * a story, from preview.ts or from page.ts is looked at too.
 */
export function checkPublished(
  out: string,
  allowed: ReadonlySet<string> = allowedNumbers(),
): string[] {
  const problems: string[] = [];
  const check = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      const shown = path.relative(out, full).split(path.sep).join('/');
      if (item.isDirectory()) {
        check(full);
        continue;
      }
      if (/\.(br|gz|map)$/.test(item.name)) {
        problems.push(`${shown}: not a file the previews publish`);
        continue;
      }
      const bytes = fs.readFileSync(full);
      if (isFont(shown, bytes)) {
        continue;
      }
      if (!TEXT.test(item.name)) {
        problems.push(
          `${shown}: not a kind of file the previews publish (text, or one of Storybook's own fonts)`,
        );
        continue;
      }
      // A NUL byte has no place in text, and must never be a way to have a
      // file passed over: said, and the file is read all the same.
      if (bytes.includes(0)) {
        problems.push(`${shown}: has a NUL byte in it, which text never has`);
      }
      const text = bytes.toString('utf8');
      const ours = shown.startsWith('page/');
      if (ours && item.name.endsWith('.html')) {
        strayLinks(text, (relative) => {
          let file = relative;
          try {
            file = decodeURIComponent(relative);
          } catch {
            // As written, then.
          }
          const target = path.resolve(dir, file);
          return (
            target.startsWith(path.resolve(out) + path.sep) &&
            fs.existsSync(target) &&
            fs.statSync(target).isFile()
          );
        }).forEach((link) =>
          problems.push(`${shown}: ${link} is not a preview file`),
        );
      }
      if (ours && item.name.endsWith('.css')) {
        strayInCss(text).forEach((link) =>
          problems.push(`${shown}: ${link} leaves the previews`),
        );
      }
      if (ours && /sourceMappingURL=/.test(text)) {
        problems.push(`${shown}: names a source map that is not published`);
      }
      if (!MAP_LIBRARY.test(shown)) {
        findLeaks(text, { own: OWN.test(shown), allowed }).forEach((leak) =>
          problems.push(
            `${shown}: "${leak.slice(0, 60)}" looks like real data (an id, an email address or a key)`,
          ),
        );
      }
    }
  };
  check(out);
  return problems;
}
