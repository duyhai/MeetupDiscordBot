/**
 * The scripts the previews add, run in jsdom on real rendered pages: the
 * note page shows what it is given as text only, a link that leaves goes to
 * the note page, a button's own address is never used, a page script cannot
 * ask another site for anything, and Storybook only takes a story id from a
 * page of the previews themselves.
 */
import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { FETCHES, pageFile } from '../../storybook/links.js';
import { Site, renderPage } from '../../storybook/render.js';
import {
  listenForStories,
  storyFromMessage,
} from '../../storybook/storyMessage.js';

const ROOT = 'https://previews.test/base/';

interface Win {
  document: {
    querySelector(selector: string): El | null;
    createElement(tag: string): El;
    body: El;
  };
  location: { hash: string; href: string; origin: string };
  fetch(input: unknown, init?: unknown): Promise<unknown>;
  URL: new (address: string) => unknown;
  Request: new (address: string) => unknown;
  MouseEvent: new (type: string, init: object) => unknown;
  MessageEvent: new (type: string, init: object) => unknown;
  dispatchEvent(event: unknown): boolean;
  addEventListener(
    type: 'message',
    listener: (event: { origin: string; data: unknown }) => void,
  ): void;
}
interface El {
  textContent: string | null;
  hidden: boolean;
  children: { length: number };
  parentNode: El;
  setAttribute(name: string, value: string): void;
  appendChild(child: El): void;
  dispatchEvent(event: unknown): boolean;
  click(): void;
  querySelector(selector: string): El | null;
}

/**
 * One rendered page, open at the address the built copy would have. The
 * note page is the page itself here: a trip to it only changes the
 * fragment, which jsdom can follow (it cannot load another page).
 */
async function open(
  name: string,
  query: Record<string, string>,
  hash = '',
  answer: (address: string) => Promise<unknown> = async () => 'answered',
): Promise<{ win: Win; asked: unknown[][]; errors: string[] }> {
  const file = pageFile(name, query);
  const self = file.split('/').pop() ?? '';
  const site: Site = {
    storyHref: (id) => `../stories/${id}.html`,
    pageHref: (page, q) => {
      const other = `../${pageFile(page, q).replace(/^page\//, '')}`;
      return page === 'note' ? self : other;
    },
    assetHref: (address) => `../assets/${address.split('/').pop()}`,
    root: '../',
  };
  const html = await renderPage(name, query, site);
  const asked: unknown[][] = [];
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(String(error)));
  const dom = new JSDOM(html, {
    url: `${ROOT}${file}${hash}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      const w = window as Record<string, unknown>;
      // The browser's own fetch: here it only notes what it was asked for.
      w.fetch = (...args: unknown[]) => {
        asked.push(args);
        return answer(String(args[0]));
      };
      w.Request = class {
        url: string;

        constructor(address: string) {
          this.url = address;
        }
      };
    },
  });
  return { win: dom.window as Win, asked, errors };
}

const click = (win: Win, el: El) =>
  el.dispatchEvent(
    new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
  );

describe('page previews: the note page', () => {
  const HOSTILE = '<img src=x onerror="document.title=\'run\'"><b>bold</b>';

  it('shows what it was given as text, never as markup', async () => {
    const { win, errors } = await open(
      'note',
      {},
      `#kind=link&path=${encodeURIComponent(HOSTILE)}`,
    );
    const code = win.document.querySelector('[data-note-path]');
    expect(code?.textContent).toBe(HOSTILE);
    expect(code?.children.length).toBe(0);
    expect(win.document.querySelector('[data-note-path] img')).toBeNull();
    expect(win.document.querySelector('[data-note-title]')?.textContent).toBe(
      'This page is not in the previews yet',
    );
    expect(errors).toEqual([]);
  });

  it('says what a form and an outside link would have done, and hides an empty address', async () => {
    const form = await open('note', {}, '#kind=form&path=POST%20%2Fhost%2Fx');
    expect(
      form.win.document.querySelector('[data-note-title]')?.textContent,
    ).toBe('Forms do nothing in the previews');
    expect(
      form.win.document.querySelector('[data-note-path]')?.textContent,
    ).toBe('POST /host/x');
    const out = await open('note', {}, '#kind=out');
    expect(
      out.win.document.querySelector('[data-note-title]')?.textContent,
    ).toBe('This link leaves the site');
    expect(
      out.win.document.querySelector('[data-note-path]')?.parentNode.hidden,
    ).toBe(true);
  });
});

describe('page previews: clicks and forms in a page', () => {
  it('a link to another site that a script made goes to the note page', async () => {
    const { win } = await open('home', { case: 'busy' });
    const a = win.document.createElement('a');
    a.setAttribute('href', 'https://elsewhere.example/x?y=1');
    a.textContent = 'out';
    win.document.body.appendChild(a);
    expect(click(win, a)).toBe(false);
    expect(win.location.hash).toBe(
      `#kind=out&path=${encodeURIComponent('https://elsewhere.example/x?y=1')}`,
    );
  });

  it('a link to a page of the real site with no story goes to the note page', async () => {
    const { win } = await open('home', { case: 'busy' });
    const a = win.document.createElement('a');
    a.setAttribute('href', '/host/somewhere/new?x=1');
    win.document.body.appendChild(a);
    expect(click(win, a)).toBe(false);
    expect(win.location.hash).toBe(
      `#kind=link&path=${encodeURIComponent('/host/somewhere/new?x=1')}`,
    );
  });

  it('an outside link the page came with goes to the note page', async () => {
    const { win } = await open('home', { case: 'busy' });
    const a = win.document.querySelector('a[data-preview-note="out"]');
    expect(a).not.toBeNull();
    expect(click(win, a)).toBe(false);
    expect(win.location.hash).toMatch(/^#kind=out&path=https%3A%2F%2F/);
  });

  it('a button with its own address sends nothing: the note says what it would have done', async () => {
    const { win } = await open('request', { who: 'host', id: '1' });
    const button = win.document.querySelector(
      'button[data-preview-formaction]',
    );
    expect(button).not.toBeNull();
    expect(win.document.querySelector('[formaction]')).toBeNull();
    button.click();
    expect(win.location.hash).toBe(
      `#kind=form&path=${encodeURIComponent('POST /host/cohost/decline')}`,
    );
  });
});

describe('page previews: what a page script may ask for', () => {
  const refused = async (win: Win, input: unknown) => {
    await expect(win.fetch(input)).rejects.toThrow('Not in the previews');
  };

  it('nothing outside the previews, however the address is given', async () => {
    const { win, asked } = await open('home', { case: 'busy' });
    await refused(win, 'https://elsewhere.example/collect');
    await refused(win, new win.URL('https://elsewhere.example/collect'));
    await refused(win, new win.Request('https://elsewhere.example/collect'));
    await refused(win, '//elsewhere.example/collect');
    // The real site's own addresses, and this address outside the previews' folder.
    await refused(win, '/host/logout');
    await refused(win, new win.URL('https://previews.test/other/x'));
    await refused(win, 'https://previews.test/based/x');
    expect(asked).toEqual([]);
  });

  it('a preview file, and the made-up answer to what the page really asks', async () => {
    const { win, asked } = await open('leaderboard', {
      view: 'all',
      hosts: 'short',
    });
    await expect(win.fetch('/host/leaderboard/hosts')).resolves.toBe(
      'answered',
    );
    expect(asked).toEqual([[`${ROOT}page/allhosts/default.html`]]);
    await win.fetch(new win.URL(`${ROOT}page/home/case-busy.html`));
    expect(asked).toHaveLength(2);
  });
});

describe('page previews: the hall of fame fold', () => {
  it('"Show 20 more" works to the end of the made-up board', async () => {
    const files = new Map(
      Object.values(FETCHES).map((f) => [
        `${ROOT}${pageFile(f.page, f.query)}`,
        f,
      ]),
    );
    const { win, errors } = await open(
      'leaderboard',
      { view: 'all', hosts: 'short' },
      '',
      async (address) => {
        const file = files.get(address);
        if (!file) {
          throw new Error(`no such file: ${address}`);
        }
        const body = await renderPage(file.page, file.query);
        return {
          ok: true,
          status: 200,
          redirected: false,
          headers: { get: () => 'text/html; charset=utf-8' },
          text: async () => body,
        };
      },
    );
    const find = (selector: string) =>
      win.document.querySelector(`details.all-hosts ${selector}`);
    const said = async (text: string) => {
      await vi.waitFor(
        () => {
          expect(find('.more-count')?.textContent).toBe(text);
        },
        { timeout: 5000 },
      );
    };
    find('summary')?.click();
    await said('Showing 20 of 64 hosts');
    find('.more-hosts button')?.click();
    await said('Showing 40 of 64 hosts');
    find('.more-hosts button')?.click();
    await said('Showing 60 of 64 hosts');
    find('.more-hosts button')?.click();
    await said('All 64 hosts shown');
    expect(find('.more-hosts button')?.hidden).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe('page previews: the story a page asks Storybook for', () => {
  const OWN = 'https://previews.test';
  const ask = { type: 'preview-story', id: 'host-home--busy' };

  it('only from a page of the previews, and only a story id', () => {
    expect(storyFromMessage({ origin: OWN, data: ask }, OWN)).toBe(
      'host-home--busy',
    );
    expect(
      storyFromMessage({ origin: 'https://elsewhere.example', data: ask }, OWN),
    ).toBeUndefined();
    expect(
      storyFromMessage({ origin: 'null', data: ask }, OWN),
    ).toBeUndefined();
    for (const data of [
      null,
      'host-home--busy',
      { type: 'other', id: 'host-home--busy' },
      { type: 'preview-story' },
      { type: 'preview-story', id: 5 },
      { type: 'preview-story', id: '../x' },
      { type: 'preview-story', id: 'Host-Home' },
      { type: 'preview-story', id: 'a'.repeat(121) },
    ]) {
      expect(storyFromMessage({ origin: OWN, data }, OWN)).toBeUndefined();
    }
  });

  it('the listener on a window shows the story for its own pages only', async () => {
    const { win } = await open('note', {});
    const shown: string[] = [];
    listenForStories(win, (id) => shown.push(id));
    const send = (origin: string, data: unknown) =>
      win.dispatchEvent(new win.MessageEvent('message', { origin, data }));
    send('https://elsewhere.example', ask);
    send('', ask);
    expect(shown).toEqual([]);
    send(win.location.origin, ask);
    send(win.location.origin, { type: 'preview-story', id: '<script>' });
    expect(shown).toEqual(['host-home--busy']);
  });
});
