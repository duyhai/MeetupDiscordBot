/**
 * The staff bar in a real DOM (jsdom): the kit's accordion script on the
 * real layout, and the script that brings the current page into view in
 * the row above the content. jsdom lays nothing out, so sizes are given.
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { html } from '../../src/web/html.js';
import { layout } from '../../src/web/pages.js';
import { HERE_ROW_SCRIPT } from '../../src/web/ui/sectionBar.js';
import { KIT_SCRIPT } from '../../src/web/ui/script.js';

interface El {
  open: boolean;
  textContent: string | null;
  scrollLeft: number;
  parentNode: El;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
  focus(): void;
  dispatchEvent(event: object): boolean;
}
interface Win {
  document: El & { activeElement: El | null };
  eval(code: string): void;
  setTimeout(fn: () => void, ms: number): void;
  matchMedia?: (query: string) => { matches: boolean };
  KeyboardEvent: new (type: string, init: object) => object;
}

const page = (current: 'identity' | 'home') =>
  layout({
    title: 'T',
    nonce: 'n',
    user: { username: 'Sample Mod', csrfToken: 't', staffRoles: ['moderator'] },
    current,
    body: html`<p>x</p>`,
  });

function load(current: 'identity' | 'home' = 'identity') {
  // The scripts are run by hand below, as the tests need them.
  const doc = page(current).replace(/<script[\s\S]*?<\/script>/g, '');
  const window = new JSDOM(doc, { runScripts: 'outside-only' }).window as Win;
  return { window, document: window.document };
}

const tick = (window: Win) =>
  new Promise<void>((r) => {
    window.setTimeout(r, 0);
  });

describe('the staff bar with the kit script', () => {
  const sheets = (document: El) => [
    ...document.querySelectorAll('nav.sections details[data-nav-group]'),
  ];
  const rows = (document: El) => [
    ...document.querySelectorAll(
      'nav.site:not(.sections) details[data-nav-group]',
    ),
  ];

  it('opening one section closes another, and never the row above the content', async () => {
    const { window, document } = load();
    window.eval(KIT_SCRIPT.value);
    const all = sheets(document);
    expect(all.map((d) => d.open)).toEqual([false, false, false, false]);
    all[1].open = true;
    await tick(window);
    all[3].open = true;
    await tick(window);
    expect(all.map((d) => d.open)).toEqual([false, false, false, true]);
    expect(rows(document).map((d) => d.open)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('Esc in an open list closes it and puts focus back on its button', async () => {
    const { window, document } = load();
    window.eval(KIT_SCRIPT.value);
    const [, hosts] = sheets(document);
    hosts.open = true;
    await tick(window);
    const link = hosts.querySelector('.sheet a');
    link.focus();
    link.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(hosts.open).toBe(false);
    expect(document.activeElement).toBe(hosts.querySelector('summary'));
  });
});

describe('the row of the section you are in', () => {
  /** Gives the row and its current link a size, as a phone would. */
  function sized(
    window: Win,
    sizes: { row: number; all: number; left: number; link: number },
  ) {
    const link = window.document.querySelector(
      'nav.site:not(.sections) .nav-sub a[aria-current]',
    );
    const row = link.parentNode;
    const set = (el: El, name: string, value: number) =>
      Object.defineProperty(el, name, { value, configurable: true });
    set(row, 'clientWidth', sizes.row);
    set(row, 'scrollWidth', sizes.all);
    set(link, 'offsetLeft', sizes.left);
    set(link, 'offsetWidth', sizes.link);
    return row;
  }
  const phone = (matches: boolean) => (query: string) => ({
    matches: query === '(max-width:799.98px)' && matches,
  });

  it('is in the page once, after the kit script', () => {
    const doc = page('identity');
    const tag = `<script nonce="n">${HERE_ROW_SCRIPT.value}</script>`;
    expect(doc.split(tag)).toHaveLength(2);
    expect(doc.indexOf(tag)).toBeGreaterThan(doc.indexOf(KIT_SCRIPT.value));
  });

  it('on a phone, a current page off the side is brought to the middle of the row', () => {
    const { window } = load();
    window.matchMedia = phone(true);
    const row = sized(window, { row: 320, all: 500, left: 343, link: 131 });
    window.eval(HERE_ROW_SCRIPT.value);
    expect(row.scrollLeft).toBe(343 - (320 - 131) / 2);
  });

  it('leaves the row at its start when the current page already shows in full', () => {
    const { window } = load();
    window.matchMedia = phone(true);
    const row = sized(window, { row: 390, all: 500, left: 200, link: 100 });
    window.eval(HERE_ROW_SCRIPT.value);
    expect(row.scrollLeft).toBe(0);
  });

  it('does nothing when the row fits', () => {
    const { window } = load();
    window.matchMedia = phone(true);
    const row = sized(window, { row: 390, all: 390, left: 300, link: 80 });
    window.eval(HERE_ROW_SCRIPT.value);
    expect(row.scrollLeft).toBe(0);
  });

  it('does nothing on a computer, even in a narrow menu', () => {
    const { window } = load();
    window.matchMedia = phone(false);
    const row = sized(window, { row: 320, all: 500, left: 343, link: 131 });
    window.eval(HERE_ROW_SCRIPT.value);
    expect(row.scrollLeft).toBe(0);
  });

  it('does nothing, and throws nothing, on Home or without matchMedia', () => {
    const home = load('home');
    home.window.matchMedia = phone(true);
    expect(() => home.window.eval(HERE_ROW_SCRIPT.value)).not.toThrow();
    const old = load();
    const row = sized(old.window, { row: 320, all: 500, left: 343, link: 131 });
    old.window.matchMedia = undefined;
    expect(() => old.window.eval(HERE_ROW_SCRIPT.value)).not.toThrow();
    expect(row.scrollLeft).toBe(0);
  });
});
