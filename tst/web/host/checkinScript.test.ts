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
import {
  CheckinPageContext,
  TOLD_LATER,
  TOLD_WORDS,
  checkinBody,
} from '../../../src/web/host/checkinPage.js';
import { CHECKIN_SCRIPT } from '../../../src/web/host/hostScripts.js';
import { El, Win, windowOf } from './checkinDom.js';
import {
  ALL_MARKS,
  COHOST_ID,
  END,
  HOST_ID,
  HOUR,
  PEOPLE,
  START,
  idOf,
  markOf,
  sampleEvent,
  sampleView,
} from './checkinFakes.js';

const KEY = 'host-checkin-900-who-1';
const NOTE = 'host-checkin-900-note-who-1';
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
  body.replace(/(&seen=[a-z-]*)?&t=[0-9]+&now=[0-9]+&s=[0-9]+$/, '');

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
  /** Someone else than the host. */
  viewer: Partial<CheckinPageContext> = {},
) {
  const marks = new Map(seed.map((m) => [m.memberId, m]));
  const state = {
    /** 'offline' rejects; a number answers that status to a mark. */
    mode: 'ok' as 'ok' | 'offline' | 'redirected' | number,
    /** Answers this status to a mark for one person only. */
    refuses: {} as Record<string, number>,
    /** What the site says of a "not sure" it refuses as a mark. */
    told: '' as '' | 'yes' | 'later',
    token: 'tok-1',
    who: WHO,
    /** What a GET of the list answers: as `mode`, but for the list alone. */
    list: 'ok' as 'ok' | 'offline' | 'redirected' | number,
    /** Holds the answers to a GET or a POST until a test lets them go. */
    hold: [] as string[],
  };
  const held: (() => void)[] = [];
  /** Lets the n-th answer still held go (the first by default). */
  const release = (n = 0) => held.splice(n, 1)[0]?.();
  const wait = async (method: string) => {
    if (state.hold.includes(method)) {
      await new Promise<void>((resolve) => {
        held.push(resolve);
      });
    }
  };
  const calls: Call[] = [];
  const page = (marked?: string, url = '') =>
    checkinBody(sampleView({ ...over, marks: [...marks.values()] }), {
      csrfToken: state.token,
      viewerId: HOST_ID,
      via: 'host',
      marked,
      queueMarker: state.who,
      change: /[?&]change=([0-9]+)/.exec(url)?.[1],
      edit: /[?&]edit=1/.test(url),
      note: /[?&]note=([0-9]+)/.exec(url)?.[1],
      noted: /[?&]noted=(1|added|not-added)/.test(url)
        ? 'sent'
        : /[?&]noted=add-failed/.test(url)
          ? 'add-failed'
          : undefined,
      ...viewer,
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
        const marked = /[?&]marked=([0-9]+)/.exec(url)?.[1];
        const { list } = state;
        // What the list holds as it is asked for, however late it arrives.
        const text = `<!doctype html><body>${page(marked, url)}</body>`;
        await wait('GET');
        if (list === 'offline') {
          throw new TypeError('Failed to fetch');
        }
        if (list !== 'ok') {
          return {
            status: list === 'redirected' ? 200 : list,
            ok: list === 'redirected',
            redirected: list === 'redirected',
            text: async () => '',
          };
        }
        return {
          status: 200,
          ok: true,
          redirected: false,
          text: async () => text,
        };
      }
      if (state.mode === 'redirected') {
        // Signed out: the POST was sent on to the sign-in page.
        return { status: 200, ok: true, redirected: true };
      }
      if (state.mode !== 'ok') {
        return { status: state.mode, ok: false, redirected: false };
      }
      await wait('POST');
      const sent = new URLSearchParams(call.body);
      const memberId = sent.get('memberId') ?? '';
      const answer = sent.get('answer') ?? '';
      if (state.refuses[memberId]) {
        return {
          status: state.refuses[memberId],
          ok: false,
          redirected: false,
          headers: {
            get: (name: string) => {
              const says = name === 'X-Checkin-Told' && answer === 'not-sure';
              return says ? state.told || null : null;
            },
          },
        };
      }
      if (call.headers['X-CSRF-Token'] !== state.token) {
        return { status: 403, ok: false, redirected: false };
      }
      // As the store: somebody else's answer the page did not show stands.
      const stands = marks.get(memberId);
      if (
        sent.has('seen') &&
        stands !== undefined &&
        stands.markedBy !== HOST_ID &&
        stands.answer !== sent.get('seen') &&
        stands.answer !== answer
      ) {
        return { status: 409, ok: false, redirected: false };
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
  return { marks, state, calls, fetch, page, release };
}

type Server = ReturnType<typeof server>;

function open(
  srv: Server,
  options: {
    stored?: string;
    storageThrows?: boolean;
    offlineFlag?: boolean;
    /** The page's own query, as "?noted=1". */
    query?: string;
    /** Other things kept on this phone. */
    others?: Record<string, string>;
    /** What this tab kept from the page before. */
    tab?: Record<string, string>;
  } = {},
) {
  const url = `https://site.test/host/events/900/checkin${options.query ?? ''}`;
  const win = windowOf(
    srv.page(/[?&]marked=([0-9]+)/.exec(url)?.[1], url),
    url,
  );
  windows.push(win);
  win.fetch = srv.fetch;
  Object.entries(options.others ?? {}).forEach(([name, value]) =>
    win.localStorage.setItem(name, value),
  );
  Object.entries(options.tab ?? {}).forEach(([name, value]) =>
    win.sessionStorage.setItem(name, value),
  );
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
  // The time limit on a request is held apart from it.
  // So are the short waits (two seconds at most) of a button that has just
  // appeared.
  type Kind = 'retry' | 'limit' | 'hold';
  const timers = new Map<number, { fn: () => void; kind: Kind }>();
  const waits: number[] = [];
  const holds: number[] = [];
  let made = 0;
  win.setTimeout = (fn: () => void, ms?: number) => {
    made += 1;
    const kind: Kind =
      ms === 10_000 ? 'limit' : ms && ms <= 2_000 ? 'hold' : 'retry';
    timers.set(made, { fn, kind });
    if (kind === 'retry') {
      waits.push(ms ?? 0);
    } else if (kind === 'hold') {
      holds.push(ms ?? 0);
    }
    return made;
  };
  win.clearTimeout = (id: number) => timers.delete(id);
  const fire = (kind: Kind) =>
    [...timers].forEach(([id, timer]) => {
      if (timer.kind === kind && timers.delete(id)) {
        timer.fn();
      }
    });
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
    fireTimers: () => fire('retry'),
    /** Buttons that had just appeared work now. */
    ready: () => fire('hold'),
    holds,
    /** The phone's clock moves on. */
    pass: (ms: number) =>
      win.eval(
        `(function(){var n=Date.now;Date.now=function(){return n()+${ms}}})()`,
      ),
    /** What the next page in this tab finds. */
    kept: () => {
      const tab: Record<string, string> = {};
      for (const name of ['host-checkin-900-changed', NOTE]) {
        const value = win.sessionStorage.getItem(name);
        if (value !== null) {
          tab[name] = value;
        }
      }
      return { stored: win.localStorage.getItem(KEY) ?? undefined, tab };
    },
    /** Ten seconds pass for every request still under way. */
    fireLimits: () => fire('limit'),
    gets: () => srv.calls.filter((c) => c.method === 'GET'),
    say: (type: string, over: Record<string, unknown> = {}) =>
      win.dispatchEvent(Object.assign(new win.Event(type), over)),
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
            `^memberId=${BAO}&answer=here&seen=&t=[0-9]+&now=[0-9]+&s=[0-9]+$`,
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
    p.ready();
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
    // Kept: the member id, the answer, the one it replaces and when. No
    // name, no token.
    const kept = p.stored();
    expect(kept).toHaveLength(1);
    expect(Object.keys(kept[0]).sort()).toEqual(['a', 'b', 'm', 's', 't']);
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
      '1 mark is not saved yet. There is no signal. Keep going: they are kept on this phone and sent when the signal is back. Try again OK',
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
        'One mark was not saved. Not saved: Sample Bao. Check the list, and mark again if something is missing. Try again OK',
      );
      expect(p.notice()?.hidden).toBe(false);
      expect(p.q('[data-ci-retry]')?.hidden).toBe(true);
      // The row is the server's again: still to be marked.
      expect(p.row(BAO)?.querySelector('button[value="here"]')).not.toBeNull();
      expect(p.words(p.row(BAO))).not.toContain('Not saved yet');
      expect(p.words(p.row(BAO))).toContain(
        'Your answer was not saved. This is what is saved now.',
      );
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
          'Sign in again Try again OK',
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
      // Only how many, for the host to be told on the next page too.
      expect(JSON.parse(p.win.localStorage.getItem(KEY) ?? '')).toEqual({
        w: WHO,
        q: [],
        d: 2,
      });
      expect(p.words(p.notice())).toBe(
        '2 marks were not saved. They were made before the last sign-in on this phone. ' +
          'Check the list, and mark again if something is missing. Try again OK',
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

  it('does nothing on the closed and not-open-yet pages, with nothing kept', () => {
    for (const at of [
      END.getTime() + 8 * 24 * HOUR,
      START.getTime() - 26 * HOUR,
    ]) {
      const srv = server([], { now: new Date(at) });
      const p = open(srv);
      expect(
        p.q('[data-ci-offline]:not([hidden]), [data-ci-told]:not([hidden])'),
      ).toBeNull();
      expect(srv.fetch).not.toHaveBeenCalled();
    }
  });

  it('is one line, with nothing that could end its script element', () => {
    expect(CHECKIN_SCRIPT.value).not.toMatch(/\n|<\/|<!--/);
    expect(markOf('Bao', 'here').memberId).toBe(BAO);
  });
});

const cohosts = (name: 'Bao' | 'Dao', answer: CheckinAnswer) =>
  markOf(name, answer, COHOST_ID);

describe('CHECKIN_SCRIPT and a list that arrives late', () => {
  it('a list asked for before a mark was saved is never drawn after it', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.hold = ['GET'];
    // Asked for while nobody was marked.
    p.say('focus');
    await p.settle();
    p.press(BAO, 'here');
    await p.settle();
    expect(p.gets()).toHaveLength(2);
    // The newer one arrives first, then the older one.
    srv.release(1);
    await p.settle();
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
    srv.release(0);
    await p.settle();
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
    expect(p.words(p.q('.ci-status'))).toContain('1 of 12 marked');
  });

  it('nor drawn while a newer one is on its way, which there always is', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.hold = ['GET'];
    p.say('focus');
    await p.settle();
    p.press(BAO, 'here');
    p.press(DAO, 'here');
    await p.settle();
    srv.release(0);
    await p.settle();
    // Neither the old list nor "Saved".
    expect(p.words(p.q('.ci-status'))).toContain('0 of 12 marked');
    expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
    expect(p.gets()).toHaveLength(2);
    srv.release(0);
    await p.settle();
    expect(p.words(p.q('.ci-status'))).toContain('2 of 12 marked');
    expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
  });

  it('a mark saved between two others makes the list asked for before it too old', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.hold = ['GET', 'POST'];
    p.press(BAO, 'here');
    p.press(DAO, 'here');
    p.say('focus');
    await p.settle();
    // Held: Bao's POST, then the list. Bao is saved; Dao's POST is next.
    srv.release(0);
    await p.settle();
    srv.release(0);
    await p.settle();
    expect(srv.marks.has(BAO)).toBe(true);
    // The list from before Bao's save is not drawn: his row still shows
    // the answer that was pressed.
    expect(
      p
        .row(BAO)
        ?.querySelector('button[value="here"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    srv.state.hold = [];
    srv.release(0);
    await p.settle();
    expect(p.words(p.q('.ci-status'))).toContain('2 of 12 marked');
  });
});

describe('CHECKIN_SCRIPT when the list cannot be refreshed', () => {
  it('after a save: no "Saved" beside the old list, it says so, and tries again by itself, online and on Try again OK', async () => {
    for (const how of ['timer', 'online', 'retry'] as const) {
      for (const list of ['offline', 500] as const) {
        const srv = server();
        srv.state.list = list;
        const p = open(srv);
        p.press(BAO, 'here');
        // eslint-disable-next-line no-await-in-loop
        await p.settle();
        expect(srv.marks.get(BAO)?.answer).toBe('here');
        expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
        expect(p.words(p.q('[data-ci-unsaved]'))).toBe('List not up to date');
        expect(p.notice()?.hidden).toBe(false);
        expect(p.words(p.notice())).toBe(
          'The list could not be refreshed. The list below may be old. This page keeps trying. Try again OK',
        );
        expect(p.q('[data-ci-retry]')?.hidden).toBe(false);
        expect(p.waits).toEqual([5000]);
        srv.state.list = 'ok';
        if (how === 'timer') {
          p.fireTimers();
        } else if (how === 'online') {
          p.say('online');
        } else {
          p.q('[data-ci-retry]')?.click();
        }
        // eslint-disable-next-line no-await-in-loop
        await p.settle();
        expect(p.posts()).toHaveLength(1);
        expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
        expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
        expect(p.notice()?.hidden).toBe(true);
      }
    }
  });

  it('a list that never answers is given up after ten seconds', async () => {
    const srv = server();
    srv.state.hold = ['GET'];
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    p.fireLimits();
    await p.settle();
    expect(p.words(p.notice())).toContain('The list could not be refreshed.');
  });

  it('signed out: "Sign in again", and no more tries', async () => {
    const srv = server();
    srv.state.list = 'redirected';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).toBe(
      'Sign in again. You are signed out, so the list below may be old. Sign in again Try again OK',
    );
    expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
    expect(p.waits).toEqual([]);
  });
});

describe('CHECKIN_SCRIPT and answers the host has not seen', () => {
  it('asks for the list again when the page is in front again', async () => {
    const srv = server();
    const p = open(srv);
    for (const [target, type] of [
      [p.win, 'focus'],
      [p.doc, 'visibilitychange'],
    ] as const) {
      const before = p.gets().length;
      srv.marks.set(BAO, cohosts('Bao', type === 'focus' ? 'here' : 'no-show'));
      target.dispatchEvent(new p.win.Event(type));
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.gets()).toHaveLength(before + 1);
      expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe(
        type === 'focus' ? 'Here' : 'No-show',
      );
    }
    // Both at once are one request; a page going away asks for nothing.
    const before = p.gets().length;
    p.say('focus');
    p.doc.dispatchEvent(new p.win.Event('visibilitychange'));
    await p.settle();
    expect(p.gets()).toHaveLength(before + 1);
    Object.defineProperty(p.doc, 'visibilityState', { value: 'hidden' });
    p.doc.dispatchEvent(new p.win.Event('visibilitychange'));
    await p.settle();
    expect(p.gets()).toHaveLength(before + 1);
  });

  it('a page left open: the mark says what the page showed, is refused, and the row shows what is stored', async () => {
    const srv = server();
    const p = open(srv);
    srv.marks.set(BAO, cohosts('Bao', 'no-show'));
    p.press(BAO, 'here');
    await p.settle();
    expect(new URLSearchParams(p.posts()[0].body).get('seen')).toBe('');
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('No-show');
    expect(p.words(p.row(BAO))).toContain(
      'Your answer was not saved. This is what is saved now.',
    );
    // Not confirmed as if this host had pressed it, with an Undo.
    expect(p.q('[data-ci-confirm]')).toBeNull();
    expect(p.words(p.notice())).toContain('One mark was not saved.');
  });

  it('Undo says which answer it takes away', async () => {
    const srv = server();
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    srv.marks.set(BAO, cohosts('Bao', 'no-show'));
    p.ready();
    p.q('[data-ci-confirm] button')?.click();
    await p.settle();
    const undo = new URLSearchParams(p.posts()[1].body);
    expect([undo.get('answer'), undo.get('seen')]).toEqual(['', 'here']);
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('No-show');
  });

  it('a mark kept through a reload still says what the page showed then', async () => {
    const srv = server([cohosts('Bao', 'no-show')]);
    const p = open(srv, {
      stored: queue([{ m: BAO, a: 'here', b: '', t: Date.now(), s: 1 }]),
    });
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(p.words(p.row(BAO))).toContain('Your answer was not saved.');
  });

  it('Back in the browser (a kept page) always asks again, even with a request under way', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.hold = ['GET'];
    p.say('focus');
    p.say('pageshow', { persisted: true });
    await p.settle();
    expect(p.gets()).toHaveLength(2);
    // An ordinary first showing does not.
    p.say('pageshow', { persisted: false });
    await p.settle();
    expect(p.gets()).toHaveLength(2);
  });
});

describe('CHECKIN_SCRIPT keeps the page still', () => {
  /** Rows are 100 high; the box at the top pushes them down by 80. */
  const lay = (p: ReturnType<typeof open>, scrolled: { by: number }) => {
    const rows = () =>
      [...p.doc.querySelectorAll('.ci-target')].map((t) => t.parentElement);
    const proto = Object.getPrototypeOf(
      Object.getPrototypeOf(p.doc.body),
    ) as El;
    proto.getBoundingClientRect = function rect(this: El) {
      const push = p.notice()?.hidden === false ? 80 : 0;
      const top = rows().indexOf(this) * 100 + push - scrolled.by;
      return { top, bottom: top + 100 };
    };
    p.win.scrollBy = (_x: number, y: number) => {
      scrolled.by += y;
    };
  };

  it('the marked row stays where it is when something above it changes height', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    const scrolled = { by: 200 };
    lay(p, scrolled);
    const top = () => p.row(DAO)?.getBoundingClientRect().top;
    const before = top();
    p.press(DAO, 'here');
    await p.settle();
    // The notice came in above; the row did not move.
    expect(p.notice()?.hidden).toBe(false);
    expect(scrolled.by).toBe(280);
    expect(top()).toBe(before);
    srv.state.mode = 'ok';
    p.say('online');
    await p.settle();
    expect(p.notice()?.hidden).toBe(true);
    expect(top()).toBe(before);
  });

  it('focus moves to Change without scrolling to it', async () => {
    const srv = server();
    const p = open(srv);
    const asked: unknown[] = [];
    // HTMLElement's own focus, which every element here inherits.
    const proto = Object.getPrototypeOf(
      Object.getPrototypeOf(p.doc.body),
    ) as El;
    const focus = Reflect.get(proto, 'focus');
    proto.focus = function spy(this: El, options) {
      asked.push(options);
      focus.call(this, options);
    };
    p.press(BAO, 'here');
    await p.settle();
    expect(p.doc.activeElement?.getAttribute('data-ci-change')).toBe(BAO);
    // The first is the press itself, in this test.
    expect(asked).toEqual([undefined, { preventScroll: true }]);
  });

  it('rows that did not change are the same elements, also when someone joins the list', async () => {
    const over = { event: sampleEvent({ going: ['Bao', 'Dao', 'Yuki'] }) };
    const srv = server([], over);
    const p = open(srv);
    const [dao, yuki] = [p.row(DAO), p.row(idOf('Yuki'))];
    over.event = sampleEvent({ going: ['Bao', 'Hana', 'Yuki'] });
    p.say('focus');
    await p.settle();
    expect(p.row(DAO)).toBeNull();
    expect(p.words(p.row(idOf('Hana')))).toContain('Sample Hana');
    expect(p.row(idOf('Yuki'))).toBe(yuki);
    expect(dao).not.toBe(yuki);
    expect(p.words(p.q('ul.ci-list'))).toMatch(/Bao.*Hana.*Yuki/);
  });

  it('words being typed in the note stay, with the cursor, through a mark and a refresh', async () => {
    const srv = server([], {
      notes: [{ id: '1', kind: 'not-on-list', memberId: null }],
    });
    const p = open(srv, { query: '?noted=1&note=1' });
    const typed = p.q('input[name=text]');
    typed?.focus();
    if (typed) {
      typed.value = 'Sample words';
    }
    srv.marks.set(DAO, cohosts('Dao', 'here'));
    p.say('focus');
    await p.settle();
    expect(p.row(DAO)?.querySelector('.badge')?.textContent).toBe('Here');
    expect(p.q('input[name=text]')?.value).toBe('Sample words');
    expect(p.doc.activeElement).toBe(typed);
    p.press(BAO, 'here');
    await p.settle();
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('Here');
    expect(p.q('input[name=text]')?.value).toBe('Sample words');
  });

  it('a person whose mark is being changed stays open through a refresh, until they are marked', async () => {
    const srv = server([markOf('Bao', 'here')]);
    const p = open(srv, { query: `?change=${BAO}` });
    p.say('focus');
    await p.settle();
    expect(p.row(BAO)?.querySelector('button[value="no-show"]')).not.toBeNull();
    p.press(BAO, 'no-show');
    await p.settle();
    expect(new URLSearchParams(p.posts()[0].body).get('seen')).toBe('here');
    expect(p.row(BAO)?.querySelector('button[name=answer]')).toBeNull();
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('No-show');
  });
});

describe('CHECKIN_SCRIPT, the clock and a site that does not answer', () => {
  it('sends the real time, though the clock was put back while the mark waited', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    p.win.eval('var n=Date.now;Date.now=function(){return n()-3600000}');
    p.fireTimers();
    await p.settle();
    const sent = new URLSearchParams(p.posts()[1].body);
    expect(Number(sent.get('t')) - Number(sent.get('now'))).toBeGreaterThan(
      3_000_000,
    );
  });

  it('gives a mark ten seconds, says so, and sends it again with the same number and a fresh time', async () => {
    const srv = server();
    srv.state.hold = ['POST'];
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    expect(p.waits).toEqual([]);
    p.win.eval('var n=Date.now;Date.now=function(){return n()+10000}');
    p.fireLimits();
    await p.settle();
    expect(p.words(p.notice())).toContain(
      '1 mark is not saved yet. The site did not answer.',
    );
    expect(p.waits).toEqual([5000]);
    srv.state.hold = [];
    p.fireTimers();
    await p.settle();
    const [a, b] = p.posts().map((c) => new URLSearchParams(c.body));
    expect(b.get('s')).toBe(a.get('s'));
    expect(b.get('t')).toBe(a.get('t'));
    expect(Number(b.get('now'))).toBeGreaterThanOrEqual(
      Number(a.get('now')) + 10_000,
    );
    expect(p.stored()).toEqual([]);
    expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
  });
});

describe('CHECKIN_SCRIPT and two sign-ins on one phone', () => {
  it('each keeps its own queue: neither page writes over the other', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    // The other sign-in's page, opened before, keeps a mark of its own.
    const theirs = queue([{ m: DAO, a: 'here', t: 1 }], 'who-2');
    p.win.localStorage.setItem('host-checkin-900-who-2', theirs);
    p.press(DAO, 'no-show');
    await p.settle();
    expect(p.stored().map((e) => [e.m, e.a])).toEqual([
      [BAO, 'here'],
      [DAO, 'no-show'],
    ]);
    expect(p.win.localStorage.getItem('host-checkin-900-who-2')).toBe(theirs);
  });

  it("opening the page says what another sign-in left behind, for this event only, and sends one's own", async () => {
    const srv = server();
    const left = queue([{ m: DAO, a: 'here', t: 1 }], 'who-2');
    const p = open(srv, {
      stored: queue([{ m: BAO, a: 'here', t: 1 }]),
      others: {
        'host-checkin-900-who-2': left,
        'host-checkin-9001-who-2': left,
      },
    });
    await p.settle();
    expect(srv.marks.has(BAO)).toBe(true);
    expect(srv.marks.has(DAO)).toBe(false);
    expect(p.words(p.notice())).toContain('One mark was not saved.');
    expect(p.win.localStorage.getItem('host-checkin-900-who-2')).toBeNull();
    expect(p.win.localStorage.getItem('host-checkin-9001-who-2')).toBe(left);
  });

  it("never sends its marks with another sign-in's token", async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    // Someone else signed in on this phone since.
    srv.state.mode = 'ok';
    srv.state.who = 'who-2';
    srv.state.token = 'tok-2';
    p.say('focus');
    await p.settle();
    p.fireTimers();
    await p.settle();
    // Nor does a tap on the old page, once the other's list has been read.
    p.press(DAO, 'here');
    await p.settle();
    expect(p.posts().length).toBeGreaterThan(1);
    expect(
      p.posts().filter((c) => c.headers['X-CSRF-Token'] !== 'tok-1'),
    ).toEqual([]);
    expect(srv.marks.size).toBe(0);
  });
});

describe('CHECKIN_SCRIPT after signing in again', () => {
  it('says which marks an earlier sign-in left, waiting or refused, until OK', async () => {
    const srv = server();
    const p = open(srv, {
      others: {
        'host-checkin-900-who-2': JSON.stringify({
          w: 'who-2',
          q: [{ m: DAO, a: 'here', t: 1 }],
          r: { [BAO]: 'here' },
        }),
      },
    });
    const said =
      '2 marks were not saved. They were made before the last sign-in';
    expect(p.words(p.notice())).toContain(said);
    expect(p.words(p.q('[data-ci-told]'))).toContain('2 marks were not saved');
    p.press(BAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).toContain(said);
    // On the next page too.
    const next = open(srv, p.kept());
    expect(next.words(next.notice())).toContain(said);
    next.ready();
    next.q('[data-ci-ok="all"]')?.click();
    expect(next.notice()?.hidden).toBe(true);
    expect(next.kept().stored).toBeUndefined();
  });

  it("a mark refused because somebody signed in again is not 'You are signed out': the new page is loaded", async () => {
    const srv = server();
    const p = open(srv);
    srv.state.who = 'who-2';
    srv.state.token = 'tok-2';
    p.press(BAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).not.toMatch(/signed out/);
    // Kept for that page to count.
    expect(p.stored()).toHaveLength(1);
  });
});

describe('CHECKIN_SCRIPT on a finished page', () => {
  const finished = { finished: true, now: new Date(END.getTime() + HOUR) };

  it('a waiting mark that is refused is said there', async () => {
    const srv = server(ALL_MARKS, finished);
    srv.state.mode = 400;
    const p = open(srv, { stored: queue([{ m: BAO, a: '', t: 1 }]) });
    await p.settle();
    expect(p.words(p.q('[data-ci-root]'))).toContain('Check-in finished.');
    expect(p.notice()?.hidden).toBe(false);
    expect(p.words(p.notice())).toContain('One mark was not saved.');
  });

  it('and so is "Sign in again"', async () => {
    const srv = server(ALL_MARKS, finished);
    srv.state.mode = 403;
    const p = open(srv, { stored: queue([{ m: BAO, a: 'no-show', t: 1 }]) });
    await p.settle();
    expect(p.notice()?.hidden).toBe(false);
    expect(p.words(p.notice())).toContain('Sign in again.');
    expect(p.notice()?.querySelector('a')?.getAttribute('href')).toBe(
      '/host/events/900/checkin',
    );
  });
});

describe('CHECKIN_SCRIPT says every refusal', () => {
  const REFUSED = 'Your answer was not saved.';
  const FRESH = `${REFUSED} This is what is saved now.`;
  /** The line that stays in sight while the list scrolls. */
  const told = (p: ReturnType<typeof open>) => p.q('[data-ci-told]');

  /** Bao is a co-host's no-show, unseen; the refusal is in, the list is not. */
  async function refusedBao(status?: number) {
    const srv = server();
    srv.state.hold = ['GET'];
    const p = open(srv);
    if (status === undefined) {
      srv.marks.set(BAO, markOf('Bao', 'no-show', COHOST_ID));
    } else {
      srv.state.refuses[BAO] = status;
    }
    p.press(BAO, 'here');
    await p.settle();
    return { srv, p };
  }

  it('at once, before the list has arrived (400, 404, 409)', async () => {
    for (const status of [undefined, 400, 404]) {
      // eslint-disable-next-line no-await-in-loop
      const { p } = await refusedBao(status);
      expect(p.gets()).toHaveLength(1);
      expect(p.words(p.row(BAO))).toContain(REFUSED);
      expect(p.words(p.row(BAO))).not.toContain('This is what is saved now');
      expect(p.words(p.row(BAO))).not.toContain('Not saved yet');
      // The button is not pressed any more: the answer is not kept.
      expect(
        p
          .row(BAO)
          ?.querySelector('button[value=here]')
          ?.getAttribute('aria-pressed'),
      ).toBe('false');
      expect(p.notice()?.hidden).toBe(false);
      expect(p.words(p.notice())).toContain(
        'One mark was not saved. Not saved: Sample Bao. Check the list, and mark again if something is missing.',
      );
      expect(p.words(p.q('[data-ci-unsaved]'))).toBe('Updating the list');
    }
  });

  it('and still, when the host taps somebody else before the list arrives', async () => {
    const { srv, p } = await refusedBao();
    p.pass(350);
    p.press(DAO, 'here');
    await p.settle();
    srv.state.hold = [];
    srv.release();
    srv.release();
    await p.settle();
    expect(srv.marks.get(DAO)?.answer).toBe('here');
    expect(p.row(BAO)?.querySelector('.badge')?.textContent).toBe('No-show');
    expect(p.words(p.row(BAO))).toContain(FRESH);
    expect(p.words(p.notice())).toContain('One mark was not saved.');
    // And through every tap after it, however late: only OK, or marking
    // Bao again, takes it away.
    for (const [who, answer] of [
      [ANA, 'matched'],
      [idOf('Hana'), 'here'],
    ]) {
      p.pass(3_600_000);
      p.press(who, answer);
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.words(p.row(BAO))).toContain(FRESH);
      expect(p.words(told(p))).toContain('Not saved: Sample Bao');
      expect(p.notice()?.hidden).toBe(false);
    }
  });

  it('through a locked phone: with the page hidden and shown again', async () => {
    const { srv, p } = await refusedBao();
    Object.defineProperty(p.doc, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    srv.state.hold = [];
    srv.release();
    await p.settle();
    p.pass(3_600_000);
    Object.defineProperty(p.doc, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    p.press(DAO, 'here');
    await p.settle();
    expect(p.words(p.row(BAO))).toContain(FRESH);
    expect(told(p)?.hidden).toBe(false);
  });

  it('in one line that stays in sight, with the name and a link to the row', async () => {
    const { srv, p } = await refusedBao();
    expect(told(p)?.hidden).toBe(false);
    const link = told(p)?.querySelector('a');
    expect(link?.textContent).toBe('Not saved: Sample Bao');
    expect(link?.getAttribute('href')).toBe(`#p-${BAO}`);
    expect(p.notice()?.querySelector('a')?.getAttribute('href')).toBe(
      `#p-${BAO}`,
    );
    srv.state.hold = [];
    srv.state.refuses[DAO] = 400;
    p.press(DAO, 'here');
    await p.settle();
    expect(p.words(told(p))).toContain('Not saved: Sample Bao and 1 more');
    expect(p.words(p.notice())).toContain(
      '2 marks were not saved. Not saved: Sample Bao, Sample Dao.',
    );
  });

  it('until OK: one at a time on that line, all at once at the top', async () => {
    const { srv, p } = await refusedBao();
    srv.state.hold = [];
    srv.state.refuses[DAO] = 400;
    p.press(DAO, 'here');
    await p.settle();
    const ok = (which: string) => p.q(`[data-ci-ok="${which}"]`);
    // Just appeared, under a finger on its way to a button: not yet.
    expect(ok('one')?.getAttribute('aria-disabled')).toBe('true');
    ok('one')?.click();
    ok('all')?.click();
    expect(p.words(told(p))).toContain('Sample Bao and 1 more');
    p.ready();
    expect(ok('one')?.hasAttribute('aria-disabled')).toBe(false);
    ok('one')?.click();
    expect(p.words(told(p))).toContain('Not saved: Sample Dao');
    expect(p.words(p.row(BAO))).not.toContain(REFUSED);
    expect(p.words(p.row(DAO))).toContain(REFUSED);
    // The second name is not under the same double tap.
    ok('one')?.click();
    expect(told(p)?.hidden).toBe(false);
    ok('all')?.click();
    expect(told(p)?.hidden).toBe(true);
    expect(p.notice()?.hidden).toBe(true);
    expect(p.kept().stored).toBeUndefined();
  });

  it('a second refusal starts the wait of both OKs again', async () => {
    const { srv, p } = await refusedBao();
    const ok = (which: string) => p.q(`[data-ci-ok="${which}"]`);
    srv.state.hold = [];
    srv.release();
    await p.settle();
    p.ready();
    expect(ok('all')?.hasAttribute('aria-disabled')).toBe(false);
    // The finger is on its way to OK when Dao's refusal comes in.
    srv.state.refuses[DAO] = 400;
    p.press(DAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).toContain('2 marks were not saved.');
    ['all', 'one'].forEach((which) => {
      expect(ok(which)?.getAttribute('aria-disabled')).toBe('true');
      ok(which)?.click();
    });
    expect(p.holds.at(-1)).toBe(1_000);
    expect(p.words(p.row(BAO))).toContain(REFUSED);
    expect(p.words(p.row(DAO))).toContain(REFUSED);
    // Drawn again with nothing new: the wait is not longer for it.
    const before = p.holds.length;
    p.say('focus');
    await p.settle();
    expect(p.holds).toHaveLength(before);
    p.ready();
    ok('all')?.click();
    expect(p.notice()?.hidden).toBe(true);
  });

  it('through a second tap on Try again, and OK does not take its place', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    srv.marks.set(BAO, markOf('Bao', 'no-show', COHOST_ID));
    p.pass(60_000);
    p.ready();
    const retry = () => p.q('[data-ci-retry]');
    const ok = () => p.q('[data-ci-ok="all"]');
    expect(retry()?.hidden).toBe(false);
    expect(retry()?.hasAttribute('data-ci-gone')).toBe(false);
    expect(ok()?.hidden).toBe(true);
    srv.state.mode = 'ok';
    retry()?.click();
    await p.settle();
    // The box was open all along; OK has only just appeared in it.
    expect(ok()?.hidden).toBe(false);
    expect(ok()?.getAttribute('aria-disabled')).toBe('true');
    ok()?.click();
    expect(p.words(p.notice())).toContain('One mark was not saved.');
    expect(p.words(p.row(BAO))).toContain(REFUSED);
    expect(told(p)?.hidden).toBe(false);
    // Try again keeps its room, unseen, so OK stands beside that place.
    expect(retry()?.hidden).toBe(false);
    expect(retry()?.hasAttribute('data-ci-gone')).toBe(true);
    p.ready();
    ok()?.click();
    expect(p.notice()?.hidden).toBe(true);
    // The next time the box opens, OK has its usual place.
    srv.state.refuses[DAO] = 400;
    p.press(DAO, 'here');
    await p.settle();
    expect(ok()?.hidden).toBe(false);
    expect(retry()?.hidden).toBe(true);
    expect(retry()?.hasAttribute('data-ci-gone')).toBe(false);
  });

  it('OK waits whenever it appears, also when no refusal was added', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    p.ready();
    const ok = () => p.q('[data-ci-ok="all"]');
    expect(ok()?.hidden).toBe(true);
    // Back in reach, but this host may not open the check-in any more.
    srv.state.mode = 'ok';
    srv.state.list = 403;
    srv.state.hold = ['POST'];
    p.say('focus');
    await p.settle();
    expect(p.words(p.notice())).toContain('You can no longer open');
    expect(ok()?.hidden).toBe(false);
    expect(ok()?.getAttribute('aria-disabled')).toBe('true');
  });

  it('though an older list shows the answer the host gave', async () => {
    // The page shows Here; a co-host's No-show came after it.
    const srv = server([markOf('Bao', 'here', COHOST_ID)]);
    srv.state.hold = ['GET'];
    const p = open(srv, { query: `?change=${BAO}` });
    srv.marks.set(BAO, markOf('Bao', 'no-show', COHOST_ID));
    srv.state.refuses[BAO] = 409;
    p.press(BAO, 'here');
    await p.settle();
    // Refused, beside a list that still says Here.
    expect(p.row(BAO)?.getAttribute('data-ci-answer')).toBe('here');
    expect(p.words(p.row(BAO))).toContain(REFUSED);
    expect(told(p)?.hidden).toBe(false);
    srv.state.hold = [];
    srv.release();
    await p.settle();
    expect(p.row(BAO)?.getAttribute('data-ci-answer')).toBe('no-show');
    expect(p.words(p.row(BAO))).toContain(FRESH);
    expect(told(p)?.hidden).toBe(false);
  });

  it('after the last OK the focus goes to that row, or the title, without scrolling', async () => {
    const { srv, p } = await refusedBao();
    srv.state.hold = [];
    srv.release();
    srv.state.refuses[DAO] = 400;
    p.press(DAO, 'here');
    await p.settle();
    const ok = (which: string) => p.q(`[data-ci-ok="${which}"]`);
    const scrolled: unknown[] = [];
    const proto = p.win.eval('HTMLElement.prototype') as {
      focus: (o?: { preventScroll?: boolean }) => void;
    };
    const { focus } = proto;
    proto.focus = function watched(this: El, o) {
      scrolled.push(o?.preventScroll);
      focus.call(this, o);
    };
    p.ready();
    ok('one')?.focus();
    scrolled.length = 0;
    ok('one')?.click();
    // One more is left: the button stays, and so does the focus.
    expect(p.doc.activeElement).toBe(ok('one'));
    p.ready();
    ok('one')?.click();
    expect(p.doc.activeElement).toBe(p.row(DAO));
    // Not on a button: a second press of the key marks nobody.
    expect(p.doc.activeElement?.getAttribute('tabindex')).toBe('-1');
    expect(scrolled).toEqual([true]);
    // It stays there through a refresh.
    p.say('focus');
    await p.settle();
    expect(p.doc.activeElement).toBe(p.row(DAO));

    // At the top, for marks that have no row: the title.
    const next = open(server(), {
      stored: JSON.stringify({ w: WHO, q: [], d: 2 }),
    });
    next.ready();
    next.q('[data-ci-ok="all"]')?.focus();
    next.q('[data-ci-ok="all"]')?.click();
    expect(next.doc.activeElement).toBe(next.q('h1'));
    // A tap that did not focus the button (Safari) moves nothing.
    const safari = open(server(), {
      stored: JSON.stringify({ w: WHO, q: [], d: 2 }),
    });
    safari.ready();
    safari.q('[data-ci-ok="all"]')?.click();
    expect(safari.doc.activeElement).toBe(safari.doc.body);
  });

  it('until the list shows the very answer the host gave', async () => {
    const { srv, p } = await refusedBao();
    srv.state.hold = [];
    srv.release();
    await p.settle();
    expect(p.words(p.row(BAO))).toContain(FRESH);
    srv.marks.set(BAO, markOf('Bao', 'here', COHOST_ID));
    p.say('focus');
    await p.settle();
    expect(p.words(p.row(BAO))).not.toContain(REFUSED);
    expect(told(p)?.hidden).toBe(true);
    expect(p.notice()?.hidden).toBe(true);
  });

  it('writes the box that is read out only when it says something else', async () => {
    const { srv, p } = await refusedBao();
    srv.state.hold = [];
    srv.release();
    await p.settle();
    const said = () =>
      ['title', 'text'].map(
        (part) => p.q(`[data-ci-offline-${part}]`)?.firstChild,
      );
    const [title, text] = said();
    expect(title && text).toBeTruthy();
    p.press(DAO, 'here');
    await p.settle();
    p.say('focus');
    await p.settle();
    expect(said()[0]).toBe(title);
    expect(said()[1]).toBe(text);
    // Nor on every try without a signal.
    srv.state.mode = 'offline';
    p.press(ANA, 'matched');
    await p.settle();
    const offline = said();
    expect(offline[0]).not.toBe(title);
    p.fireTimers();
    await p.settle();
    expect(said()[0]).toBe(offline[0]);
    expect(said()[1]).toBe(offline[1]);
  });

  it('until that person is marked again', async () => {
    const { srv, p } = await refusedBao(400);
    srv.state.refuses = {};
    srv.state.hold = [];
    // Another answer than the refused one, so the list cannot clear it.
    p.press(BAO, 'no-show');
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(p.words(p.row(BAO))).not.toContain(REFUSED);
    expect(p.notice()?.hidden).toBe(true);
    expect(told(p)?.hidden).toBe(true);
  });

  it('beside marks that wait for a signal too', async () => {
    const { srv, p } = await refusedBao();
    srv.state.mode = 'offline';
    p.press(DAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).toContain(
      '1 mark is not saved yet. An earlier mark was not saved. Not saved: Sample Bao. There is no signal.',
    );
  });

  it('on the next page too, without a name on the phone', async () => {
    const { srv, p } = await refusedBao();
    const kept = p.kept();
    expect(kept.stored).toContain(BAO);
    expect(kept.stored).not.toContain('Sample');
    srv.state.hold = [];
    const next = open(srv, kept);
    await next.settle();
    expect(next.words(next.row(BAO))).toContain(FRESH);
    expect(next.words(next.notice())).toContain('One mark was not saved.');
  });

  it('by name for someone who has left the list', async () => {
    const event = sampleEvent();
    const srv = server([], { event });
    srv.state.refuses[BAO] = 400;
    const p = open(srv);
    event.going = event.going.filter((g) => g.meetupMemberId !== BAO);
    p.press(BAO, 'here');
    await p.settle();
    expect(p.row(BAO)).toBeNull();
    expect(p.words(p.notice())).toContain(
      'One mark was not saved. Sample Bao is no longer on the list.',
    );
    // Another page does not know the name, and still says it.
    const next = open(srv, p.kept());
    await next.settle();
    expect(next.words(next.notice())).toContain(
      'Someone you marked is no longer on the list.',
    );
  });

  it('a first-time host who is not let in any more is not told they are signed out', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.mode = 403;
    srv.state.list = 403;
    p.press(BAO, 'here');
    await p.settle();
    expect(p.words(p.notice())).not.toMatch(/sign/i);
    expect(p.words(p.notice())).toContain(
      'You can no longer open this check-in. One mark was not saved. Not saved: Sample Bao. Ask a co-host or leadership if that is wrong.',
    );
    // It stops trying, and does not say otherwise.
    expect(p.words(p.notice())).not.toContain('keeps trying');
    expect(p.q('[data-ci-retry]')?.hidden).toBe(true);
    const asked = srv.calls.length;
    p.fireTimers();
    p.say('online');
    await p.settle();
    expect(srv.calls).toHaveLength(asked);
    // In front again, it asks once; and carries on when let in.
    srv.state.list = 'ok';
    srv.state.mode = 'ok';
    p.say('focus');
    await p.settle();
    expect(p.words(p.notice())).toContain('One mark was not saved.');
    expect(p.words(p.notice())).not.toContain('no longer open');
  });

  it('check-in switched off (404) says the same', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.list = 404;
    p.say('focus');
    await p.settle();
    expect(p.words(p.notice())).toContain(
      'You can no longer open this check-in.',
    );
  });

  it('a 403 with no telling which keeps the mark', async () => {
    const srv = server();
    const p = open(srv);
    srv.state.mode = 403;
    srv.state.list = 'offline';
    p.press(BAO, 'here');
    await p.settle();
    expect(p.stored()).toHaveLength(1);
    expect(p.words(p.notice())).not.toMatch(/sign in/i);
  });
});

describe('CHECKIN_SCRIPT and a second quick tap', () => {
  it('on No-show does not take the mark away through the Undo that took its place', async () => {
    const srv = server();
    const p = open(srv);
    const undo = () => p.q('[data-ci-confirm] button');
    p.press(BAO, 'no-show');
    await p.settle();
    // It looks as it is: not working yet.
    expect(undo()?.getAttribute('aria-disabled')).toBe('true');
    undo()?.click();
    await p.settle();
    // Two seconds from the mark, not from when it appeared.
    expect(p.holds.at(-1)).toBeGreaterThan(1_500);
    expect(p.holds.at(-1)).toBeLessThanOrEqual(2_000);
    p.say('focus');
    await p.settle();
    expect(undo()?.getAttribute('aria-disabled')).toBe('true');
    undo()?.click();
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    expect(p.posts()).toHaveLength(1);
    // Meant: it works from the moment it looks like it.
    p.ready();
    expect(undo()?.hasAttribute('aria-disabled')).toBe(false);
    undo()?.click();
    await p.settle();
    expect(srv.marks.has(BAO)).toBe(false);
  });

  it('nor when the list took long, so Undo has only just appeared', async () => {
    const srv = server();
    srv.state.hold = ['GET'];
    const p = open(srv);
    p.press(BAO, 'no-show');
    await p.settle();
    p.pass(5_000);
    srv.release();
    await p.settle();
    expect(p.holds.at(-1)).toBe(1_000);
    p.q('[data-ci-confirm] button')?.click();
    await p.settle();
    expect(srv.marks.get(BAO)?.answer).toBe('no-show');
    p.ready();
    p.q('[data-ci-confirm] button')?.click();
    await p.settle();
    expect(srv.marks.has(BAO)).toBe(false);
  });
});

describe('CHECKIN_SCRIPT and a page that may be old when it opens', () => {
  const CHANGED = 'host-checkin-900-changed';

  it('asks for the list once when a mark reached the site after the page was asked for', async () => {
    const srv = server();
    const p = open(srv, {
      tab: { [CHANGED]: String(Date.now() + 60_000) },
    });
    expect(p.words(p.q('[data-ci-unsaved]'))).toBe('Updating the list');
    expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
    await p.settle();
    expect(p.gets()).toHaveLength(1);
    expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
    // Not for a mark from before.
    const calm = open(srv, { tab: { [CHANGED]: '1000' } });
    await calm.settle();
    expect(p.gets()).toHaveLength(1);
  });

  it('a mark that is saved, or refused, leaves that time for the next page', async () => {
    for (const status of [undefined, 409]) {
      const srv = server();
      if (status) {
        srv.state.refuses[BAO] = status;
      }
      const p = open(srv);
      p.press(BAO, 'here');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(Number(p.kept().tab[CHANGED])).toBeGreaterThanOrEqual(
        p.win.performance.timeOrigin,
      );
    }
  });

  it('Back to a kept page says "Updating the list", not "Saved", until it is', async () => {
    const srv = server();
    srv.state.hold = ['GET'];
    const p = open(srv);
    p.say('pageshow', { persisted: true });
    expect(p.q('[data-ci-saved]')?.hidden).toBe(true);
    expect(p.words(p.q('[data-ci-unsaved]'))).toBe('Updating the list');
    await p.settle();
    srv.release();
    await p.settle();
    expect(p.q('[data-ci-saved]')?.hidden).toBe(false);
  });
});

describe('CHECKIN_SCRIPT and whose answer waits', () => {
  it('the row says so after a refresh and a reload, though its buttons are gone', async () => {
    const srv = server([markOf('Bao', 'no-show')]);
    srv.state.mode = 503;
    const p = open(srv, { query: `?change=${BAO}` });
    p.press(BAO, 'here');
    await p.settle();
    p.say('focus');
    await p.settle();
    expect(p.row(BAO)?.querySelector('button[name=answer]')).toBeNull();
    expect(p.words(p.row(BAO))).toContain('Not saved yet: Here');
    const next = open(srv, p.kept());
    await next.settle();
    expect(next.words(next.row(BAO))).toContain('Not saved yet: Here');
  });
});

describe('CHECKIN_SCRIPT keeps the words of a note', () => {
  const type = (p: ReturnType<typeof open>, text: string) => {
    const field = p.q('input[name=text]');
    if (!field) {
      throw new Error('no note field');
    }
    field.value = text;
    field.dispatchEvent(new p.win.Event('input', { bubbles: true }));
  };
  const note = { id: '1', kind: 'not-on-list' as const, memberId: null };
  /** The page after a note was sent, with the field for that note. */
  const SENT = '?noted=1&note=1';
  const one = () => ({ notes: [note] });

  it("through a co-host's Finish, and the event's last note: shown, with why", async () => {
    for (const [over, why] of [
      [
        { finished: true, now: new Date(END.getTime() + HOUR) },
        'Check-in is finished.',
      ],
      [
        { notes: [note, note, note, note, note] },
        'Leadership already has your notes.',
      ],
    ] as const) {
      const view: Parameters<typeof sampleView>[0] = one();
      const srv = server(ALL_MARKS, view);
      const p = open(srv, { query: SENT });
      type(p, 'Sample <b>words</b>');
      Object.assign(view, over);
      p.say('focus');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect(p.q('input[name=text]')).toBeNull();
      expect(p.words(p.q('[data-ci-words] span'))).toBe(
        `${why} These words were not sent: Sample <b>words</b>`,
      );
      // Once, however often the page is drawn.
      p.pass(2_000);
      p.say('focus');
      // eslint-disable-next-line no-await-in-loop
      await p.settle();
      expect([...p.doc.querySelectorAll('[data-ci-words]')]).toHaveLength(1);
    }
  });

  it('through Change: put back in the field of the next page', async () => {
    const srv = server([markOf('Bao', 'here')], one());
    const p = open(srv, { query: SENT });
    type(p, 'Sample words');
    const href = p.q(`[data-ci-change="${BAO}"]`)?.getAttribute('href') ?? '';
    const next = open(srv, {
      ...p.kept(),
      query: /[?][^#]*/.exec(href)?.[0] ?? '',
    });
    expect(next.q('input[name=text]')?.value).toBe('Sample words');
    expect(next.q('[data-ci-words]')?.hidden).toBe(true);
  });

  const press = (p: ReturnType<typeof open>, text: string) =>
    [...p.doc.querySelectorAll('button')]
      .find((b) => p.words(b) === text)
      ?.closest('form')
      ?.dispatchEvent(
        new p.win.Event('submit', { bubbles: true, cancelable: true }),
      );
  const saved = (p: ReturnType<typeof open>) =>
    (JSON.parse(p.kept().tab[NOTE] ?? '{"t":""}') as { t: string }).t;

  it("never into the next person's note: said to be unsent, until OK", async () => {
    const srv = server([], one());
    const p = open(srv, { query: SENT });
    type(p, 'blue hat');
    press(p, 'Tell leadership about another person');
    const next = open(srv, { ...p.kept(), query: SENT });
    expect(next.q('input[name=text]')?.value).toBe('');
    expect(next.words(next.q('[data-ci-words] span'))).toBe(
      'These words about the person before were not sent: blue hat',
    );
    // What is typed about the next one goes its own way.
    type(next, 'red scarf');
    next.say('focus');
    await next.settle();
    expect(next.q('input[name=text]')?.value).toBe('red scarf');
    expect(next.words(next.q('[data-ci-words]'))).toContain('blue hat');
    next.ready();
    next.q('[data-ci-ok="words"]')?.click();
    expect(next.q('[data-ci-words]')?.hidden).toBe(true);
    expect(saved(next)).toBe('red scarf');
  });

  it('when sending fails: in the field again', async () => {
    const srv = server([], one());
    // Not taken by the alerts channel; and no answer, then opened again.
    for (const query of ['?noted=add-failed&note=1', SENT]) {
      const p = open(srv, { query: SENT });
      type(p, 'Sample words');
      press(p, 'Add to the note');
      const next = open(srv, { ...p.kept(), query });
      expect(next.q('input[name=text]')?.value).toBe('Sample words');
      expect(saved(next)).toBe('Sample words');
    }
    const p = open(srv, { query: SENT });
    type(p, 'Sample words');
    press(p, 'Add to the note');
    const plain = open(srv, p.kept());
    expect(plain.words(plain.q('[data-ci-words]'))).toContain(
      // No answer came, so nobody can say.
      'These words may not have been sent: Sample words',
    );
  });

  it('until the site says they were sent; coming back to that page forgets nothing newer', async () => {
    const srv = server([], one());
    const p = open(srv, { query: SENT });
    type(p, 'Sample words');
    press(p, 'Add to the note');
    const next = open(srv, { ...p.kept(), query: '?noted=added&note=1' });
    expect(next.q('input[name=text]')?.value).toBe('');
    expect(next.kept().tab[NOTE]).toBeUndefined();
    expect(next.win.location.search).toBe(SENT);
  });

  it("another sign-in's words are deleted when the page opens", () => {
    const p = open(server(), {
      tab: { [NOTE]: '{"t":"mine"}', 'host-checkin-900-note-who-2': 'theirs' },
    });
    expect(p.win.sessionStorage.getItem('host-checkin-900-note-who-2')).toBe(
      null,
    );
    expect(p.kept().tab[NOTE]).toContain('mine');
  });

  it('until they are emptied, or the host signs out', async () => {
    const srv = server([], one());
    const end = [
      (p: ReturnType<typeof open>) => type(p, ' '),
      (p: ReturnType<typeof open>) => {
        const form = p.doc.createElement('form');
        form.setAttribute('action', '/host/logout');
        p.doc.body.appendChild(form);
        form.dispatchEvent(new p.win.Event('submit', { bubbles: true }));
      },
    ];
    for (const act of end) {
      const p = open(srv, { query: SENT });
      type(p, 'Sample words');
      expect(saved(p)).toBe('Sample words');
      act(p);
      expect(p.kept().tab[NOTE]).toBeUndefined();
    }
  });

  /** Submits a form as the button does; false when the page stopped it. */
  const goes = (p: ReturnType<typeof open>, text: string) => press(p, text);
  const field = (p: ReturnType<typeof open>) => p.q('input[name=text]');
  const addButton = (p: ReturnType<typeof open>) =>
    p.q('input[name=add]')?.closest('form')?.querySelector('button') ?? null;
  const box = (p: ReturnType<typeof open>) => p.words(p.q('[data-ci-words]'));

  it('the old page takes no more words once another person is reported', async () => {
    const srv = server([], one());
    const p = open(srv, { query: SENT });
    type(p, 'red jacket');
    expect(goes(p, 'Tell leadership about another person')).toBe(true);
    // The answer takes seconds; the old page is still there.
    expect(field(p)?.value).toBe('');
    expect(addButton(p)?.getAttribute('aria-disabled')).toBe('true');
    expect(box(p)).toContain(
      'These words about the person before were not sent: red jacket',
    );
    expect(goes(p, 'Add to the note')).toBe(false);
    // Not after a refresh of the old page either.
    p.say('focus');
    await p.settle();
    expect(field(p)?.value).toBe('');
    expect(addButton(p)?.getAttribute('aria-disabled')).toBe('true');
    // Typed ahead: it stops there, and waits in the next page's field.
    type(p, 'green scarf');
    expect(goes(p, 'Add to the note')).toBe(false);
    const next = open(server([], { notes: [note, { ...note, id: '2' }] }), {
      ...p.kept(),
      query: '?noted=1&note=2',
    });
    expect(field(next)?.value).toBe('green scarf');
    expect(box(next)).toContain('were not sent: red jacket');
    expect(goes(next, 'Add to the note')).toBe(true);
  });

  it('the old page works again when the report never went', async () => {
    const p = open(server([], one()), { query: SENT });
    goes(p, 'Tell leadership about another person');
    p.fireTimers();
    expect(addButton(p)?.hasAttribute('aria-disabled')).toBe(false);
    goes(p, 'Tell leadership about another person');
    p.say('pageshow', { persisted: true });
    await p.settle();
    expect(addButton(p)?.hasAttribute('aria-disabled')).toBe(false);
    expect(goes(p, 'Add to the note')).toBe(true);
  });

  it('words on their way when another person is reported: they may have been sent', () => {
    const p = open(server([], one()), { query: SENT });
    type(p, 'red jacket');
    goes(p, 'Add to the note');
    goes(p, 'Tell leadership about another person');
    expect(box(p)).toContain(
      'These words about the person before may not have been sent: red jacket',
    );
    expect(box(p)).not.toContain('were not sent');
    const next = open(server([], one()), { ...p.kept(), query: SENT });
    expect(box(next)).toContain('may not have been sent: red jacket');
    next.ready();
    next.q('[data-ci-ok="words"]')?.click();
    expect(next.kept().tab[NOTE]).toBeUndefined();
  });

  it('a co-host reported somebody in between: no field, and the refused words are shown as not sent', async () => {
    const view: Parameters<typeof sampleView>[0] = one();
    const srv = server([], view);
    const p = open(srv, { query: SENT });
    type(p, 'red jacket');
    view.notes = [note, { ...note, id: '2' }];
    p.say('focus');
    await p.settle();
    expect(field(p)).toBeNull();
    expect(p.words(p.q('.ci-extra'))).toContain(
      'Another person was reported after this one',
    );
    expect(box(p)).toContain('These words were not sent: red jacket');

    // Sent before the page knew: the site said no, and its link leads here.
    view.notes = [note];
    const q = open(srv, { query: SENT });
    type(q, 'red jacket');
    goes(q, 'Add to the note');
    view.notes = [note, { ...note, id: '2' }];
    const back = open(srv, {
      ...q.kept(),
      query: '?noted=not-added&note=1',
    });
    expect(box(back)).toContain('These words were not sent: red jacket');
  });

  it.each(['add-failed', 'not-added'])(
    'an old "not sent" (%s) says nothing about the next try',
    (noted) => {
      const p = open(server([], one()), { query: `?noted=${noted}&note=1` });
      type(p, 'red jacket');
      goes(p, 'Add to the note');
      expect(p.win.location.search).toBe(SENT);
    },
  );

  const other = (p: ReturnType<typeof open>) =>
    [...p.doc.querySelectorAll('.ci-extra button')].find((b) =>
      /another person|not on the list/.test(p.words(b)),
    );

  it('a second tap on "Add to the note" sends nothing while the first is on its way', async () => {
    const p = open(server([], one()), { query: SENT });
    type(p, 'red jacket');
    expect(goes(p, 'Add to the note')).toBe(true);
    expect(addButton(p)?.getAttribute('aria-disabled')).toBe('true');
    expect(goes(p, 'Add to the note')).toBe(false);
    // The browser shows the page again: it can be sent once more.
    p.say('pageshow', { persisted: true });
    await p.settle();
    expect(addButton(p)?.hasAttribute('aria-disabled')).toBe(false);
    expect(goes(p, 'Add to the note')).toBe(true);
    // Or no answer ever came.
    p.fireTimers();
    expect(goes(p, 'Add to the note')).toBe(true);
  });

  it.each([
    ['Someone is here who is not on the list', ''],
    ['Tell leadership about another person', SENT],
  ])('nor does a second tap on "%s"', async (text, query) => {
    const p = open(server([], query ? one() : {}), { query });
    expect(goes(p, text)).toBe(true);
    expect(other(p)?.getAttribute('aria-disabled')).toBe('true');
    expect(goes(p, text)).toBe(false);
    // A refresh of the old page meanwhile does not free it.
    p.say('focus');
    await p.settle();
    expect(goes(p, text)).toBe(false);
    p.say('pageshow', { persisted: true });
    await p.settle();
    expect(other(p)?.hasAttribute('aria-disabled')).toBe(false);
    expect(goes(p, text)).toBe(true);
  });

  it('words sent twice with one answer: they may have been sent', () => {
    const p = open(server([], one()), { query: SENT });
    type(p, 'red jacket');
    goes(p, 'Add to the note');
    p.fireTimers();
    goes(p, 'Add to the note');
    const full = { ...note, kind: 'not-on-list-add' as const };
    const back = open(server([], { notes: [note, full, full, full] }), {
      ...p.kept(),
      query: '?noted=not-added&note=1',
    });
    expect(box(back)).toContain('may not have been sent: red jacket');
  });

  it('OK for unsent words waits a second, like the others', () => {
    const p = open(server(), { tab: { [NOTE]: '{"t":"","o":"red jacket"}' } });
    const ok = p.q('[data-ci-ok="words"]');
    expect(ok?.getAttribute('aria-disabled')).toBe('true');
    ok?.click();
    expect(box(p)).toContain('red jacket');
    p.ready();
    ok?.focus();
    ok?.click();
    expect(p.q('[data-ci-words]')?.hidden).toBe(true);
    expect(p.doc.activeElement).toBe(p.q('.ci-extra'));
  });
});

describe('CHECKIN_SCRIPT and a "not sure"', () => {
  const KNOWS = 'Leadership knows you were not sure.';
  const LATER =
    'The note to leadership has not gone yet. This site keeps trying.';
  const answers = (p: ReturnType<typeof open>) =>
    p.posts().map((c) => new URLSearchParams(c.body).get('answer'));

  it('says the very words the page itself says', () => {
    expect(TOLD_WORDS).toBe(KNOWS);
    expect(TOLD_LATER).toBe(LATER);
    expect(CHECKIN_SCRIPT.value).toContain(` ${KNOWS}`);
    expect(CHECKIN_SCRIPT.value).toContain(` ${LATER}`);
  });

  it.each([
    ['yes', KNOWS, LATER],
    ['later', LATER, KNOWS],
  ] as const)(
    'refused as a mark: the row says whether leadership was told (%s)',
    async (told, says, not) => {
      const srv = server();
      srv.state.refuses[ANA] = 409;
      srv.state.told = told;
      const p = open(srv);
      p.press(ANA, 'not-sure');
      await p.settle();
      expect(p.words(p.row(ANA))).toContain(
        `Your answer was not saved. This is what is saved now. ${says}`,
      );
      expect(p.words(p.row(ANA))).not.toContain(not);
      // The next page still says so, until OK.
      const next = open(srv, p.kept());
      await next.settle();
      expect(next.words(next.row(ANA))).toContain(says);
      // Another answer refused says nothing about a doubt.
      next.press(ANA, 'no-show');
      await next.settle();
      expect(next.words(next.row(ANA))).not.toContain(says);
    },
  );

  it('about somebody who has left the list, the box at the top says it', async () => {
    const view: Parameters<typeof sampleView>[0] = {};
    const srv = server([], view);
    srv.state.refuses[ANA] = 400;
    srv.state.told = 'yes';
    const p = open(srv);
    view.event = sampleEvent({
      going: PEOPLE.filter((name) => name !== 'Ana'),
    });
    p.press(ANA, 'not-sure');
    await p.settle();
    expect(p.words(p.notice())).toContain(
      `Sample Ana is no longer on the list. ${KNOWS}`,
    );
  });

  it('waits behind no later Here: both are sent, in order, and counted as one person', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(ANA, 'not-sure');
    await p.settle();
    const at = p.stored().length;
    expect(at).toBe(1);
    p.press(ANA, 'no-show');
    await p.settle();
    expect(p.stored().map((e) => e.a)).toEqual(['not-sure', 'no-show']);
    expect(p.words(p.q('[data-ci-unsaved]'))).toBe('1 not saved');
    expect(p.words(p.notice())).toContain('1 mark is not saved yet.');
    const before = p.posts().length;
    srv.state.mode = 'ok';
    p.say('online');
    await p.settle();
    expect(answers(p).slice(before)).toEqual(['not-sure', 'no-show']);
    expect(srv.marks.get(ANA)?.answer).toBe('no-show');
  });

  it('but a match, made while it waits, takes it back', async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(ANA, 'not-sure');
    await p.settle();
    p.press(ANA, 'matched');
    await p.settle();
    expect(p.stored().map((e) => e.a)).toEqual(['matched']);
  });

  it('is sent on when the page is left while it is on its way', async () => {
    const srv = server();
    const p = open(srv);
    p.press(ANA, 'not-sure');
    await p.settle();
    const [, init] = srv.fetch.mock.calls.find(([, i]) => i?.method === 'POST');
    expect((init as { keepalive?: boolean }).keepalive).toBe(true);
  });

  it('kept on the phone until check-in has closed: still sent, and the closed page says what came of it', async () => {
    const srv = server(
      ALL_MARKS.filter((m) => m.memberId !== ANA),
      {
        now: new Date(END.getTime() + 8 * 24 * HOUR),
      },
    );
    srv.state.refuses[ANA] = 400;
    srv.state.told = 'yes';
    const p = open(srv, {
      stored: queue([{ m: ANA, a: 'not-sure', b: '', t: 1, s: 1 }]),
    });
    await p.settle();
    expect(answers(p)).toEqual(['not-sure']);
    expect(p.words(p.notice())).toContain('One mark was not saved.');
    expect(p.words(p.notice())).toContain(
      'To change a mark, message leadership.',
    );
    expect(p.words(p.notice())).not.toContain('mark again');
    expect(p.words(p.row(ANA))).toContain(KNOWS);
    p.ready();
    p.q('[data-ci-ok="all"]')?.click();
    expect(p.notice()?.hidden).toBe(true);
    expect(p.stored()).toEqual([]);
  });

  it('the closed page for leadership: says they can change the mark, and leaves their forms alone', async () => {
    const srv = server(
      ALL_MARKS,
      { now: new Date(END.getTime() + 8 * 24 * HOUR) },
      { viewerId: '8001', via: 'leadership', corrects: 'yes' },
    );
    srv.state.refuses[ANA] = 400;
    srv.state.told = 'yes';
    const p = open(srv, {
      stored: queue([{ m: ANA, a: 'not-sure', b: 'matched', t: 1, s: 1 }]),
      query: `?change=${ANA}`,
    });
    await p.settle();
    expect(p.words(p.notice())).toContain(
      'As leadership you can change the marks in the list.',
    );
    expect(p.words(p.notice())).not.toContain('message leadership');
    expect(p.words(p.row(ANA))).toContain(KNOWS);
    const form = p.row(ANA)?.querySelector('form');
    const event = new p.win.Event('submit', {
      bubbles: true,
      cancelable: true,
    });
    form?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(p.stored()).toEqual([]);
  });

  it('someone marked who left the list: the closed page says it in their row', async () => {
    const without = sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') });
    const srv = server(ALL_MARKS, {
      event: without,
      names: new Map([[BAO, 'Sample Bao']]),
      now: new Date(END.getTime() + 8 * 24 * HOUR),
    });
    srv.state.refuses[BAO] = 400;
    srv.state.told = 'yes';
    const p = open(srv, {
      stored: queue([{ m: BAO, a: 'not-sure', b: 'here', t: 1, s: 1 }]),
    });
    await p.settle();
    expect(p.words(p.row(BAO))).toContain(KNOWS);
    // An answer that is the one saved needs no words.
    srv.state.refuses[BAO] = 400;
    const same = open(srv, {
      stored: queue([{ m: BAO, a: 'here', b: 'here', t: 2, s: 2 }]),
    });
    await same.settle();
    expect(same.notice()?.hidden).toBe(true);
  });

  it('a note that went later: the closed page says so when it is read again', async () => {
    const view: Parameters<typeof sampleView>[0] = {
      now: new Date(END.getTime() + 8 * 24 * HOUR),
    };
    const srv = server(
      ALL_MARKS.filter((m) => m.memberId !== ANA),
      view,
    );
    srv.state.refuses[ANA] = 400;
    srv.state.told = 'later';
    const p = open(srv, {
      stored: queue([{ m: ANA, a: 'not-sure', b: '', t: 1, s: 1 }]),
    });
    await p.settle();
    expect(p.words(p.row(ANA))).toContain(LATER);
    view.notes = [{ id: '1', kind: 'not-sure', memberId: ANA, by: HOST_ID }];
    const next = open(srv, p.kept());
    await next.settle();
    expect(next.words(next.row(ANA))).toContain(KNOWS);
    expect(next.words(next.row(ANA))).not.toContain(LATER);
  });

  it('left by an earlier sign-in, it cannot be sent: the host is asked to mark again', () => {
    const p = open(server(), {
      others: {
        'host-checkin-900-who-0': queue(
          [{ m: ANA, a: 'not-sure', t: 1, s: 1 }],
          'who-0',
        ),
      },
    });
    const ask =
      'If you were not sure about someone, leadership may not know: mark them again.';
    expect(p.words(p.notice())).toContain(ask);
    const here = open(server(), {
      others: {
        'host-checkin-900-who-0': queue(
          [{ m: ANA, a: 'here', t: 1, s: 1 }],
          'who-0',
        ),
      },
    });
    expect(here.words(here.notice())).toContain('before the last sign-in');
    expect(here.words(here.notice())).not.toContain(ask);
  });
});

describe('CHECKIN_SCRIPT when Try again goes away under the keyboard', () => {
  const offline = async () => {
    const srv = server();
    srv.state.mode = 'offline';
    const p = open(srv);
    p.press(BAO, 'here');
    await p.settle();
    const scrolled: unknown[] = [];
    const proto = p.win.eval('HTMLElement.prototype') as {
      focus: (o?: { preventScroll?: boolean }) => void;
    };
    const { focus } = proto;
    proto.focus = function watched(this: El, o) {
      scrolled.push(o?.preventScroll);
      focus.call(this, o);
    };
    const retry = p.q('[data-ci-retry]');
    retry?.focus();
    scrolled.length = 0;
    srv.state.mode = 'ok';
    return { srv, p, retry, scrolled };
  };

  it('to the title of the box while that stays open, never to OK', async () => {
    const { srv, p, retry, scrolled } = await offline();
    srv.marks.set(BAO, markOf('Bao', 'no-show', COHOST_ID));
    retry?.click();
    await p.settle();
    expect(retry?.hasAttribute('data-ci-gone')).toBe(true);
    const title = p.q('[data-ci-offline-title]');
    expect(p.doc.activeElement).toBe(title);
    expect(title?.getAttribute('tabindex')).toBe('-1');
    expect(scrolled).toEqual([true]);
  });

  it("to that person's row once the box has closed", async () => {
    const { p, retry, scrolled } = await offline();
    retry?.click();
    await p.settle();
    expect(p.notice()?.hidden).toBe(true);
    expect(p.doc.activeElement).toBe(p.row(BAO));
    expect(scrolled).toEqual([true]);
  });

  it('and stays where it is when it was not on Try again', async () => {
    const { p, retry } = await offline();
    const link = p.q(`form[data-ci-member="${DAO}"] button`);
    expect(link).not.toBeNull();
    link?.focus();
    retry?.click();
    await p.settle();
    expect(p.doc.activeElement).toBe(link);
  });
});
