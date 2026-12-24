import { describe, expect, it } from 'vitest';

import { BAN_REFERENCE_SCRIPT } from '../../src/web/pageKit.js';
import { foldName } from '../../src/web/routes/banReference.js';

/**
 * Runs the real script text against a stubbed Reference view: one card per
 * name (its key folded as the server folds it), the filter box holding
 * `typed`. Every name here is made up.
 */
function harness(names: string[], typed = '', missing: string[] = []) {
  const listeners: Record<string, () => void> = {};
  const input = {
    value: typed,
    addEventListener: (name: string, fn: () => void) => {
      listeners[name] = fn;
    },
  };
  const button = { hidden: false };
  const count = { textContent: 'server text' };
  const none = { hidden: true };
  const cards = names.map((name) => ({
    hidden: false,
    getAttribute: (attr: string) => {
      return attr === 'data-banref-key' ? foldName(name) : null;
    },
  }));
  const form = {
    querySelector: (sel: string) =>
      ({ 'input[name=q]': input, 'button[type=submit]': button })[sel] ?? null,
  };
  const list = { querySelectorAll: () => cards };
  const parts: Record<string, unknown> = {
    'form[data-banref-filter]': form,
    '[data-banref-list]': list,
    '[data-banref-count]': count,
    '[data-banref-none]': none,
  };
  const document = {
    querySelector: (sel: string) => {
      return missing.includes(sel) ? null : (parts[sel] ?? null);
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the page's own script text, run as the browser runs it
  const run = new Function('document', BAN_REFERENCE_SCRIPT.value) as (
    doc: unknown,
  ) => void;
  run(document);
  const type = (value: string) => {
    input.value = value;
    listeners.input?.();
  };
  const shown = () => names.filter((_, i) => !cards[i].hidden);
  return { button, count, none, type, shown, listeners };
}

const NAMES = ['Sample Alder Nguyen', 'Sample Élan Đào', 'Sample Plain Dao'];

describe('BAN_REFERENCE_SCRIPT', () => {
  it('hides the Filter button and keeps what the server rendered', () => {
    const page = harness(NAMES);
    expect(page.button.hidden).toBe(true);
    expect(page.shown()).toEqual(NAMES);
    expect(page.count.textContent).toBe('3 banned accounts');
    expect(page.none.hidden).toBe(true);
  });

  it('filters as you type, without regard to case or accents', () => {
    const page = harness(NAMES);
    page.type('ALDER');
    expect(page.shown()).toEqual(['Sample Alder Nguyen']);
    expect(page.count.textContent).toBe('1 of 3 banned accounts');
    page.type('  đÀo ');
    expect(page.shown()).toEqual(['Sample Élan Đào', 'Sample Plain Dao']);
    expect(page.count.textContent).toBe('2 of 3 banned accounts');
    page.type('elan  dao');
    expect(page.shown()).toEqual(['Sample Élan Đào']);
  });

  it('clearing the box shows every card again', () => {
    const page = harness(NAMES, 'alder');
    expect(page.shown()).toEqual(['Sample Alder Nguyen']);
    page.type('');
    expect(page.shown()).toEqual(NAMES);
    expect(page.count.textContent).toBe('3 banned accounts');
  });

  it('no match shows the no-match line and "0 of 3"', () => {
    const page = harness(NAMES);
    page.type('zzz');
    expect(page.shown()).toEqual([]);
    expect(page.none.hidden).toBe(false);
    expect(page.count.textContent).toBe('0 of 3 banned accounts');
    page.type('sam');
    expect(page.none.hidden).toBe(true);
  });

  it('one card is "1 banned account"', () => {
    expect(harness(['Sample Alder Nguyen']).count.textContent).toBe(
      '1 banned account',
    );
  });

  it('agrees with the server about every folded query', () => {
    const page = harness(NAMES);
    for (const q of ['É', 'Đ', 'NGUYỄN', 'ple  al', '\tdao']) {
      page.type(q);
      expect(page.shown()).toEqual(
        NAMES.filter((n) => foldName(n).includes(foldName(q))),
      );
    }
  });

  it.each([
    'form[data-banref-filter]',
    '[data-banref-list]',
    '[data-banref-count]',
    '[data-banref-none]',
  ])('does nothing when %s is not on the page (0 bans)', (sel) => {
    const page = harness(NAMES, '', [sel]);
    expect(page.button.hidden).toBe(false);
    expect(page.count.textContent).toBe('server text');
    expect(page.listeners.input).toBeUndefined();
  });

  it('uses no network, storage, markup writes or timers', () => {
    expect(BAN_REFERENCE_SCRIPT.value).not.toMatch(
      /fetch|XMLHttpRequest|sendBeacon|innerHTML|Storage|cookie|eval|setTimeout|location/,
    );
  });
});
