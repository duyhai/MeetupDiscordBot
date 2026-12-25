/**
 * CHECKIN_FORGIVE_SCRIPT in jsdom, on the markup the page really renders,
 * with the two scripts it runs beside. jsdom has no showModal, so a small
 * stand-in keeps the open attribute; the browser's own is looked at by hand.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NoShowSide } from '../../../src/lib/checkin/forgive.js';
import {
  CheckinPageContext,
  checkinBody,
} from '../../../src/web/host/checkinPage.js';
import { CHECKIN_SCRIPTS } from '../../../src/web/host/hostScripts.js';
import { El, Win, windowOf } from './checkinDom.js';
import {
  ALL_MARKS,
  COHOST_ID,
  DAY,
  END,
  EVENT_ID,
  HOST_ID,
  HOUR,
  START,
  idOf,
  sampleView,
} from './checkinFakes.js';

const LINH = idOf('Linh');
const CAR = 'The car broke down.';
const URL_ = '/host/events/900/checkin/forgive';
const forgiven = (
  over: Partial<NoShowSide['forgiveness'][number]> = {},
): NoShowSide['forgiveness'][number] => ({
  eventId: EVENT_ID,
  memberId: LINH,
  forgiven: true,
  role: 'host',
  by: COHOST_ID,
  at: END,
  version: 1,
  ...over,
});
const body = (
  forgiveness: NoShowSide['forgiveness'] = [],
  ctx: Partial<CheckinPageContext> = {},
) =>
  checkinBody(
    sampleView({
      marks: ALL_MARKS,
      now: new Date(END.getTime() + HOUR),
      noShows: {
        since: new Date(START.getTime() - DAY),
        decisions: [],
        forgiveness,
      },
    }),
    {
      csrfToken: 'tok-1',
      viewerId: HOST_ID,
      via: 'host',
      queueMarker: 'who-1',
      ...ctx,
    },
  ).value;

const windows: Win[] = [];
afterEach(() => {
  vi.useRealTimers();
  windows.splice(0).forEach((win) => win.close());
});
const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 20);
  });

function open(markup: string, answer: () => Promise<object>) {
  const win = windowOf(markup);
  windows.push(win);
  const list = { markup, signedOut: false };
  const posts: { url: string; init: { body: string; headers: object } }[] = [];
  win.fetch = vi.fn(
    async (url: string, init: { method?: string; body: string }) => {
      if (init.method === 'POST') {
        posts.push({ url, init: init as never });
        return answer();
      }
      return {
        ok: true,
        status: 200,
        redirected: list.signedOut,
        text: async () => `<body>${list.markup}</body>`,
      };
    },
  );
  win.scrollBy = () => undefined;
  win.eval(`HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
    HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
    var m=Element.prototype.matches;Element.prototype.matches=function(s){return s===':modal'?true:m.call(this,s);};`);
  CHECKIN_SCRIPTS.forEach((script) => win.eval(script.value));
  const row = (id = LINH) =>
    win.document.getElementById(`p-${id}`)?.closest('li');
  const press = (from: El | null | undefined, label: string) => {
    const button = [...(from?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === label && !b.closest('dialog'),
    );
    button?.click();
    return button;
  };
  const dialog = () => win.document.querySelector('dialog[open]');
  const type = (text: string) => {
    const input = dialog()?.querySelector('input[name=reason]');
    if (input) {
      input.value = text;
    }
  };
  const submit = () => dialog()?.querySelector('button[type=submit]')?.click();
  const words = (el: El | null | undefined) =>
    (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return { win, list, posts, row, press, dialog, type, submit, words };
}
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

describe('CHECKIN_FORGIVE_SCRIPT', () => {
  it('the window is a dialog, named after the person, and Cancel sends nothing', () => {
    const page = open(body(), offline);
    const button = page.press(page.row(), 'Forgive');
    expect(button?.getAttribute('aria-label')).toBe('Forgive, Sample Linh');
    expect(button?.getAttribute('aria-haspopup')).toBe('dialog');
    const label = page.dialog()?.getAttribute('aria-labelledby') ?? '';
    expect(page.words(page.win.document.getElementById(label))).toBe(
      'Forgive Sample Linh?',
    );
    page.dialog()?.querySelector('[data-modal-close]')?.click();
    expect(page.dialog()).toBeNull();
    expect(page.win.document.activeElement).toBe(button);
    expect(page.posts).toEqual([]);
  });

  it('no signal: says so, keeps the words, and keeps nothing for later', async () => {
    const page = open(body(), offline);
    page.press(page.row(), 'Forgive');
    page.type(CAR);
    page.submit();
    await settle();
    expect(page.words(page.dialog()?.querySelector('[role=alert]'))).toBe(
      'That did not save. This no-show still counts. Please try again.',
    );
    expect(page.dialog()?.querySelector('input[name=reason]')?.value).toBe(CAR);
    expect(page.win.eval('JSON.stringify([localStorage,sessionStorage])')).toBe(
      '[{},{}]',
    );
    // Pressed again: sent again, with the same words.
    page.submit();
    await settle();
    expect(page.posts).toHaveLength(2);
    expect(page.posts[1].url).toBe(URL_);
    const sent = new URLSearchParams(page.posts[1].init.body);
    expect(Object.fromEntries(sent)).toEqual({
      _csrf: 'tok-1',
      memberId: LINH,
      siteSaid: 'no-show',
      version: '0',
      forgive: 'yes',
      reason: CAR,
    });
  });

  it('pressed twice while it is sent: sent once', async () => {
    const page = open(body(), () => new Promise(() => undefined));
    page.press(page.row(), 'Forgive');
    page.submit();
    page.submit();
    await settle();
    expect(page.posts).toHaveLength(1);
  });

  it.each([
    [409, { message: 'Sample words.' }, 'Sample words.'],
    [403, { message: 'Sample words.' }, 'Sample words.'],
    [
      401,
      {},
      'You are signed out, so that did not save. Copy your reason, sign in again, then close this window and forgive them again.',
    ],
    [429, undefined, 'Please wait a minute'],
    [503, undefined, 'This no-show still counts.'],
  ])('answered %i: the window says why', async (status, json, text) => {
    const page = open(body(), async () => ({
      ok: false,
      status,
      redirected: false,
      json: async () => {
        if (json === undefined) {
          throw new SyntaxError('html');
        }
        return json;
      },
    }));
    page.press(page.row(), 'Forgive');
    page.type(CAR);
    page.submit();
    await settle();
    expect(page.words(page.dialog()?.querySelector('[role=alert]'))).toContain(
      text,
    );
    expect(page.dialog()?.querySelector('input[name=reason]')?.value).toBe(CAR);
  });

  it('Take back with no signal says that it is still forgiven, in the row', async () => {
    const page = open(body([forgiven()]), offline);
    page.press(page.row(), 'Take back');
    await settle();
    expect(page.words(page.row()?.querySelector('[role=alert]'))).toBe(
      'That did not save. This no-show is still forgiven. Please try again.',
    );
  });

  const refresh = async (page: ReturnType<typeof open>) => {
    page.win.dispatchEvent(new page.win.Event('focus'));
    await settle();
  };

  it('a list that is fetched again leaves the open window and its words alone', async () => {
    const page = open(body(), offline);
    page.press(page.row(), 'Forgive');
    page.type(CAR);
    const before = page.dialog();
    page.list.markup = body([], { marked: idOf('Theo') });
    await refresh(page);
    expect(page.dialog()).toBe(before);
    expect(before?.querySelector('input[name=reason]')?.value).toBe(CAR);
  });

  it('a co-host forgave them meanwhile: the words stay until the window is closed', async () => {
    const page = open(body(), offline);
    page.press(page.row(), 'Forgive');
    page.type(CAR);
    page.list.markup = body([forgiven()]);
    await refresh(page);
    expect(page.words(page.row())).toContain('Forgiven by Sample Cho.');
    expect(page.dialog()?.querySelector('input[name=reason]')?.value).toBe(CAR);
    expect(page.words(page.dialog()?.querySelector('[role=alert]'))).toContain(
      'Someone changed this while you were writing. Nothing was saved.',
    );
    expect(page.dialog()?.querySelector('button[type=submit]')?.hidden).toBe(
      true,
    );
    page.dialog()?.querySelector('[data-modal-close]')?.click();
    expect(page.win.document.querySelector('dialog[open]')).toBeNull();
  });

  it('the same with nothing typed: the window says so before it goes', async () => {
    const page = open(body(), offline);
    page.press(page.row(), 'Forgive');
    page.list.markup = body([forgiven()]);
    await refresh(page);
    expect(page.words(page.dialog()?.querySelector('[role=alert]'))).toBe(
      'Someone changed this. Nothing was saved. Close this window to see the list as it is now.',
    );
    page.dialog()?.querySelector('[data-modal-close]')?.click();
    expect(page.win.document.querySelector('dialog')).not.toBeNull();
    expect(page.dialog()).toBeNull();
  });

  it('a refresh that shows my own Forgive before its answer came says nothing wrong', async () => {
    const page = open(body(), () => new Promise(() => undefined));
    page.press(page.row(), 'Forgive');
    page.submit();
    page.list.markup = body([forgiven({ by: HOST_ID })]);
    await refresh(page);
    expect(page.dialog()?.querySelector('[role=alert]')).toBeNull();
  });

  it.each([
    ['Forgive with nothing typed', false, 'forgive them again.'],
    ['Take back', true, 'take it back again.'],
  ])('signed out, %s: nothing to copy', async (_what, isBack, then) => {
    const page = open(body(isBack ? [forgiven()] : []), async () => ({
      ok: false,
      status: 401,
      redirected: false,
      json: async () => ({}),
    }));
    page.press(page.row(), isBack ? 'Take back' : 'Forgive');
    page.submit();
    await settle();
    const box = isBack ? page.row() : page.dialog();
    expect(page.words(box?.querySelector('[role=alert]'))).toBe(
      `You are signed out, so that did not save. Sign in again, then ${then}`,
    );
  });

  it.each([
    [true, 'You are signed out, so that did not save. Copy your reason'],
    [false, 'You may be signed out, or this check-in is not open to you'],
  ])(
    'refused, and the page itself asks to sign in (%s): the window knows which',
    async (signedOut, text) => {
      const page = open(body(), async () => ({
        ok: false,
        status: 403,
        redirected: false,
        json: async () => ({}),
      }));
      page.press(page.row(), 'Forgive');
      page.type(CAR);
      page.list.signedOut = signedOut;
      page.submit();
      await settle();
      expect(
        page.words(page.dialog()?.querySelector('[role=alert]')),
      ).toContain(text);
    },
  );

  describe('signed in again in another tab, so the list is another one', () => {
    const again = async (typed: string) => {
      const page = open(body(), offline);
      // jsdom cannot reload: it reports that it was asked to.
      const { reloads } = page.win;
      page.press(page.row(), 'Forgive');
      page.type(typed);
      page.list.markup = body([], { queueMarker: 'who-2' });
      await refresh(page);
      return { page, reloads };
    };

    it('with words in the window the page waits until it is closed', async () => {
      const { page, reloads } = await again(CAR);
      await refresh(page);
      expect(reloads).toHaveLength(0);
      expect(page.dialog()?.querySelector('input[name=reason]')?.value).toBe(
        CAR,
      );
      page.dialog()?.querySelector('[data-modal-close]')?.click();
      expect(reloads).toHaveLength(1);
    });

    it('with none it is loaded again at once', async () => {
      expect((await again('  ')).reloads).toHaveLength(1);
    });
  });

  it('a window that comes with a fetched list works like the others', async () => {
    const page = open(body([forgiven()]), offline);
    page.list.markup = body([forgiven({ forgiven: false, version: 2 })]);
    await refresh(page);
    expect(page.row()?.querySelector('details')).toBeNull();
    page.press(page.row(), 'Forgive');
    expect(page.words(page.dialog())).toContain('Forgive Sample Linh?');
  });
});
