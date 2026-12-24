import { describe, expect, it } from 'vitest';

import { BAN_REFERENCE_SCRIPT } from '../../src/web/pageKit.js';
import {
  banReferenceCards,
  foldName,
} from '../../src/web/routes/banReference.js';
import { banIdentity, banRow } from './routes/pageFakes.js';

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
  const count = { textContent: 'server text' };
  const none = { hidden: true };
  const keys = names.map(foldName);
  const cards = names.map((_name, i) => ({
    hidden: false,
    getAttribute: (attr: string) => {
      return attr === 'data-banref-key' ? keys[i] : null;
    },
  }));
  // Rendered hidden: with scripts off there is no filter box at all.
  const box = {
    hidden: true,
    querySelector: (sel: string) => {
      return sel === 'input' ? input : null;
    },
  };
  const list = { querySelectorAll: () => cards };
  const parts: Record<string, unknown> = {
    'label[data-banref-filter]': box,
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
  return { box, count, none, type, shown, listeners, keys };
}

const NAMES = ['Sample Alder Nguyen', 'Sample Élan Đào', 'Sample Plain Dao'];

describe('BAN_REFERENCE_SCRIPT', () => {
  it('reveals the filter box and keeps what the server rendered', () => {
    const page = harness(NAMES);
    expect(page.box.hidden).toBe(false);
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

  it('finds a card by another name on it, but not by text running from one name into the next', () => {
    const page = harness(NAMES);
    // The server's key: every name folded, one per line.
    const [card] = banReferenceCards(
      [banRow({ id: 1, memberName: 'Sample Birch Tran' })],
      new Map([
        [1, [banIdentity({ banId: 1, kind: 'name', value: 'Birchy T' })]],
      ]),
    );
    expect(card.filterKey).toBe('sample birch tran\nbirchy t');
    page.keys[0] = card.filterKey;
    page.type('BIRCHY');
    expect(page.count.textContent).toBe('1 of 3 banned accounts');
    page.type('tran birchy');
    expect(page.count.textContent).toBe('0 of 3 banned accounts');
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
    for (const q of [
      'É',
      'Đ',
      'NGUYỄN',
      'ple  al',
      '\tdao',
      'ple\u00a0al',
      'ple\u3000al',
      'ple\u2003\u2028al',
      '\ufeffdao\ufeff',
      'ple\u1680al',
      'sam\u0000ple',
      '\u0000',
    ]) {
      page.type(q);
      expect(page.shown(), JSON.stringify(q)).toEqual(
        NAMES.filter((n) => foldName(n).includes(foldName(q))),
      );
    }
  });

  it.each([
    'label[data-banref-filter]',
    '[data-banref-list]',
    '[data-banref-count]',
    '[data-banref-none]',
  ])('does nothing when %s is not on the page (0 bans)', (sel) => {
    const page = harness(NAMES, '', [sel]);
    expect(page.box.hidden).toBe(true);
    expect(page.count.textContent).toBe('server text');
    expect(page.listeners.input).toBeUndefined();
  });

  it('a space typed as NBSP or an ideographic space still matches', () => {
    const page = harness(NAMES);
    page.type('sample\u00a0alder');
    expect(page.shown()).toEqual(['Sample Alder Nguyen']);
    page.type('plain\u3000dao');
    expect(page.shown()).toEqual(['Sample Plain Dao']);
  });

  it('has no form, no submit and no address: what is typed stays in the box', () => {
    expect(BAN_REFERENCE_SCRIPT.value).not.toMatch(
      /form|submit|history|pushState|replaceState|href|URL/,
    );
  });

  it('uses no network, storage, markup writes or timers', () => {
    expect(BAN_REFERENCE_SCRIPT.value).not.toMatch(
      /fetch|XMLHttpRequest|sendBeacon|innerHTML|Storage|cookie|eval|setTimeout|location/,
    );
  });
});
