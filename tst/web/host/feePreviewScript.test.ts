/**
 * FEE_PREVIEW_SCRIPT and FEE_COPY_SCRIPT in jsdom, on the markup the pages
 * really render.
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import {
  savedView,
  setFeeBody,
  tellBody,
} from '../../../src/web/host/feePages.js';
import {
  FEE_COPY_SCRIPT,
  FEE_PREVIEW_SCRIPT,
} from '../../../src/web/host/hostScripts.js';
import { SAMPLE_HANDLES, sampleFee } from './feeFakes.js';

interface El {
  value: string;
  checked: boolean;
  hidden: boolean;
  textContent: string;
  innerHTML: string;
  click(): void;
  dispatchEvent(event: object): boolean;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
}
interface Win {
  document: El & { getElementById(id: string): El | null };
  eval(code: string): unknown;
  Event: new (type: string, init: object) => object;
  navigator: object;
}

/** The page body in a window, with the script run as it is served. */
function open(
  body: string,
  script: { value: string },
  prepare?: (win: Win) => void,
) {
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, {
    runScripts: 'outside-only',
  });
  const win = dom.window as Win;
  prepare?.(win);
  win.eval(script.value);
  const one = (selector: string) => {
    const found = win.document.querySelector(selector);
    if (!found) {
      throw new Error(`nothing matches ${selector}`);
    }
    return found;
  };
  return { win, one };
}

function setFeePage() {
  const { win, one } = open(
    setFeeBody({
      today: '2026-12-01',
      event: {
        id: '312000001',
        title: 'Sample noodle night',
        day: '2026-12-11',
        going: 3,
      },
      hostName: 'Sample Dee',
      csrfToken: 't',
      view: savedView(sampleFee(), SAMPLE_HANDLES),
      fee: sampleFee(),
      hasSavedHandles: true,
    }).value,
    FEE_PREVIEW_SCRIPT,
  );
  const preview = (selector: string) => one(`[data-fee-preview] ${selector}`);
  const type = (name: string, value: string) => {
    const input = one(`[name="${name}"]`);
    input.value = value;
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  };
  const tick = (name: string, on: boolean) => {
    const box = one(`[name="${name}"]`);
    box.checked = on;
    box.dispatchEvent(new win.Event('change', { bubbles: true }));
  };
  return { win, preview, type, tick };
}

describe('the set-fee preview', () => {
  it('typing an amount changes the preview', () => {
    const { preview, type } = setFeePage();
    const amount = preview('[data-preview-amount]');
    expect(amount.textContent).toBe('$15');
    type('amount', '20');
    expect(amount.textContent).toBe('$20');
    type('amount', '12.5');
    expect(amount.textContent).toBe('$12.50');
    type('amount', '$08.00');
    expect(amount.textContent).toBe('$8');
  });

  it('something that is not an amount leaves the last good one', () => {
    const { preview, type } = setFeePage();
    type('amount', '20');
    type('amount', '20 dollars <b>');
    expect(preview('[data-preview-amount]').innerHTML).toBe('$20');
    type('amount', '2x00');
    expect(preview('[data-preview-amount]').innerHTML).toBe('$20');
  });

  it('unticking Venmo removes its pill and shows the next way to pay', () => {
    const { preview, tick } = setFeePage();
    const pill = preview('[data-preview-method="venmo"]');
    expect(pill.hidden).toBe(false);
    expect(preview('[data-preview-handle-name]').textContent).toBe('Venmo');
    tick('venmo_on', false);
    expect(pill.hidden).toBe(true);
    expect(preview('[data-preview-handle-name]').textContent).toBe('PayPal');
    expect(preview('[data-preview-handle-value]').textContent).toBe(
      'paypal.me/sampledee',
    );
  });

  it('nothing ticked: no handle row', () => {
    const { preview, tick } = setFeePage();
    ['venmo_on', 'paypal_on', 'zelle_on'].forEach((name) => tick(name, false));
    expect(preview('[data-preview-handle]').hidden).toBe(true);
    tick('cashapp_on', true);
    expect(preview('[data-preview-handle]').hidden).toBe(false);
    expect(preview('[data-preview-handle-name]').textContent).toBe('Cash App');
  });

  it('what is typed is shown as text, never as markup', () => {
    const { win, preview, type } = setFeePage();
    type('covers', '<img src=x onerror=alert(1)>');
    type('venmo', '<b>x</b>');
    expect(preview('[data-preview-covers]').textContent).toBe(
      '<img src=x onerror=alert(1)>',
    );
    expect(win.document.querySelector('[data-fee-preview] img')).toBeNull();
    expect(
      win.document.querySelector('[data-preview-handle-value] b'),
    ).toBeNull();
  });

  it('shows the sample code, never a real one', () => {
    const { preview, type } = setFeePage();
    type('amount', '20');
    const text = preview('.card').textContent;
    expect(text.match(/1\.5GA [A-Z0-9]{4}/g)).toEqual(['1.5GA K7Q2']);
  });
});

describe('the Copy buttons on the text to paste', () => {
  const body = tellBody({
    event: {
      id: '312000001',
      title: 'Sample noodle night',
      eventUrl: 'https://www.meetup.com/sample-group/events/312000001/',
    },
    texts: { linkOnly: 'LINK\n\ntext', everything: 'ALL', reminder: 'REM' },
    hasHandles: true,
    saved: false,
  }).value;
  const buttons = (win: Win) => [
    ...win.document.querySelectorAll('button[data-copy-from]'),
  ];

  it('without a clipboard the buttons stay hidden and the text is there to select', () => {
    const { win } = open(body, FEE_COPY_SCRIPT);
    expect(buttons(win)).toHaveLength(3);
    expect(buttons(win).every((b) => b.hidden)).toBe(true);
    expect(win.document.getElementById('fee-tpl-link')?.textContent).toBe(
      'LINK\n\ntext',
    );
  });

  it('with one, a click copies exactly the text and says so', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const { win } = open(body, FEE_COPY_SCRIPT, (w) => {
      Object.defineProperty(w.navigator, 'clipboard', {
        value: { writeText },
      });
    });
    expect(buttons(win).every((b) => !b.hidden)).toBe(true);
    buttons(win)[0].click();
    expect(writeText).toHaveBeenCalledWith('LINK\n\ntext');
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(buttons(win)[0].textContent).toBe('Copied');
    buttons(win)[2].click();
    expect(writeText).toHaveBeenLastCalledWith('REM');
  });

  it('a clipboard that refuses says to copy by hand', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const { win } = open(body, FEE_COPY_SCRIPT, (w) => {
      Object.defineProperty(w.navigator, 'clipboard', {
        value: { writeText },
      });
    });
    buttons(win)[0].click();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(buttons(win)[0].textContent).toBe('Select the text and copy it');
  });
});
