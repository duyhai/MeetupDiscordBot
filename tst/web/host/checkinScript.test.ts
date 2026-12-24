/**
 * CHECKIN_SCRIPT in jsdom, on the markup the page really renders: marks are
 * saved in place, and with no signal they are queued on the phone, retried
 * and survive a reload. The page says so, so this is what makes it true.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CheckinAnswer,
  CheckinMark,
} from '../../../src/lib/checkin/types.js';
import { checkinBody } from '../../../src/web/host/checkinPage.js';
import { CHECKIN_SCRIPT } from '../../../src/web/host/hostScripts.js';
import { El, Win, windowOf } from './checkinDom.js';
import {
  ALL_MARKS,
  END,
  HOST_ID,
  HOUR,
  idOf,
  markOf,
  sampleView,
} from './checkinFakes.js';

const KEY = 'host-checkin-900';
const BAO = idOf('Bao');
const DAO = idOf('Dao');
const ANA = idOf('Ana');
const MARK_URL = '/host/events/900/checkin/mark';
const WHO = 'who-1';
/** A queue as this sign-in keeps it. */
const queue = (entries: unknown[], who = WHO) =>
  JSON.stringify({ w: who, q: entries });
/** A mark POST's body without the two times it carries. */
const plain = (body: string) =>
  body.replace(/&t=[0-9]+&now=[0-9]+&s=[0-9]+$/, '');

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

const windows: Win[] = [];
afterEach(() => {
  windows.splice(0).forEach((win) => win.close());
});

/** A tiny server: it holds the marks and renders the real page. */
function server(
  seed: CheckinMark[] = [],
  over: Parameters<typeof sampleView>[0] = {},
) {
  const marks = new Map(seed.map((m) => [m.memberId, m]));
  const state = {
    /** 'offline' rejects; a number answers that status to a mark. */
    mode: 'ok' as 'ok' | 'offline' | 'redirected' | number,
    /** Answers this status to a mark for one person only. */
    refuses: {} as Record<string, number>,
    token: 'tok-1',
    who: WHO,
  };
  const calls: Call[] = [];
  const page = (marked?: string) =>
    checkinBody(sampleView({ ...over, marks: [...marks.values()] }), {
      csrfToken: state.token,
      viewerId: HOST_ID,
      via: 'host',
      marked,
      queueMarker: state.who,
    }).value;
  const fetch = vi.fn(
    async (
      url: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
      } = {},
    ) => {
      const call = {
        url,
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body: init.body ?? '',
      };
      calls.push(call);
      if (state.mode === 'offline') {
        throw new TypeError('Failed to fetch');
      }
      if (call.method === 'GET') {
        const marked = /[?]marked=([0-9]+)/.exec(url)?.[1];
        return {
          status: 200,
          ok: true,
          redirected: false,
          text: async () => `<!doctype html><body>${page(marked)}</body>`,
        };
      }
      if (state.mode === 'redirected') {
        // Signed out: the POST was sent on to the sign-in page.
        return { status: 200, ok: true, redirected: true };
      }
      if (state.mode !== 'ok') {
        return { status: state.mode, ok: false, redirected: false };
      }
      const sent = new URLSearchParams(call.body);
      const memberId = sent.get('memberId') ?? '';
      const answer = sent.get('answer') ?? '';
      if (state.refuses[memberId]) {
        return {
          status: state.refuses[memberId],
          ok: false,
          redirected: false,
        };
      }
      if (call.headers['X-CSRF-Token'] !== state.token) {
        return { status: 403, ok: false, redirected: false };
      }
      if (answer === '') {
        marks.delete(memberId);
      } else {
        marks.set(memberId, {
          eventId: '900',
          memberId,
          answer: answer as CheckinAnswer,
          markedBy: HOST_ID,
          markedAt: END,
        });
      }
      return { status: 204, ok: true, redirected: false };
    },
  );
  return { marks, state, calls, fetch, page };
}

type Server = ReturnType<typeof server>;

function open(
  srv: Server,
  options: {
    stored?: string;
    storageThrows?: boolean;
    offlineFlag?: boolean;
  } = {},
) {
  const win = windowOf(srv.page());
  windows.push(win);
  win.fetch = srv.fetch;
  if (options.stored !== undefined) {
    win.localStorage.setItem(KEY, options.stored);
  }
  if (options.storageThrows) {
    Object.defineProperty(win, 'localStorage', {
      get() {
        throw new Error('blocked');
      },
    });
  }
  if (options.offlineFlag) {
    Object.defineProperty(win.navigator, 'onLine', { value: false });
  }
  // The retry timer, held so a test can fire it, with how long it was set for.
  const timers: (() => void)[] = [];
  const waits: number[] = [];
  win.setTimeout = (fn: () => void, ms?: number) => {
    waits.push(ms ?? 0);
    return timers.push(fn);
  };
  win.clearTimeout = (id: number) => {
    if (id > 0) {
      timers[id - 1] = () => undefined;
    }
  };
  win.eval(CHECKIN_SCRIPT.value);
  const doc = win.document;
  const q = (selector: string) => doc.querySelector(selector);
  const row = (id: string) =>
    doc.getElementById(`p-${id}`)?.parentElement ?? null;
  const press = (id: string, answer: string) => {
    const button = q(`form[data-ci-member="${id}"] button[value="${answer}"]`);
    if (!button) {
      throw new Error(`no ${answer} button for ${id}`);
    }
    // As a keyboard or mouse press leaves it: focused.
    button.focus();
    button.click();
  };
  const settle = async () => {
    for (let i = 0; i < 12; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  const stored = () =>
    (
      JSON.parse(win.localStorage.getItem(KEY) ?? '{"q":[]}') as {
        q: { m: string; a: string; t: number }[];
      }
    ).q;
  const words = (el: El | null) =>
    (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    win,
    doc,
    q,
    row,
    press,
    settle,
    stored,
    words,
    fireTimers: () => timers.splice(0).forEach((fn) => fn()),
    waits,
    notice: () => q('[data-ci-offline]'),
    posts: () => srv.calls.filter((c) => c.method === 'POST'),
  };
}

describe('CHECKIN_SCRIPT with a signal', () => {
  it('saves a mark in place: one POST with the token from the page, then the list as the server holds it', async () => {
    const srv = server();
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    expect(p.posts()).toEqual([
      {
        url: MARK_URL,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'X-CSRF-Token': 'tok-1',
        },
        body: expect.stringMatching(
          new RegExp(
            `^memberId=${BAO}&answer=here&t=[0-9]+&now=[0-9]+&s=[0-9]+$`,
          ),
        ) as string,
      },
    ]);
    // When it was made, and the phone's clock as it was sent: never before.
    const sent = new URLSearchParams(p.posts()[0].body);
    expect(Number(sent.get('now'))).toBeGreaterThanOrEqual(
      Number(sent.get('t')),
    );
    expect(Math.abs(Date.now() - Number(sent.get('t')))).toBeLessThan(60_000);
    expect(srv.marks.get(BAO)?.answer).toBe('here');
    // The row is now the server's: the answer and a Change link, no buttons.
    expect(p.row(BAO)?.querySelector('button[name=answer]')).toBeNull();
    expect(p.row(BAO)?.querySelector('form')?.parentElement).toBe(
      p.row(BAO)?.querySelector('[data-ci-confirm]'),
    );
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
    expect(p.words(p.q('.ci-status'))).toContain('1 of 12 marked');
    expect(p.words(p.q('[data-ci-confirm]'))).toContain(
      'Sample Bao is marked here.',
    );
    expect(p.stored()).toEqual([]);
    expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
    expect(p.notice()?.hidden).toBe(true);
    // Focus is not lost with the buttons: it lands on Change.
    expect(p.doc.activeElement?.getAttribute('data-ci-change')).toBe(BAO);
  });

  it('the photo answers and Undo go the same way', async () => {
    const srv = server();
    const p = open(srv);
    p.press(ANA, 'matched');
    await p.settle();
    expect(srv.marks.get(ANA)?.answer).toBe('matched');
    const undo = p.q('[data-ci-confirm] button');
    expect(undo?.getAttribute('aria-label')).toBe(
      'Undo the mark for Sample Ana',
    );
    undo?.click();
    await p.settle();
    expect(plain(p.posts()[1].body)).toBe(`memberId=${ANA}&answer=`);
    expect(srv.marks.has(ANA)).toBe(false);
    expect(p.q('[data-ci-confirm]')).toBeNull();
    expect(p.row(ANA)?.querySelector('button[value="matched"]')).not.toBeNull();
  });

  it('keeps photos that are already loaded instead of fetching them again', async () => {
    const srv = server();
    const p = open(srv);
    const before = p.row(DAO)?.querySelector('img');
    Object.defineProperty(before, 'complete', { value: true });
    Object.defineProperty(before, 'naturalWidth', { value: 48 });
    p.press(BAO, 'here');
    await p.settle();
    expect(p.row(DAO)?.querySelector('img')).toBe(before);
  });

  it('leaves Finish, the quiet notes and Change alone', async () => {
    const srv = server(ALL_MARKS, { now: new Date(END.getTime() + HOUR) });
    const p = open(srv);
    // jsdom does not navigate; a form the script left alone just submits.
    p.q('form[action$="/finish"] button')?.click();
    p.q('.ci-extra form button')?.click();
    await p.settle();
    expect(srv.fetch).not.toHaveBeenCalled();
  });
});

describe('CHECKIN_SCRIPT with no signal', () => {
  it('keeps the mark on the phone and says so', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'no-show');
    await p.settle();
    // Kept: the member id, the answer and when. No name, no token.
    const kept = p.stored();
    expect(kept).toHaveLength(1);
    expect(Object.keys(kept[0]).sort()).toEqual(['a', 'm', 's', 't']);
    expect(kept[0]).toMatchObject({ m: BAO, a: 'no-show' });
    expect(p.win.localStorage.getItem(KEY)).not.toMatch(/tok-1|Sample/);
    // Said: on the row, in the count and in the notice.
    expect(p.words(p.row(BAO))).toContain('Not saved yet');
    expect(
      p
        .row(BAO)
        ?.querySelector('button[value="no-show"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(p.words(p.q('[data-ci-unsaved]'))).toBe('1 not saved');
    expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
    expect(p.notice()?.hidden).toBe(false);
    expect(p.notice()?.getAttribute('role')).toBe('alert');
    expect(p.words(p.notice())).toBe(
      '1 mark is not saved yet. There is no signal. Keep going: they are kept on this phone and sent when the signal is back. Try again',
    );
  });

  it('a second answer for the same person replaces the first; another person is added', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'no-show');
    p.press(BAO, 'here');
    p.press(DAO, 'here');
    await p.settle();
    expect(p.stored().map((e) => [e.m, e.a])).toEqual([
      [BAO, 'here'],
      [DAO, 'here'],
    ]);
    expect(p.words(p.notice())).toContain('2 marks are not saved yet.');
  });

  it('sends them when the signal is back: on the online event, on Try again and on the timer', async () => {
    for (const how of ['online', 'retry', 'timer'] as const) {
      const srv = server();
      srv.state.mode = 'offline';
      const p = open(srv);
      p.press(BAO, 'no-show');
      p.press(DAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(srv.marks.size).toBe(0);
      srv.state.mode = 'ok';
      if (how === 'online') {
        p.win.dispatchEvent(new p.win.Event('online'));
      } else if (how === 'retry') {
        p.q('[data-ci-retry]')?.click();
      } else {
        p.fireTimers();
      }
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect([...srv.marks.entries()].map(([id, m]) => [id, m.answer])).toEqual(
        [
          [BAO, 'no-show'],
          [DAO, 'here'],
        ],
      );
      expect(p.stored()).toEqual([]);
      expect(p.notice()?.hidden).toBe(true);
      expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
      expect(p.words(p.q('.ci-status'))).toContain('2 of 12 marked');
      expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('No-show');
    }
  });

  it('the marks survive a reload and are sent from the new page', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const first = open(srv);
    first.press(BAO, 'no-show');
    first.press(ANA, 'matched');
    await first.settle();
    const kept = first.win.localStorage.getItem(KEY) ?? '';
    expect((JSON.parse(kept) as { q: unknown[] }).q).toHaveLength(2);
    // Kept with the page's marker for this sign-in, and nothing that names anyone.
    expect((JSON.parse(kept) as { w: string }).w).toBe(WHO);

    // Reloaded while still offline: the page shows them as not saved.
    const second = open(srv, { stored: kept, offlineFlag: true });
    await second.settle();
    expect(second.words(second.row(BAO))).toContain('Not saved yet');
    expect(second.words(second.notice())).toContain(
      '2 marks are not saved yet. There is no signal.',
    );

    // Reloaded with a signal (and a new token on the page): sent at once.
    srv.state.mode = 'ok';
    srv.state.token = 'tok-2';
    const third = open(srv, { stored: kept });
    await third.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(srv.marks.get(ANA)?.answer).toBe('matched');
    expect(
      third
        .posts()
        .slice(-2)
        .map((c) => c.headers['X-CSRF-Token']),
    ).toEqual(['tok-2', 'tok-2']);
    expect(third.stored()).toEqual([]);
    expect(third.notice()?.hidden).toBe(true);
  });

  it('does not promise the phone keeps them when storage is blocked', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv, { storageThrows: true });
    p.press(BAO, 'here');
    await p.settle();
    const said = p.words(p.notice());
    expect(said).toContain('1 mark is not saved yet. There is no signal.');
    expect(said).toContain(
      'Keep this page open: they are sent when the signal is back.',
    );
    expect(said).not.toContain('kept on this phone');
    // Still retried from memory.
    srv.state.mode = 'ok';
    p.win.dispatchEvent(new p.win.Event('online'));
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('here');
    expect(p.notice()?.hidden).toBe(true);
  });

  it('ignores anything in storage that is not a mark', async () => {
    const srv = server();
    const p = open(srv, {
      stored: queue([
        { m: '<img>', a: 'here', t: 1 },
        { m: BAO, a: 'forgiven', t: 1 },
        { m: BAO, a: 'here' },
        { m: BAO, a: 'here', t: '5' },
        'x',
        null,
        { m: DAO, a: 'here', t: 1 },
      ]),
    });
    await p.settle();
    expect(p.posts().map((c) => plain(c.body))).toEqual([
      `memberId=${DAO}&answer=here`,
    ]);
    // The time a kept mark was made is what is sent as t.
    expect(new URLSearchParams(p.posts()[0].body).get('t')).toBe('1');
    const junk = open(server(), { stored: '{not json' });
    await junk.settle();
    expect(junk.posts()).toEqual([]);
  });
});

describe('CHECKIN_SCRIPT when the site does not take a mark', () => {
  it('a refused mark (400, 404, 409) is dropped and the host is told to check the list', async () => {
    for (const status of [400, 404, 409]) {
      const srv = server();
      srv.state.mode = status;
      const p = open(srv);
      p.press(BAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.stored()).toEqual([]);
      expect(p.words(p.notice())).toBe(
        'One mark was not saved. The list below shows what is saved. Mark again if something is missing. Try again',
      );
      expect(p.notice()?.hidden).toBe(false);
      expect(p.q('[data-ci-retry]')?.hidden).toBe(true);
      // The row is the server's again: still to be marked.
      expect(p.row(BAO)?.querySelector('button[value="here"]')).not.toBeNull();
      expect(p.words(p.row(BAO))).not.toContain('Not saved yet');
    }
  });

  it('anything else (429, 500, 503) keeps the mark and says the site did not take it', async () => {
    for (const status of [429, 500, 503]) {
      const srv = server();
      srv.state.mode = status;
      const p = open(srv);
      p.press(BAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.stored().map((e) => [e.m, e.a])).toEqual([[BAO, 'here']]);
      expect(p.words(p.notice())).toContain(
        '1 mark is not saved yet. The site did not take them. Keep going: they are kept on this phone',
      );
      srv.state.mode = 'ok';
      p.fireTimers();
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(srv.marks.get(BAO)?.answer).toBe('here');
      expect(p.stored()).toEqual([]);
    }
  });

  it('backs off when the site keeps refusing: 5 s, 15 s, then 60 s, and starts over after a save', async () => {
    for (const status of [429, 503]) {
      const srv = server();
      srv.state.mode = status;
      const p = open(srv);
      p.press(BAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      for (let i = 0; i < 4; i += 1) {
        p.fireTimers();
        // eslint-disable-next-line no-await-in-loop
        await p.settle();
      }
      expect(p.waits).toEqual([5000, 15000, 60000, 60000, 60000]);
      expect(p.posts()).toHaveLength(5);
      // It went through: the next trouble starts at 5 s again.
      srv.state.mode = 'ok';
      p.fireTimers();
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(srv.marks.get(BAO)?.answer).toBe('here');
      srv.state.mode = status;
      p.press(DAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.waits.slice(-1)).toEqual([5000]);
    }
  });

  it('one mark the site cannot take yet does not hold up the others', async () => {
    const srv = server();
    srv.state.refuses = { [ANA]: 503 };
    const p = open(srv);
    p.press(ANA, 'matched');
    p.press(BAO, 'here');
    p.press(DAO, 'no-show');
    await p.settle();
    p.fireTimers();
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('here');
    expect(srv.marks.get(DAO)?.answer).toBe('no-show');
    // The list shows what was saved, and Ana still waits.
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
    expect(p.stored().map((e) => e.m)).toEqual([ANA]);
    expect(p.words(p.row(ANA))).toContain('Not saved yet');
    expect(p.words(p.notice())).toContain('1 mark is not saved yet.');
    srv.state.refuses = {};
    p.fireTimers();
    await p.settle();
    expect(srv.marks.get(ANA)?.answer).toBe('matched');
    expect(p.notice()?.hidden).toBe(true);
  });

  it('with no signal it keeps trying every 5 s', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    p.fireTimers();
    await p.settle();
    p.fireTimers();
    await p.settle();
    expect(p.waits).toEqual([5000, 5000, 5000]);
  });

  it('signed out (403, 401 or sent to sign-in): stops trying and says "Sign in again"', async () => {
    for (const mode of [403, 401, 'redirected'] as const) {
      const srv = server();
      srv.state.mode = mode;
      const p = open(srv);
      p.press(BAO, 'here');
      p.press(DAO, 'no-show');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      // One try, no timer, and nothing more on the online event.
      expect(p.posts()).toHaveLength(1);
      expect(p.waits).toEqual([]);
      p.win.dispatchEvent(new p.win.Event('online'));
      p.fireTimers();
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.posts()).toHaveLength(1);
      expect(p.notice()?.hidden).toBe(false);
      expect(p.words(p.notice())).toBe(
        'Sign in again. You are signed out, so 2 marks were not saved. ' +
          'After you sign in, check the list and mark again what is missing. ' +
          'Sign in again Try again',
      );
      expect(p.q('[data-ci-retry]')?.hidden).toBe(true);
      const link = p.notice()?.querySelector('a');
      expect(link?.getAttribute('href')).toBe('/host/events/900/checkin');
      // Nothing was saved, and the rows still say so.
      expect(srv.marks.size).toBe(0);
      expect(p.words(p.row(BAO))).toContain('Not saved yet');
    }
  });
});

describe("CHECKIN_SCRIPT and the order of one host's marks", () => {
  const numbers = (body: string) => {
    const sent = new URLSearchParams(body);
    return { t: Number(sent.get('t')), s: Number(sent.get('s')) };
  };

  it('a mark sent again keeps its number; a later answer always has a higher one, whatever the clock does', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.mode = 'offline';
    p.press(BAO, 'no-show');
    await p.settle();
    p.fireTimers();
    await p.settle();
    const [first, again] = p.posts().map((c) => numbers(c.body));
    expect(again).toEqual(first);
    // The phone's clock is set back an hour.
    p.win.eval('var n=Date.now;Date.now=function(){return n()-3600000}');
    srv.state.mode = 'ok';
    p.press(BAO, 'here');
    await p.settle();
    const last = numbers(p.posts().slice(-1)[0].body);
    expect(last.s).toBeGreaterThan(first.s);
    // When it was made stays the clock's own time.
    expect(last.t).toBeLessThan(first.t);
    expect(srv.marks.get(BAO)?.answer).toBe('here');
    // The next page, or another tab, goes on from there.
    const kept = p.win.localStorage.getItem('host-checkin-seq') ?? '';
    expect(Number(kept)).toBe(last.s);
  });

  it('two answers in the same millisecond, and with storage blocked', async () => {
    const srv = server();
    const p = open(srv, { storageThrows: true });
    p.win.eval('Date.now=function(){return 1800000000000}');
    p.press(BAO, 'no-show');
    p.press(BAO, 'here');
    await p.settle();
    const [a, b] = p.posts().map((c) => numbers(c.body));
    expect(b.s).toBeGreaterThan(a.s);
  });
});

describe('CHECKIN_SCRIPT and whose marks are kept on the phone', () => {
  const kept = [
    { m: BAO, a: 'no-show', t: 1 },
    { m: DAO, a: 'here', t: 2 },
  ];

  it("another sign-in's marks are never sent: they are dropped and the host is told", async () => {
    for (const stored of [
      queue(kept, 'who-someone-else'),
      // The shape kept before there was a marker.
      JSON.stringify(kept),
      JSON.stringify({ q: kept }),
    ]) {
      const srv = server();
      const p = open(srv, { stored });
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.posts()).toEqual([]);
      expect(srv.marks.size).toBe(0);
      expect(p.win.localStorage.getItem(KEY)).toBeNull();
      expect(p.words(p.notice())).toBe(
        '2 marks were not saved. The list below shows what is saved. Mark again if something is missing. Try again',
      );
      expect(p.words(p.row(BAO))).not.toContain('Not saved yet');
    }
  });

  it('the same sign-in keeps its marks across a reload', async () => {
    const srv = server();
    const p = open(srv, { stored: queue(kept) });
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(srv.marks.get(DAO)?.answer).toBe('here');
  });

  it('a page with no marker keeps nothing from before', async () => {
    const srv = server();
    srv.state.who = '';
    const p = open(srv, { stored: queue(kept, '') });
    await p.settle();
    expect(p.posts()).toEqual([]);
    expect(p.win.localStorage.getItem(KEY)).toBeNull();
  });

  it('what is kept names nobody: a marker, member ids, answers and times', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    const text = p.win.localStorage.getItem(KEY) ?? '';
    expect(text).not.toMatch(/Sample|tok-1|4242/);
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['q', 'w']);
  });

  it('signing out from the page empties every check-in queue on the phone, and nothing else', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    p.win.localStorage.setItem('host-checkin-901', queue(kept));
    p.win.localStorage.setItem('something-else', 'kept');
    const form = p.doc.createElement('form');
    form.setAttribute('method', 'post');
    form.setAttribute('action', '/host/logout');
    p.doc.body.appendChild(form);
    const submit = new p.win.Event('submit', {
      bubbles: true,
      cancelable: true,
    });
    form.dispatchEvent(submit);
    expect(p.win.localStorage.getItem(KEY)).toBeNull();
    expect(p.win.localStorage.getItem('host-checkin-901')).toBeNull();
    expect(p.win.localStorage.getItem('something-else')).toBe('kept');
    // The sign-out itself is left to the browser.
    expect(submit.defaultPrevented).toBe(false);
  });
});

describe('CHECKIN_SCRIPT where it cannot run', () => {
  it('does nothing without fetch, so the forms post as plain forms', async () => {
    const srv = server();
    const win = windowOf(srv.page());
    windows.push(win);
    win.fetch = undefined;
    win.eval(CHECKIN_SCRIPT.value);
    win.document
      .querySelector(`form[data-ci-member="${BAO}"] button[value="here"]`)
      ?.click();
    expect(win.localStorage.getItem(KEY)).toBeNull();
  });

  it('does nothing on the closed and not-open-yet pages', () => {
    const srv = server([], { now: new Date(END.getTime() + 8 * 24 * HOUR) });
    const p = open(srv);
    expect(p.q('[data-ci-root]')).toBeNull();
    expect(srv.fetch).not.toHaveBeenCalled();
  });

  it('is one line, with nothing that could end its script element', () => {
    expect(CHECKIN_SCRIPT.value).not.toMatch(/\n|<\/|<!--/);
    expect(markOf('Bao', 'here').memberId).toBe(BAO);
  });
});
