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
   * Our own output (pages, stories, the story list): a run of 9 or more
   * digits is a leak too (a Meetup member id, a phone number), unless it is
   * in `allowed`. Elsewhere only 17 to 20 digits (a Discord id) count.
   */
  own?: boolean;
  allowed?: ReadonlySet<string>;
}

const EMAIL_END = '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}';
const LEAKS: RegExp[] = [
  // An email address, as written or with its @ spelled another way.
  new RegExp(`[A-Za-z0-9._%+-]+@${EMAIL_END}`, 'g'),
  new RegExp(
    `[A-Za-z0-9._+-]+(?:&#0*64;|&#[xX]0*40;|&commat;|%40)${EMAIL_END}`,
    'g',
  ),
  /[A-Za-z0-9._+-]+\s?(?:\[at\]|\(at\))\s?[A-Za-z0-9-]+\s?(?:\.|\[dot\]|\(dot\))\s?[A-Za-z]{2,}/gi,
  // A Discord bot token: three parts, the first an encoded id.
  /[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}/g,
  // Keys that say what they are.
  /(?:sk|rk)_live_[0-9A-Za-z]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{30,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
];

/**
 * Things that look like real data in text that will be public: a Discord id
 * (17 to 20 digits in a row), an email address in any spelling, a token or
 * key; and in our own output any run of 9 to 20 digits that is not on the
 * allowed list. Made-up data has none of them.
 */
export function findLeaks(text: string, rules: LeakRules = {}): string[] {
  const found: string[] = [];
  const digits = /(?<![0-9A-Za-z.])[0-9]{9,20}(?![0-9A-Za-z])/g;
  for (const [run] of text.matchAll(digits)) {
    // A Discord-sized number is never fine; a shorter one only counts in
    // our own output, and only if nobody listed it as made up.
    if (run.length >= 17 || (rules.own && !rules.allowed?.has(run))) {
      found.push(run);
    }
  }
  for (const pattern of LEAKS) {
    found.push(...(text.match(pattern) ?? []));
  }
  return [...new Set(found)];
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

/** Files that are not text (a font, a picture): a NUL byte early on. */
const binary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);

/** Not ours and holds no data: the map library, as the app serves it. */
const MAP_LIBRARY = /^page\/assets\/leaflet\.[a-z.]+$/;

/** Our own output, where the stricter number rule holds. */
const OWN = /^(page\/|assets\/|index\.json$)/;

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
      if (binary(bytes)) {
        continue;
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
