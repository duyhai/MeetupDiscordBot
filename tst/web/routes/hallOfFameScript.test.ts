/** HOF_COPY_SCRIPT in a real DOM (jsdom), on the real month page. */
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerAllProtectedRoutes } from '../../../src/web/routes/dashboardPages.js';
import { HOF_COPY_SCRIPT } from '../../../src/web/routes/hallOfFameScript.js';
import { closeServers, makeApp, signIn } from '../dashboardHarness.js';
import {
  PAGE_NOW,
  SEPT,
  fakeOrganizerDeps,
  fakePageDeps,
  fakeSnapshots,
  hofPayload,
  seedRow,
} from './pageFakes.js';

afterEach(closeServers);

/** The DOM as this test uses it: the project has no DOM lib. */
interface El {
  textContent: string | null;
  value: string;
  open: boolean;
  id: string;
  selectionStart: number;
  selectionEnd: number;
  click(): void;
}
interface Win {
  document: {
    activeElement: El | null;
    querySelector(selector: string): El;
  };
  navigator: object;
  eval(code: string): unknown;
  Element: { prototype: object };
}

const WITH = '[data-copy-post="hof-post-mentions"]';
const PLAIN = '[data-copy-post="hof-post"]';

/** The September page with its script run; `clipboard` undefined: a browser without one. */
async function open(clipboard?: { writeText: (text: string) => unknown }) {
  const { req } = await makeApp({
    now: () => PAGE_NOW.getTime(),
    protectedRoutes: (r) =>
      registerAllProtectedRoutes(r, {
        organizer: fakeOrganizerDeps(),
        pages: fakePageDeps({
          snapshots: async () =>
            fakeSnapshots([seedRow('hall_of_fame', SEPT, hofPayload())]),
        }),
      }),
  });
  const res = await req
    .get('/dashboard/hall-of-fame/2026-09')
    .set('Cookie', await signIn(req));
  const window = new JSDOM(res.text, { runScripts: 'outside-only' })
    .window as Win;
  Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
  // jsdom has no layout, so no scrollIntoView: note what was asked for.
  const scrolls: [string, unknown][] = [];
  Object.defineProperty(window.Element.prototype, 'scrollIntoView', {
    value(this: El, how: unknown) {
      scrolls.push([this.textContent ?? '', how]);
    },
  });
  window.eval(HOF_COPY_SCRIPT.value);
  const find = (selector: string) => window.document.querySelector(selector);
  return {
    window,
    find,
    scrolls,
    said: () => find('[data-copy-said]').textContent,
    fold: () => find('details.ui-collapsible'),
  };
}

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

describe('Hall of Fame copy buttons', () => {
  it('each copies its own text exactly and says which one', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    const { find, said, fold } = await open({ writeText });
    expect(said()).toBe('');

    find(WITH).click();
    await settle();
    expect(writeText).toHaveBeenLastCalledWith(
      find('#hof-post-mentions').value,
    );
    expect(said()).toBe('Copied the post with mentions.');

    find(PLAIN).click();
    await settle();
    expect(writeText).toHaveBeenLastCalledWith(find('#hof-post').value);
    expect(said()).toBe('Copied the post as plain text.');
    expect(writeText).toHaveBeenCalledTimes(2);

    // The buttons keep their words, and the fold stays as the reader left it.
    expect(find(WITH).textContent).toBe('Copy the post, with mentions');
    expect(find(PLAIN).textContent).toBe('Copy it as plain text');
    expect(fold().open).toBe(false);
  });

  it('says nothing until the write is done', async () => {
    const pending: (() => void)[] = [];
    const writeText = () =>
      new Promise<void>((resolve) => {
        pending.push(resolve);
      });
    const { find, said } = await open({ writeText });
    find(WITH).click();
    await settle();
    expect(said()).toBe('');
    pending[0]();
    await settle();
    expect(said()).toBe('Copied the post with mentions.');
    // A second press takes the first one's words away until it is done too.
    find(PLAIN).click();
    await settle();
    expect(said()).toBe('');
    pending[1]();
    await settle();
    expect(said()).toBe('Copied the post as plain text.');
  });

  it.each([
    ['a refused write', { writeText: () => Promise.reject(new Error('no')) }],
    [
      'a write that throws',
      {
        writeText: () => {
          throw new Error('no');
        },
      },
    ],
    ['no clipboard', undefined],
  ])('%s says so, and opens and selects the text', async (_, clipboard) => {
    const { window, find, said, fold, scrolls } = await open(clipboard);
    find(PLAIN).click();
    await settle();
    expect(said()).toBe(
      'Nothing was copied. The text is open and selected below: copy it by hand.',
    );
    expect(fold().open).toBe(true);
    const box = find('#hof-post');
    expect(window.document.activeElement?.id).toBe('hof-post');
    expect([box.selectionStart, box.selectionEnd]).toEqual([
      0,
      box.value.length,
    ]);
    // On a phone the selected text would otherwise push the line off screen.
    expect(scrolls).toEqual([[said(), { block: 'start' }]]);
  });
});
