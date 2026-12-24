import { describe, expect, it } from 'vitest';

import { foldName } from '../../src/web/routes/banReference.js';
import { PHOTO_CHECKS_SCRIPT } from '../../src/web/routes/photoChecksScript.js';

type Listener = (event: {
  preventDefault(): void;
  returnValue?: string;
}) => void;

function part<T extends object>(over: T) {
  const heard: Record<string, Listener> = {};
  return {
    hidden: false,
    textContent: '',
    ...over,
    addEventListener: (name: string, fn: Listener) => {
      heard[name] = fn;
    },
    /** Whether the page stopped what the browser would do. */
    fire: (name: string, more: { submitter?: unknown } = {}) => {
      let stopped = false;
      heard[name]?.({
        ...more,
        preventDefault: () => {
          stopped = true;
        },
      });
      return stopped;
    },
  };
}

/** The real script against a stubbed page: made-up names, all ticked. */
function harness(names: string[], broken: string[] = []) {
  const rows = names.map((name) => {
    const box = { checked: true, disabled: false };
    const lost = { hidden: true };
    const img = part({
      complete: broken.includes(name),
      naturalWidth: 0,
    });
    return {
      box,
      lost,
      img,
      hidden: false,
      getAttribute: () => foldName(name),
      querySelector: (sel: string) => {
        if (sel === 'img') {
          return img;
        }
        return sel.startsWith('input') ? box : lost;
      },
    };
  });
  const number = { textContent: '' };
  const save = { disabled: false };
  const wait = { textContent: '' };
  const clear = part({});
  const input = part({ value: '' });
  const find = { hidden: true, querySelector: () => input };
  const shown = { textContent: '' };
  const form = part({
    querySelectorAll: (sel: string) => {
      if (sel.startsWith('li')) {
        return rows;
      }
      return sel.startsWith('input') ? rows.map((row) => row.box) : [number];
    },
    querySelector: (sel: string) => {
      return sel === '[data-kp-wait]' ? wait : save;
    },
  });
  const parts: Record<string, unknown> = {
    'form[data-kp]': form,
    'a[data-kp-clear]': clear,
    '[data-kp-find]': find,
    '[data-kp-shown]': shown,
  };
  const window = part({});
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the page's own script text, run as the browser runs it
  const run = new Function('document', 'window', PHOTO_CHECKS_SCRIPT.value) as (
    ...args: unknown[]
  ) => void;
  run({ querySelector: (sel: string) => parts[sel] ?? null }, window);
  return { rows, number, save, wait, clear, input, find, shown, form, window };
}

const NAMES = ['Sample Alder Nguyen', 'Sample Élan Đào', 'Sample Plain Dao'];

describe('PHOTO_CHECKS_SCRIPT', () => {
  it('writes the number ticked and turns the button off at none', () => {
    const page = harness(NAMES);
    expect(page.number.textContent).toBe('3');
    page.rows[0].box.checked = false;
    page.form.fire('change');
    expect(page.number.textContent).toBe('2');
    expect(page.save.disabled).toBe(false);
    expect(page.clear.fire('click')).toBe(true);
    expect(page.number.textContent).toBe('0');
    expect(page.save.disabled).toBe(true);
  });

  it('Enter in a box, which presses the first button of the form, does nothing', () => {
    const page = harness(NAMES);
    expect(page.form.fire('submit', { submitter: {} })).toBe(true);
    expect(page.form.fire('submit', { submitter: page.save })).toBe(false);
  });

  it('unticks someone whose photo did not load, before or after it ran', () => {
    const page = harness(NAMES, [NAMES[1]]);
    expect(page.rows[1].box).toEqual({ checked: false, disabled: true });
    expect(page.rows[1].lost.hidden).toBe(false);
    expect(page.number.textContent).toBe('2');
    page.rows[2].img.fire('error');
    expect(page.rows[2].box).toEqual({ checked: false, disabled: true });
    expect(page.number.textContent).toBe('1');
    expect(page.rows[0].box).toEqual({ checked: true, disabled: false });
  });

  it('finds a name with or without its accents, and changes no tick', () => {
    const page = harness(NAMES);
    expect(page.find.hidden).toBe(false);
    page.input.value = '  dao ';
    page.input.fire('input');
    expect(page.rows.map((row) => row.hidden)).toEqual([true, false, false]);
    expect(page.shown.textContent).toContain('Showing 2 of 3 on this page.');
    expect(page.number.textContent).toBe('3');
    page.input.value = 'nobody';
    page.input.fire('input');
    expect(page.shown.textContent).toContain('Nobody on this page');
    page.input.value = '';
    page.input.fire('input');
    expect(page.shown.textContent).toBe('');
    expect(page.rows.some((row) => row.hidden)).toBe(false);
  });

  it('cannot be saved while a search hides anyone, and says how to go on', () => {
    const page = harness(NAMES);
    const search = (text: string) => {
      page.input.value = text;
      page.input.fire('input');
    };
    expect(page.wait.textContent).toBe('Nothing is saved yet.');
    search('dao');
    expect(page.save.disabled).toBe(true);
    expect(page.form.fire('submit')).toBe(true);
    expect(page.wait.textContent).toBe('Clear the search to save.');
    // Ticks and unticks made during the search are kept.
    page.rows[1].box.checked = false;
    page.form.fire('change');
    expect(page.save.disabled).toBe(true);
    search('');
    expect(page.save.disabled).toBe(false);
    expect(page.wait.textContent).toBe('Nothing is saved yet.');
    expect(page.rows.map((row) => row.box.checked)).toEqual([
      true,
      false,
      true,
    ]);
    // One that hides nobody is in nobody's way.
    search('sample');
    expect(page.save.disabled).toBe(false);
    expect(page.form.fire('submit')).toBe(false);
  });

  it('says how many a search hides are ticked, also after Untick all', () => {
    const page = harness(NAMES);
    page.input.value = 'dao';
    page.input.fire('input');
    expect(page.shown.textContent).toBe(
      'Showing 2 of 3 on this page. Ticked but not shown: 1.',
    );
    page.clear.fire('click');
    expect(page.shown.textContent).toBe('Showing 2 of 3 on this page.');
  });

  it('warns before changed ticks are lost, and not while saving', () => {
    const page = harness(NAMES);
    expect(page.window.fire('beforeunload')).toBe(false);
    page.form.fire('change');
    expect(page.window.fire('beforeunload')).toBe(true);
    expect(page.form.fire('submit')).toBe(false);
    expect(page.window.fire('beforeunload')).toBe(false);
    // A second press while the first is on its way.
    expect(page.form.fire('submit')).toBe(true);
    page.window.fire('pageshow');
    expect(page.form.fire('submit')).toBe(false);
  });

  it('sends nothing and stores nothing', () => {
    expect(PHOTO_CHECKS_SCRIPT.value).not.toMatch(
      /fetch|XMLHttp|sendBeacon|Storage|location|history|cookie|\\/,
    );
  });
});
