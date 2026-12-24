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
const PAGE = `<body>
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
</body>`;

// The repo has no DOM types (and none for jsdom): only what these tests touch.
interface El {
  open: boolean;
  hidden: boolean;
  click(): void;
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
    ['a redirected reply (the session ended)', { redirected: true }],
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

  it('never shows a host twice when the order changed between batches', async () => {
    const { answer, toggle, more, rows, count, status } = setup();
    await toggle(true);
    // Hosts 19 and 20 slipped down a place each: the next batch starts
    // with them again.
    answer({ body: batch(18, 38) });
    await more();
    const places = Array.from(rows()).map((r) => r.getAttribute('data-host'));
    expect(places).toHaveLength(38);
    expect(new Set(places).size).toBe(38);
    expect(count()).toBe('Showing 38 of 64 hosts');
    expect(status()).toBe('18 more hosts shown, 38 of 64');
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

  it.each<[string, Reply | 'reject']>([
    ['a failed request', 'reject'],
    ['an error status', { ok: false }],
    ['a redirected reply (the session ended)', { redirected: true }],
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
