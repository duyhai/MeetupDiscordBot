import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import {
  LEADERBOARD_READY_SCRIPT,
  LEADERBOARD_SCRIPT,
} from '../../../src/web/host/leaderboardPage.js';

const FULL_LIST = '/host/leaderboard?view=all&hosts=all';
/** One batch as the route sends it: hosts `from + 1` up to `to` of `total`. */
const batch = (from: number, to: number, total = 64, link = true): string => {
  const rows = Array.from({ length: to - from }, (_x, i) => {
    const n = from + i + 1;
    const name = link
      ? `<a href="/host/hosts/${n}">Host ${n}</a>`
      : `Host ${n}`;
    return `<tr data-host="${n}"><td class="c-place">${n}</td><td class="event c-host">${name}</td></tr>`;
  }).join('');
  const open = `<table class="stack leaderboard" data-total="${total}" data-shown="${to}">`;
  return `${open}<thead><tr><th>Place</th></tr></thead><tbody>${rows}</tbody></table>`;
};
const TABLE = batch(0, 20);
/**
 * A batch as the route sends it when hosts changed places since the one
 * before: these hosts, whatever the address asked for, and `shown` for where
 * the next batch starts.
 */
const moved = (hosts: number[], shown: number, total: number): string =>
  `<table class="stack leaderboard" data-total="${total}" data-shown="${shown}"><tbody>${hosts
    .map((n) => `<tr data-host="${n}"><td class="c-place">${n}</td></tr>`)
    .join('')}</tbody></table>`;
const span = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_x, i) => from + i);
const PAGE = `<body><main id="main" tabindex="-1">
  <table class="stack leaderboard"><tbody>
    <tr id="row">
      <td class="c-place">1</td>
      <td class="event c-host"><span class="who"><a id="name" href="/host/hosts/1">Sample Bao</a></span></td>
      <td class="c-events">5</td>
      <td class="c-detail">3 weeks</td>
      <td class="c-more" id="more"><button type="button" class="row-more" aria-expanded="false"></button></td>
    </tr>
  </tbody></table>
  <p class="table-toggle desktop-only"><a href="${FULL_LIST.replace('&', '&amp;')}">Show all 64 hosts</a></p>
</main></body>`;

// The repo has no DOM types (and none for jsdom): only what these tests touch.
interface El {
  open: boolean;
  hidden: boolean;
  click(): void;
  focus(options?: object): void;
  blur(): void;
  className: string;
  textContent: string | null;
  style: { display: string };
  classList: { contains(name: string): boolean };
  getAttribute(name: string): string | null;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): ArrayLike<El>;
  dispatchEvent(event: object): boolean;
}
interface Win {
  eval(code: string): unknown;
  fetch: unknown;
  setTimeout: unknown;
  clearTimeout: unknown;
  document: El & {
    documentElement: El;
    activeElement: El | null;
    getElementById(id: string): El | null;
  };
  MouseEvent: new (type: string, init?: object) => object;
  HTMLElement: {
    prototype: {
      focus: (this: El, options?: object) => void;
      getBoundingClientRect: (this: El) => { top: number; bottom: number };
      scrollIntoView: (this: El, options?: object) => void;
    };
  };
}
interface Abortable {
  signal: { addEventListener(type: 'abort', fn: () => void): void };
}
interface FetchInit {
  credentials?: string;
  signal?: unknown;
}

function openPage(): Win {
  const dom = new JSDOM(PAGE, {
    runScripts: 'outside-only',
    url: 'https://example.test/host/leaderboard?view=all',
  }) as { window: unknown };
  return dom.window as Win;
}

function need(el: El | null): El {
  if (!el) {
    throw new Error('missing element');
  }
  return el;
}

interface Reply {
  status?: number;
  ok?: boolean;
  redirected?: boolean;
  type?: string | null;
  body?: string;
}

const reply = ({
  ok = true,
  status = ok ? 200 : 503,
  redirected = false,
  type = 'text/html; charset=utf-8',
  body = TABLE,
}: Reply = {}) => ({
  ok,
  status,
  redirected,
  headers: {
    get(name: string) {
      return name === 'content-type' ? type : null;
    },
  },
  text: async () => body,
});

function setup(first: Reply | 'never' | 'reject' = {}) {
  const window = openPage();
  const fetch = vi.fn();
  const answer = (next: Reply | 'never' | 'reject') => {
    if (next === 'never') {
      fetch.mockImplementationOnce(
        (_url: string, init: Abortable) =>
          new Promise((_resolve, rejectIt) => {
            init.signal.addEventListener('abort', () => {
              rejectIt(new Error('aborted'));
            });
          }),
      );
    } else if (next === 'reject') {
      fetch.mockRejectedValueOnce(new Error('offline'));
    } else {
      fetch.mockResolvedValueOnce(reply(next));
    }
  };
  answer(first);
  window.fetch = fetch;
  window.eval(LEADERBOARD_SCRIPT.value);
  const doc = window.document;
  const fold = need(doc.querySelector('details.all-hosts'));
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  };
  const toggle = async (open: boolean) => {
    // jsdom sends the toggle event itself, a moment later.
    fold.open = open;
    await settle();
  };
  const status = () => fold.querySelector('[role="status"]')?.textContent ?? '';
  const body = () => need(fold.querySelector('.ui-collapsible-body'));
  const rows = () => body().querySelectorAll('tbody tr:not(.ph)');
  const waiting = () => body().querySelectorAll('tbody tr.ph');
  const button = () => need(body().querySelector('.more-hosts button'));
  const count = () => body().querySelector('.more-count')?.textContent ?? '';
  const more = async () => {
    button().click();
    await settle();
  };
  return {
    window,
    doc,
    fold,
    fetch,
    answer,
    toggle,
    status,
    body,
    rows,
    waiting,
    button,
    count,
    more,
  };
}

describe('the leaderboard script: the "All N hosts" fold', () => {
  it('marks the page, and turns the link into a closed fold named without "Show"', () => {
    const { doc, fold, fetch } = setup();
    expect(doc.documentElement.classList.contains('lb-js')).toBe(true);
    expect(doc.querySelector('p.table-toggle')).toBeNull();
    expect(fold.open).toBe(false);
    expect(fold.className).toBe('ui-collapsible all-hosts desktop-only');
    expect(fold.querySelector('summary')?.textContent).toBe('All 64 hosts');
    // One status line that stays, for screen readers.
    const live = fold.querySelectorAll('[role="status"]');
    expect(live).toHaveLength(1);
    expect(live[0].getAttribute('aria-live')).toBe('polite');
    expect(live[0].className).toBe('sr-only');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('opening fetches the rows once, with the session cookie and no other site', async () => {
    const { fetch, toggle, status, body } = setup();
    await toggle(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, FetchInit];
    expect(url).toBe('/host/leaderboard/hosts');
    expect(init.credentials).toBe('same-origin');
    expect(init.signal).toBeDefined();
    expect(body().querySelectorAll('table.leaderboard tbody tr')).toHaveLength(
      20,
    );
    expect(status()).toBe('Showing 20 of 64 hosts');
    // Closing and opening again asks nothing more.
    await toggle(false);
    await toggle(true);
    await toggle(false);
    await toggle(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(body().querySelector('table.leaderboard')).not.toBeNull();
  });

  it('says it is loading while the reply is on its way, and a second open does not ask twice', async () => {
    const page = setup('never');
    const { fetch, toggle, status, body } = page;
    await toggle(true);
    expect(status()).toBe('Getting the first 20 of 64 hosts…');
    // Not words in an empty box: a table with its headings and twenty grey
    // rows in a row's shape, hidden from screen readers.
    const { waiting, rows, count, button } = page;
    expect(waiting()).toHaveLength(20);
    expect(rows()).toHaveLength(0);
    Array.from(waiting()).forEach((row) => {
      expect(row.getAttribute('aria-hidden')).toBe('true');
      expect(row.textContent).toBe('');
      expect(row.querySelectorAll('td')).toHaveLength(5);
      expect(row.querySelector('td.c-host .l1 .ph-bar')).not.toBeNull();
      expect(row.querySelector('td.c-host .l2 .ph-bar')).not.toBeNull();
      expect(row.querySelector('td.c-st .best .ph-bar')).not.toBeNull();
    });
    expect(
      Array.from(body().querySelectorAll('thead th')).map((h) => h.textContent),
    ).toEqual(['Place', 'Host', 'Streaks running now', 'Events']);
    Array.from(body().querySelectorAll('thead th')).forEach((h) => {
      expect(h.getAttribute('scope')).toBe('col');
    });
    expect(count()).toBe('Getting the first 20 of 64 hosts…');
    expect(button().hidden).toBe(true);
    await toggle(false);
    await toggle(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Reply | 'reject']>([
    ['a failed request', 'reject'],
    ['an error status', { ok: false }],
    [
      'a 200 that is the sign-in page',
      { body: '<!doctype html><html><body><h1>Sign in</h1></body></html>' },
    ],
    ['a reply that is not a web page', { type: 'application/json' }],
    [
      'a type that only mentions a web page later on',
      { type: 'application/json; note=text/html' },
    ],
    ['a reply with no content type', { type: null }],
  ])('%s: the message, and the link to the full list', async (_name, first) => {
    const { toggle, status, body } = setup(first);
    await toggle(true);
    expect(body().querySelector('table')).toBeNull();
    expect(body().textContent).toBe(
      'The list could not be loaded. Open the full list',
    );
    const link = body().querySelector('a');
    expect(link?.getAttribute('href')).toBe(`https://example.test${FULL_LIST}`);
    expect(status()).toBe('The list could not be loaded.');
  });

  it.each<[string, Reply]>([
    ['a redirected reply (the session ended)', { redirected: true }],
    ['a 401', { ok: false, status: 401 }],
    ['a 403 (the role changed)', { ok: false, status: 403 }],
  ])(
    '%s: the first batch, and a list starting over, say why too',
    async (_name, bad) => {
      const says =
        'The list could not be loaded. You may be signed out, or your access may have changed.';
      const first = setup(bad);
      await first.toggle(true);
      expect(first.body().textContent).toBe(`${says} Open the full list`);
      expect(first.status()).toBe(says);
      const later = setup();
      await later.toggle(true);
      later.answer({ ok: false, status: 400 });
      later.answer(bad);
      await later.more();
      expect(later.body().textContent).toBe(`${says} Open the full list`);
      expect(later.status()).toBe(says);
      expect(later.body().querySelector('a')?.getAttribute('href')).toBe(
        `https://example.test${FULL_LIST}`,
      );
    },
  );

  it('takes a web page whatever the case of its content type', async () => {
    const { toggle, body } = setup({ type: 'Text/HTML; Charset=UTF-8' });
    await toggle(true);
    expect(body().querySelector('table')).not.toBeNull();
  });

  it('opening again after a failure tries again', async () => {
    const { fetch, answer, toggle, status, body } = setup({ ok: false });
    await toggle(true);
    expect(body().querySelector('table')).toBeNull();
    answer({});
    await toggle(false);
    await toggle(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(body().querySelector('table.leaderboard')).not.toBeNull();
    expect(status()).toBe('Showing 20 of 64 hosts');
  });

  it('gives up after ten seconds, with the same message', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const window = openPage();
      // The page's own timers are jsdom's; hand it the faked ones.
      window.setTimeout = setTimeout;
      window.clearTimeout = clearTimeout;
      window.fetch = (_url: string, init: Abortable) =>
        new Promise((_resolve, rejectIt) => {
          init.signal.addEventListener('abort', () => {
            rejectIt(new Error('aborted'));
          });
        });
      window.eval(LEADERBOARD_SCRIPT.value);
      const fold = need(window.document.querySelector('details.all-hosts'));
      fold.open = true;
      // jsdom sends the toggle event itself, on a timer that is not faked.
      for (let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fold.querySelector('[role="status"]')?.textContent).toBe(
        'Getting the first 20 of 64 hosts…',
      );
      await vi.advanceTimersByTimeAsync(2);
      expect(fold.querySelector('[role="status"]')?.textContent).toBe(
        'The list could not be loaded.',
      );
      expect(fold.querySelector('.ui-collapsible-body a')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the leaderboard script: "Show 20 more"', () => {
  it('the first batch ends with the count and the button', async () => {
    const { toggle, rows, waiting, count, button, body } = setup();
    await toggle(true);
    expect(rows()).toHaveLength(20);
    expect(waiting()).toHaveLength(0);
    expect(count()).toBe('Showing 20 of 64 hosts');
    expect(button().hidden).toBe(false);
    expect(button().textContent).toBe('Show 20 more');
    expect(button().getAttribute('type')).toBe('button');
    expect(button().getAttribute('aria-disabled')).toBeNull();
    expect(body().querySelector('.more-err')?.hidden).toBe(true);
  });

  it('asks for the next batch by where it starts, and shows grey rows while it is on its way', async () => {
    const page = setup();
    const { fetch, answer, toggle, more, rows, waiting, button, status } = page;
    await toggle(true);
    answer('never');
    await more();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1] as [string, FetchInit];
    expect(url).toBe('/host/leaderboard/hosts?from=20');
    expect(init.credentials).toBe('same-origin');
    // The hosts already there stay; twenty grey rows follow them.
    expect(rows()).toHaveLength(20);
    expect(waiting()).toHaveLength(20);
    expect(button().textContent).toBe('Getting 20 more…');
    // Still a button, so focus stays on it; a second press asks nothing.
    expect(button().getAttribute('aria-disabled')).toBe('true');
    expect(status()).toBe('Getting 20 more hosts…');
    await more();
    await more();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(waiting()).toHaveLength(20);
  });

  it('adds the batch after the rows, says how many are shown, and keeps focus on the button', async () => {
    const page = setup();
    const { doc, answer, toggle, more, rows, waiting, count, button, status } =
      page;
    await toggle(true);
    answer({ body: batch(20, 40) });
    await more();
    expect(waiting()).toHaveLength(0);
    expect(
      Array.from(rows()).map((r) => r.querySelector('.c-place')?.textContent),
    ).toEqual(Array.from({ length: 40 }, (_x, i) => String(i + 1)));
    expect(count()).toBe('Showing 40 of 64 hosts');
    expect(status()).toBe('20 more hosts shown, 40 of 64');
    expect(button().textContent).toBe('Show 20 more');
    expect(button().getAttribute('aria-disabled')).toBeNull();
    // Focus stays where the host pressed: the next press needs no hunting.
    expect(doc.activeElement).toBe(button());
  });

  it('the last batch is as small as what is left, and then the button goes', async () => {
    const {
      fetch,
      answer,
      toggle,
      more,
      rows,
      waiting,
      count,
      button,
      status,
    } = setup();
    await toggle(true);
    answer({ body: batch(20, 40) });
    await more();
    answer({ body: batch(40, 60) });
    await more();
    expect(button().textContent).toBe('Show 4 more');
    answer('never');
    await more();
    expect(waiting()).toHaveLength(4);
    expect(button().textContent).toBe('Getting 4 more…');
    expect((fetch.mock.calls[3] as [string])[0]).toBe(
      '/host/leaderboard/hosts?from=60',
    );
    // That one never answered; a board of 44 ends on its third batch.
    const short = setup({ body: batch(0, 20, 44) });
    await short.toggle(true);
    short.answer({ body: batch(20, 40, 44) });
    await short.more();
    expect(short.button().textContent).toBe('Show 4 more');
    short.answer({ body: batch(40, 44, 44) });
    await short.more();
    expect(short.rows()).toHaveLength(44);
    expect(short.count()).toBe('All 44 hosts shown');
    expect(short.status()).toBe('4 more hosts shown, all 44 hosts shown');
    expect(short.button().hidden).toBe(true);
    // The button is gone, so focus goes to the line that says so.
    expect(short.doc.activeElement?.textContent).toBe('All 44 hosts shown');
    expect(short.doc.activeElement?.getAttribute('tabindex')).toBe('-1');
    expect(rows()).toHaveLength(60);
    expect(count()).toBe('Showing 60 of 64 hosts');
    expect(status()).toBe('Getting 4 more hosts…');
  });

  it('never shows a host twice, counts the rows on the page, and asks on from where the reply says', async () => {
    const { fetch, answer, toggle, more, rows, count, button, status } =
      setup();
    await toggle(true);
    // Two hosts the page has (19 and 20) slipped to 21st and 22nd: the reply
    // holds twenty hosts, eighteen of them new.
    answer({ body: moved(span(19, 38), 40, 64) });
    await more();
    const hosts = Array.from(rows()).map((r) => r.getAttribute('data-host'));
    expect(hosts).toHaveLength(38);
    expect(new Set(hosts).size).toBe(38);
    expect(count()).toBe('Showing 38 of 64 hosts');
    expect(status()).toBe('18 more hosts shown, 38 of 64');
    // The next batch starts where the server's list goes on, not at a count
    // of rows (the route refuses a start that is not a whole batch).
    expect(button().textContent).toBe('Show 20 more');
    answer('never');
    await more();
    expect((fetch.mock.calls[2] as [string])[0]).toBe(
      '/host/leaderboard/hosts?from=40',
    );
  });

  it('a batch of nothing but repeats says so, and the next press still moves on', async () => {
    const { fetch, answer, toggle, more, rows, count, status } = setup();
    await toggle(true);
    // The reply's `data-shown` decides, not how many rows it holds.
    answer({ body: moved(span(1, 18), 40, 64) });
    await more();
    expect(rows()).toHaveLength(20);
    expect(count()).toBe('Showing 20 of 64 hosts');
    expect(status()).toBe('0 more hosts shown, 20 of 64');
    answer('never');
    await more();
    expect((fetch.mock.calls[2] as [string])[0]).toBe(
      '/host/leaderboard/hosts?from=40',
    );
  });

  it('the end is reached with a repeat skipped, and does not claim every host is there', async () => {
    const { answer, toggle, more, rows, count, button, status, doc } = setup({
      body: batch(0, 20, 24),
    });
    await toggle(true);
    answer({ body: moved([20, 22, 23, 24], 24, 24) });
    await more();
    expect(rows()).toHaveLength(23);
    expect(count()).toBe('End of the list: 23 of 24 hosts shown');
    expect(status()).toBe(
      '3 more hosts shown. End of the list: 23 of 24 hosts shown',
    );
    expect(button().hidden).toBe(true);
    expect(doc.activeElement?.className).toBe('more-count');
  });

  it('starts the list over when the board got shorter than what is out', async () => {
    const { fetch, answer, toggle, more, rows, count, button, status, body } =
      setup();
    await toggle(true);
    // "Bad request": there is no host at that place any more.
    answer({ ok: false, status: 400 });
    answer({ body: batch(0, 12, 12) });
    await more();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((fetch.mock.calls[2] as [string])[0]).toBe(
      '/host/leaderboard/hosts',
    );
    expect(rows()).toHaveLength(12);
    expect(count()).toBe('All 12 hosts shown');
    expect(status()).toBe('All 12 hosts shown');
    expect(button().hidden).toBe(true);
    expect(body().textContent).not.toContain('Try again');
    expect(body().querySelector('.more-err:not([hidden])')).toBeNull();
  });

  // jsdom's click() moves no focus, like a tap or a click in Safari; the
  // cases that press with focus on the button focus it first, like the rest.
  describe('focus never moves the page', () => {
    const watched = (first: Reply = {}) => {
      const page = setup(first);
      const calls: { cls: string; options: unknown }[] = [];
      const proto = page.window.HTMLElement.prototype;
      const real = proto.focus;
      proto.focus = function focus(this: El, options?: object) {
        calls.push({ cls: this.className, options });
        real.call(this, options);
      };
      const still = () => {
        expect(calls.length).toBeGreaterThan(0);
        calls.forEach((call) => {
          expect(call.options).toEqual({ preventScroll: true });
        });
      };
      /** Presses with focus on the button, as a key or Chrome does. */
      const press = async () => {
        page.button().focus();
        calls.length = 0;
        await page.more();
      };
      return { ...page, calls, still, press };
    };

    it('opening the fold moves no focus', async () => {
      const { toggle, calls } = watched();
      await toggle(true);
      expect(calls).toEqual([]);
    });

    it('a batch, then the last one: focus is put down without scrolling to it', async () => {
      const { doc, answer, toggle, more, button, still, calls } = watched({
        body: batch(0, 20, 44),
      });
      await toggle(true);
      answer({ body: batch(20, 40, 44) });
      await more();
      still();
      expect(doc.activeElement).toBe(button());
      answer({ body: batch(40, 44, 44) });
      await more();
      still();
      expect(calls).toHaveLength(2);
      expect(doc.activeElement?.textContent).toBe('All 44 hosts shown');
    });

    it.each([
      ['a batch', batch(20, 40)],
      ['the last batch', batch(20, 24, 24)],
    ])(
      'focus the host moved elsewhere while %s was loading stays there',
      async (_name, body) => {
        const { doc, fetch, toggle, button, press } = watched();
        await toggle(true);
        let send: (value: unknown) => void = () => undefined;
        fetch.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              send = resolve;
            }),
        );
        await press();
        const link = need(doc.getElementById('name'));
        link.focus();
        send(reply({ body }));
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        expect(button().textContent).not.toContain('Getting');
        expect(doc.activeElement).toBe(link);
      },
    );

    it('Safari: a press puts focus on <main>, and that is not the host going elsewhere', async () => {
      const { doc, answer, toggle, more, button, still, calls } = watched();
      await toggle(true);
      const main = need(doc.getElementById('main'));
      answer({ body: batch(20, 40) });
      main.focus();
      calls.length = 0;
      await more();
      still();
      expect(doc.activeElement).toBe(button());
      answer({ ok: false, status: 400 });
      answer('reject');
      main.focus();
      calls.length = 0;
      await more();
      still();
      expect(doc.activeElement?.textContent).toBe('Open the full list');
    });

    it('starting over: on the waiting line, then on the button when the list is back', async () => {
      const { doc, answer, fetch, toggle, button, still, press } = watched();
      await toggle(true);
      let send: (value: unknown) => void = () => undefined;
      answer({ ok: false, status: 400 });
      fetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            send = resolve;
          }),
      );
      await press();
      expect(doc.activeElement?.textContent).toBe('Getting the list again…');
      send(reply({ body: batch(0, 20, 38) }));
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      expect(button().textContent).toBe('Show 18 more');
      expect(doc.activeElement).toBe(button());
      still();
    });

    it('starting over on a list with no more to show: on the line that says so', async () => {
      const { doc, answer, toggle, still, press } = watched();
      await toggle(true);
      answer({ ok: false, status: 400 });
      answer({ body: batch(0, 12, 12) });
      await press();
      expect(doc.activeElement?.textContent).toBe('All 12 hosts shown');
      still();
    });

    it.each<[string, Reply | 'reject']>([
      ['fails', 'reject'],
      ['is refused too', { ok: false, status: 400 }],
    ])(
      'starting over %s: one restart, then on the link to the full list',
      async (_name, second) => {
        const { doc, fetch, answer, toggle, body, still, press } = watched();
        await toggle(true);
        answer({ ok: false, status: 400 });
        answer(second);
        await press();
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(body().querySelector('table')).toBeNull();
        expect(doc.activeElement?.textContent).toBe('Open the full list');
        still();
      },
    );

    it('starting over leaves focus alone when the host is elsewhere', async () => {
      const { doc, answer, toggle, more } = watched();
      await toggle(true);
      const link = need(doc.getElementById('name'));
      link.focus();
      answer({ ok: false, status: 400 });
      answer('reject');
      await more();
      expect(doc.activeElement).toBe(link);
    });

    it('opening again after a failed restart moves no focus', async () => {
      const { doc, answer, toggle, press, calls } = watched();
      await toggle(true);
      answer({ ok: false, status: 400 });
      answer('reject');
      await press();
      answer({});
      need(doc.activeElement).blur();
      calls.length = 0;
      await toggle(false);
      await toggle(true);
      expect(doc.querySelector('.more-hosts button')?.hidden).toBe(false);
      expect(calls).toEqual([]);
    });

    describe('a list that starts over is brought into view', () => {
      /** The page as if everything in it were at this height. */
      const at = (top: number) => {
        const page = watched();
        const seen: string[] = [];
        const how: unknown[] = [];
        const proto = page.window.HTMLElement.prototype;
        proto.getBoundingClientRect = () => ({ top, bottom: top + 20 });
        proto.scrollIntoView = function scrollIntoView(
          this: El,
          options?: object,
        ) {
          how.push(options);
          seen.push(this.textContent ?? '');
        };
        return { ...page, seen, how };
      };

      it.each([-1750, 5000])(
        'off screen (at %i): the waiting line, then the button',
        async (top) => {
          const { answer, toggle, press, seen } = at(top);
          await toggle(true);
          answer({ ok: false, status: 400 });
          answer({ body: batch(0, 20, 38) });
          await press();
          expect(seen).toEqual(['Getting the list again…', 'Show 18 more']);
        },
      );

      it('off screen, and starting over fails: the link', async () => {
        const { answer, toggle, press, seen } = at(-1750);
        await toggle(true);
        answer({ ok: false, status: 400 });
        answer('reject');
        await press();
        expect(seen).toEqual(['Getting the list again…', 'Open the full list']);
      });

      it('under the bars at the bottom of a phone counts as off screen, and it goes there at once', async () => {
        // jsdom's window is 768 high; the bars take up to 130 of it.
        const { answer, toggle, press, seen, how } = at(768 - 100);
        await toggle(true);
        answer({ ok: false, status: 400 });
        answer({ body: batch(0, 20, 38) });
        await press();
        expect(seen).toEqual(['Getting the list again…', 'Show 18 more']);
        // At once: a page that glides would be measured on its way.
        const once = { block: 'center', behavior: 'instant' };
        expect(how).toEqual([once, once]);
        // Just above the bars is on screen.
        const clear = at(768 - 130 - 20);
        await clear.toggle(true);
        clear.answer({ ok: false, status: 400 });
        clear.answer({ body: batch(0, 20, 38) });
        await clear.press();
        expect(clear.seen).toEqual([]);
      });

      it('on screen: the page stays', async () => {
        const { answer, toggle, press, seen } = at(300);
        await toggle(true);
        answer({ ok: false, status: 400 });
        answer({ body: batch(0, 20, 38) });
        await press();
        expect(seen).toEqual([]);
      });

      it('not when the host went elsewhere, or closed the fold', async () => {
        const { doc, answer, toggle, more, seen } = at(-1750);
        await toggle(true);
        need(doc.getElementById('name')).focus();
        answer({ ok: false, status: 400 });
        answer('reject');
        await more();
        expect(seen).toEqual([]);
        const shut = at(-1750);
        await shut.toggle(true);
        shut.answer({ ok: false, status: 400 });
        shut.answer('reject');
        shut.button().click();
        await shut.toggle(false);
        expect(shut.fetch).toHaveBeenCalledTimes(3);
        expect(shut.seen).toEqual([]);
      });

      it('never for a batch, the last one, or a failed one', async () => {
        const { answer, toggle, press, seen } = at(-1750);
        await toggle(true);
        answer('reject');
        await press();
        answer({ body: batch(20, 40, 44) });
        await press();
        answer({ body: batch(40, 44, 44) });
        await press();
        expect(seen).toEqual([]);
      });
    });

    it('a first batch that fails moves no focus', async () => {
      const { doc, fetch, toggle, calls } = watched();
      fetch.mockReset();
      fetch.mockRejectedValueOnce(new Error('offline'));
      await toggle(true);
      expect(doc.querySelector('details.all-hosts a')).not.toBeNull();
      expect(calls).toEqual([]);
    });
  });

  it.each<[string, Reply | 'reject']>([
    ['a failed request', 'reject'],
    ['an error status', { ok: false }],
    [
      'a 200 that is the sign-in page',
      { body: '<html><h1>Sign in</h1></html>' },
    ],
    ['a table with no rows', { body: batch(20, 20) }],
  ])(
    '%s: the rows stay, it says so, and "Try again" asks again',
    async (_name, bad) => {
      const page = setup();
      const {
        fetch,
        answer,
        toggle,
        more,
        rows,
        waiting,
        count,
        button,
        status,
      } = page;
      await toggle(true);
      answer(bad);
      await more();
      expect(rows()).toHaveLength(20);
      expect(waiting()).toHaveLength(0);
      const err = need(page.body().querySelector('.more-err'));
      expect(err.hidden).toBe(false);
      expect(err.textContent).toBe('Could not get more hosts.');
      expect(status()).toBe('Could not get more hosts.');
      expect(count()).toBe('Showing 20 of 64 hosts');
      expect(button().textContent).toBe('Try again');
      expect(button().getAttribute('aria-disabled')).toBeNull();
      answer({ body: batch(20, 40) });
      await more();
      expect((fetch.mock.calls[2] as [string])[0]).toBe(
        '/host/leaderboard/hosts?from=20',
      );
      expect(rows()).toHaveLength(40);
      expect(err.hidden).toBe(true);
      expect(button().textContent).toBe('Show 20 more');
    },
  );

  it.each<[string, Reply]>([
    ['a redirected reply (the session ended)', { redirected: true }],
    ['a 401', { ok: false, status: 401 }],
    ['a 403 (the role changed)', { ok: false, status: 403 }],
  ])(
    '%s: says why, with the link to the full list beside it',
    async (_name, bad) => {
      const { answer, toggle, more, rows, body, button, status } = setup();
      await toggle(true);
      answer(bad);
      await more();
      const says =
        'Could not get more hosts. You may be signed out, or your access may have changed.';
      const err = need(body().querySelector('.more-err'));
      expect(err.hidden).toBe(false);
      expect(err.textContent).toBe(`${says} Open the full list`);
      expect(err.querySelector('a')?.getAttribute('href')).toBe(
        `https://example.test${FULL_LIST}`,
      );
      expect(status()).toBe(says);
      expect(rows()).toHaveLength(20);
      // Signed in again in another tab, the button works.
      expect(button().textContent).toBe('Try again');
      // Another kind of failure after it: no link left over.
      answer('reject');
      await more();
      expect(err.textContent).toBe('Could not get more hosts.');
      expect(err.querySelector('a')).toBeNull();
      answer({ body: batch(20, 40) });
      await more();
      expect(err.hidden).toBe(true);
      expect(rows()).toHaveLength(40);
    },
  );

  it('does not say "All" at the end when the number of hosts changed on the way', async () => {
    const { answer, toggle, more, rows, count, status } = setup();
    await toggle(true);
    answer({ body: batch(20, 40) });
    await more();
    // One host left the board: 63 rows, but one may be the host who left
    // and another may be missing.
    answer({ body: batch(40, 60, 63) });
    await more();
    expect(count()).toBe('Showing 60 of 63 hosts');
    answer({ body: batch(60, 63, 63) });
    await more();
    expect(rows()).toHaveLength(63);
    expect(count()).toBe('End of the list: 63 hosts shown');
    expect(status()).toBe(
      '3 more hosts shown. End of the list: 63 hosts shown',
    );
  });

  it('a list that started over is whole again, and says "All"', async () => {
    const { answer, toggle, more, count } = setup();
    await toggle(true);
    answer({ body: batch(20, 40, 41) });
    await more();
    answer({ ok: false, status: 400 });
    answer({ body: batch(0, 20, 24) });
    await more();
    answer({ body: batch(20, 24, 24) });
    await more();
    expect(count()).toBe('All 24 hosts shown');
  });

  it('while starting over: grey rows only, no button, no old error; then the button works again', async () => {
    const page = setup();
    const { fetch, answer, toggle, more, rows, waiting, button, body, count } =
      page;
    await toggle(true);
    answer('reject');
    await more();
    expect(body().querySelector('.more-err')?.hidden).toBe(false);
    answer({ ok: false, status: 400 });
    let send: (value: unknown) => void = () => undefined;
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          send = resolve;
        }),
    );
    await more();
    expect(rows()).toHaveLength(0);
    expect(waiting()).toHaveLength(20);
    expect(button().hidden).toBe(true);
    expect(body().querySelector('.more-err')?.hidden).toBe(true);
    expect(count()).toBe('Getting the list again…');
    send(reply({ body: batch(0, 20, 38) }));
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    expect(waiting()).toHaveLength(0);
    answer({ body: batch(20, 38, 38) });
    await more();
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(rows()).toHaveLength(38);
  });

  it('a board with no number in its link still loads, and counts from the reply', async () => {
    const window = openPage();
    const link = need(window.document.querySelector('p.table-toggle a'));
    link.textContent = 'Show all hosts';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply({ body: batch(0, 20, 31) }));
    window.fetch = fetch;
    window.eval(LEADERBOARD_SCRIPT.value);
    const fold = need(window.document.querySelector('details.all-hosts'));
    fold.open = true;
    expect(fold.querySelector('summary')?.textContent).toBe('All hosts');
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    expect(fold.querySelector('.more-count')?.textContent).toBe(
      'Showing 20 of 31 hosts',
    );
    expect(fold.querySelector('.more-hosts button')?.textContent).toBe(
      'Show 11 more',
    );
  });
});

describe('the leaderboard script: a phone row', () => {
  const parts = () => {
    const kit = setup();
    const row = need(kit.doc.getElementById('row'));
    const button = need(row.querySelector('button.row-more'));
    const click = (el: El) => {
      el.dispatchEvent(
        new kit.window.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    };
    return { ...kit, row, button, click };
  };

  it('the button opens and closes the row, and says so', () => {
    const { row, button, click } = parts();
    click(button);
    expect(row.classList.contains('open')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    click(button);
    expect(row.classList.contains('open')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('the head script alone opens a row: the arrow works before the end of the page arrives', () => {
    const window = openPage();
    window.eval(LEADERBOARD_READY_SCRIPT.value);
    const doc = window.document;
    expect(doc.documentElement.classList.contains('lb-js')).toBe(true);
    const row = need(doc.getElementById('row'));
    const button = need(row.querySelector('button.row-more'));
    const click = () =>
      button.dispatchEvent(
        new window.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    click();
    expect(row.classList.contains('open')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    // The script at the end of the page then adds no second listener: one
    // click still changes the row once, and the fold is still built.
    window.fetch = vi.fn();
    window.eval(LEADERBOARD_SCRIPT.value);
    expect(doc.querySelector('details.all-hosts')).not.toBeNull();
    click();
    expect(row.classList.contains('open')).toBe(false);
    click();
    expect(row.classList.contains('open')).toBe(true);
    // Run twice (a page that carries it twice): still one listener.
    window.eval(LEADERBOARD_READY_SCRIPT.value);
    click();
    expect(row.classList.contains('open')).toBe(false);
  });

  it('a tap anywhere else on the row does the same', () => {
    const { doc, row, button, click } = parts();
    click(need(doc.querySelector('#row .c-events')));
    expect(row.classList.contains('open')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });

  it("the host's name is a link, not a way to open the row", () => {
    const { doc, row, button, click } = parts();
    click(need(doc.getElementById('name')));
    expect(row.classList.contains('open')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('where the button is hidden (a computer), a click on the row does nothing', () => {
    const { doc, row, button, click } = parts();
    need(doc.getElementById('more')).style.display = 'none';
    click(need(doc.querySelector('#row .c-events')));
    expect(row.classList.contains('open')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('runs once, however many times the page includes it', () => {
    const { window, row, button, click } = parts();
    window.eval(LEADERBOARD_SCRIPT.value);
    click(button);
    expect(row.classList.contains('open')).toBe(true);
  });
});
