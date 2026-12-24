import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import {
  LEADERBOARD_READY_SCRIPT,
  LEADERBOARD_SCRIPT,
} from '../../../src/web/host/leaderboardPage.js';

const FULL_LIST = '/host/leaderboard?view=all&hosts=all';
const TABLE =
  '<table class="stack leaderboard"><tbody><tr><td>1</td></tr><tr><td>2</td></tr></tbody></table>';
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
  ok?: boolean;
  redirected?: boolean;
  type?: string | null;
  body?: string;
}

const reply = ({
  ok = true,
  redirected = false,
  type = 'text/html; charset=utf-8',
  body = TABLE,
}: Reply = {}) => ({
  ok,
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
  return { window, doc, fold, fetch, answer, toggle, status, body };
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
      2,
    );
    expect(status()).toBe('2 hosts listed');
    // Closing and opening again asks nothing more.
    await toggle(false);
    await toggle(true);
    await toggle(false);
    await toggle(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(body().querySelector('table.leaderboard')).not.toBeNull();
  });

  it('says it is loading while the reply is on its way, and a second open does not ask twice', async () => {
    const { fetch, toggle, status, body } = setup('never');
    await toggle(true);
    expect(status()).toBe('Getting the list…');
    expect(body().textContent).toBe('Getting the list…');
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
    expect(status()).toBe('2 hosts listed');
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
        'Getting the list…',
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
