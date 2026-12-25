/** PAID_LIST_SCRIPT in jsdom, on the markup the page really renders. */
import { describe, expect, it, vi } from 'vitest';

import { afterEvent } from '../../../src/lib/fees/afterEvent.js';
import { buildPaidList } from '../../../src/lib/fees/paidList.js';
import { buildEventRsvps } from '../../../src/lib/fees/rsvpRead.js';
import type { FeePayment } from '../../../src/lib/repositories/postgresEventFeeRepository.js';
import { PAID_LIST_SCRIPT } from '../../../src/web/host/hostScripts.js';
import {
  PaidListPageInput,
  paidListAnswer,
  paidListBody,
  paidListPart,
} from '../../../src/web/host/paidListPage.js';
import { El, Win, windowOf } from './checkinDom.js';
import { EVENT_ID, sampleFee } from './feeFakes.js';
import {
  LIST_NOW,
  PAID_EVENT,
  PAID_PAYMENTS,
  changed,
} from './paidListWorld.js';

const IVY = '6010';
const JO = '6011';
/** Paid, and no longer going. */
const PAT = '6012';

const inputOf = (payments: FeePayment[]): PaidListPageInput => ({
  methods: sampleFee().methods,
  event: { id: EVENT_ID, title: 'Sample noodle night', day: '2026-12-11' },
  amountCents: 1500,
  list: buildPaidList(sampleFee(), payments, buildEventRsvps(PAID_EVENT)),
  csrfToken: 'token',
  now: LIST_NOW,
  reminder: 'Reminder: pay here',
  canChange: true,
  offline: false,
});
const withPaid = (...ids: string[]) =>
  PAID_PAYMENTS.map((p) => {
    if (!ids.includes(p.meetupMemberId)) {
      return p;
    }
    return {
      ...p,
      state: 'paid' as const,
      amountCents: 1500,
      settledAt: LIST_NOW,
    };
  });
const answer = (body: object, status = 200) => ({
  status,
  redirected: false,
  headers: { get: () => 'application/json; charset=utf-8' },
  json: async () => body,
});
const page = (status: number, redirected = false) => ({
  status,
  redirected,
  headers: { get: () => 'text/html' },
});
const saved = (...ids: string[]) =>
  answer({
    ok: true,
    message: 'Sample marked paid',
    undo: { expect: 'paid', amount: '1500', people: '1', version: '1' },
    list: paidListPart(inputOf(withPaid(...ids))).value,
  });

/** The answer to Mark paid for Kit, with `more` changed too. */
const KIT = '6020';
const markedPaid = (over: Partial<FeePayment> = {}, ok = true) =>
  answer({
    ok,
    message: 'Sample Kit marked paid',
    undo: { expect: 'paid', amount: '1500', people: '1', version: '1' },
    list: paidListPart(
      inputOf(
        changed(KIT, {
          state: 'paid',
          amountCents: 1500,
          settledAt: LIST_NOW,
          ...over,
        }),
      ),
    ).value,
  });

function open(
  options: {
    calm?: boolean;
    clipboard?: object;
    input?: PaidListPageInput;
  } = {},
) {
  const win = windowOf(
    paidListBody(options.input ?? inputOf(PAID_PAYMENTS)).value,
    `https://site.test/host/fee/paid?event=${EVENT_ID}`,
  );
  const waiting: Array<(value: unknown) => void> = [];
  const fetch = vi.fn(
    (_url: string, _init: { body: string; headers: Record<string, string> }) =>
      new Promise((resolve) => {
        waiting.push(resolve);
      }),
  );
  Object.assign(win, {
    fetch,
    matchMedia: () => ({ matches: options.calm ?? false }),
  });
  if (options.clipboard) {
    Object.defineProperty(win.navigator, 'clipboard', {
      value: options.clipboard,
    });
  }
  win.eval(PAID_LIST_SCRIPT.value);
  const row = (id: string) =>
    win.document.querySelector(`[data-pl-row="${id}"]`);
  /** The main button of a row. */
  const button = (id: string) => row(id).querySelector('.act button');
  /** What tapping the name opens, and a button in it by its key. */
  const panel = (id: string) => row(id).querySelector('details');
  const inner = (id: string, key: string) =>
    row(id).querySelector(`form[data-pl-tick="${key}"] button`);
  return {
    win,
    fetch,
    row,
    button,
    panel,
    inner,
    answerWith: (value: unknown) => waiting.shift()?.(value),
    toast: () => win.document.querySelector('[data-pl-toast]'),
    /** The heading above a person's row. */
    groupOf: (id: string) =>
      row(id)
        .closest('[data-pl-group]')
        .querySelector('h2')
        .textContent?.replace(/\s+/g, ' ')
        .trim(),
  };
}
const sent = (fetch: { mock: { calls: unknown[][] } }, at: number) =>
  Object.fromEntries(
    new URLSearchParams((fetch.mock.calls[at][1] as { body: string }).body),
  );
const after = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
/**
 * A press by finger or mouse. el.click() is the keyboard's: a browser gives
 * the click that Enter or Space makes a detail of 0.
 */
const tap = (win: Win, el: El | null) => {
  const { MouseEvent } = win as unknown as { MouseEvent: Win['Event'] };
  el?.dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
  );
};
const pageAlive = (win: Win) => win.document.querySelector('h1') !== null;

describe('PAID_LIST_SCRIPT', () => {
  it('Confirm sends one request; only that button waits; a second press sends nothing', async () => {
    const { win, fetch, button } = open();
    button(IVY).click();
    expect(button(IVY).textContent).toBe('Saving');
    expect(button(JO).textContent?.trim()).toBe('Confirm');
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0][0]).toBe('/host/fee/paid/tick');
    expect(fetch.mock.calls[0][1].headers.Accept).toBe('application/json');
    expect(sent(fetch, 0)).toEqual({
      _csrf: 'token',
      event: EVENT_ID,
      member: IVY,
      action: 'confirm',
      expect: 'says_paid',
      amount: '1500',
      people: '1',
      version: '0',
    });
    expect(pageAlive(win)).toBe(true);
  });

  it('when it worked: the row glows where it is, then moves to Paid with the new counts', async () => {
    const { win, row, button, groupOf, answerWith, toast, fetch } = open();
    button(IVY).focus();
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(saved(IVY));
    await vi.waitFor(() => expect(row(IVY).className).toContain('pl-flash'));
    expect(groupOf(IVY)).toBe('Say they paid 2');
    expect(row(IVY).textContent).toContain('Paid');
    await vi.waitFor(() => expect(groupOf(IVY)).toBe('Paid · 8'));
    expect(row(IVY).className).not.toContain('pl-flash');
    expect(win.document.body.textContent).toContain('8 of 12');
    expect(toast().textContent).toBe('Sample marked paidUndo');
    // The keyboard stays with the person who was pressed.
    expect(win.document.activeElement).toBe(button(IVY));
  });

  it('with reduced motion nothing glows or slides', async () => {
    const { win, row, button, groupOf, answerWith, fetch } = open({
      calm: true,
    });
    const animate = vi.fn();
    (
      win as unknown as { Element: { prototype: { animate: unknown } } }
    ).Element.prototype.animate = animate;
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(saved(IVY));
    await vi.waitFor(() => expect(groupOf(IVY)).toBe('Paid · 8'));
    expect(row(IVY).className).not.toContain('pl-flash');
    expect(animate).not.toHaveBeenCalled();
  });

  it('two people pressed: sent one after the other, and the second keeps waiting through the first answer', async () => {
    const { button, groupOf, answerWith, fetch } = open({ calm: true });
    button(IVY).click();
    button(JO).click();
    expect(button(JO).textContent).toBe('Saving');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    answerWith(saved(IVY));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(sent(fetch, 1).member).toBe(JO);
    expect(groupOf(IVY)).toBe('Paid · 8');
    expect(button(JO).textContent).toBe('Saving');
    answerWith(saved(IVY, JO));
    await vi.waitFor(() => expect(groupOf(JO)).toBe('Paid · 9'));
  });

  it('a row that had changed: the fresh list and the message, no glow, no Undo', async () => {
    const { row, button, answerWith, toast, fetch } = open();
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(
      answer(
        {
          ok: false,
          message: 'That row had already changed.',
          undo: null,
          list: paidListPart(inputOf(withPaid(IVY))).value,
        },
        409,
      ),
    );
    await vi.waitFor(() =>
      expect(toast().textContent).toBe('That row had already changed.'),
    );
    expect(row(IVY).textContent).toContain('Paid');
    expect(row(IVY).className).not.toContain('pl-flash');
  });

  it.each([
    [page(429), 'Wait a minute'],
    [page(403), 'You may be signed out'],
    [page(200, true), 'You may be signed out'],
    [page(503), 'That was not saved'],
  ])(
    'refused (case %#): the button comes back and it says so',
    async (reply, said) => {
      const { button, answerWith, toast, fetch } = open();
      button(IVY).click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      answerWith(reply);
      await vi.waitFor(() => expect(toast().textContent).toContain(said));
      expect(button(IVY).textContent?.trim()).toBe('Confirm');
      button(IVY).click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    },
  );

  it('no answer: never says it was not saved', async () => {
    const { button, toast, fetch } = open();
    fetch.mockRejectedValueOnce(new Error('offline'));
    button(IVY).click();
    await vi.waitFor(() =>
      expect(toast().textContent).toContain('may not be saved'),
    );
    expect(button(IVY).textContent?.trim()).toBe('Confirm');
  });

  it("the message's Undo sends that person's undo", async () => {
    const { button, answerWith, toast, fetch } = open({ calm: true });
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(saved(IVY));
    await vi.waitFor(() =>
      expect(toast().querySelector('button')).not.toBeNull(),
    );
    await after(750);
    toast().querySelector('button')?.click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(sent(fetch, 1)).toMatchObject({
      member: IVY,
      action: 'undo',
      expect: 'paid',
    });
  });

  it('the message can undo a press whose row now offers something else', async () => {
    const { answerWith, toast, fetch, button } = open({ calm: true });
    button(PAT).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(
      answer({
        ok: true,
        message: 'Sample marked paid',
        undo: {
          expect: 'refunded',
          amount: '1500',
          people: '1',
          version: '7',
        },
        // The row keeps another button than Undo.
        list: paidListPart(inputOf(PAID_PAYMENTS)).value,
      }),
    );
    await vi.waitFor(() =>
      expect(toast().querySelector('button')).not.toBeNull(),
    );
    await after(750);
    toast().querySelector('button')?.click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(sent(fetch, 1)).toMatchObject({
      _csrf: 'token',
      member: PAT,
      action: 'undo',
      expect: 'refunded',
      amount: '1500',
      people: '1',
      version: '7',
    });
  });

  it.each([
    ['while the row glows', false, 0],
    ['just after its button changed', true, 0],
    ['just after the row moved', false, 400],
  ])(
    'the second press of a double press, %s, does not undo the first',
    async (_name, calm, later) => {
      const { win, row, button, answerWith, fetch } = open({ calm });
      button(IVY).focus();
      button(IVY).click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      answerWith(saved(IVY));
      await vi.waitFor(() =>
        expect(button(IVY).textContent?.trim()).toBe('Undo'),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, later);
      });
      // Enter on the focused button is a click too: the same way in.
      expect(win.document.activeElement).toBe(button(IVY));
      button(IVY).click();
      expect(button(IVY).textContent?.trim()).toBe('Undo');
      expect(row(IVY).textContent).toContain('Paid');
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      // Other rows are not held up, and the focus is free to go there.
      button(JO).focus();
      expect(win.document.activeElement).toBe(button(JO));
      button(JO).click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(sent(fetch, 1).member).toBe(JO);
    },
  );

  it.each([
    ['with motion', false],
    ['with reduced motion', true],
  ])(
    "%s: the message's Undo does nothing as it appears, stays, and works a moment later",
    async (_name, calm) => {
      const { win, button, answerWith, toast, fetch } = open({ calm });
      tap(win, button(IVY));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      answerWith(saved(IVY));
      await vi.waitFor(() =>
        expect(toast().querySelector('button')).not.toBeNull(),
      );
      const undo = toast().querySelector('button');
      tap(win, undo);
      await after(400);
      tap(win, undo);
      undo?.click();
      await after(50);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(toast().textContent).toBe('Sample marked paidUndo');
      await after(400);
      tap(win, undo);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(sent(fetch, 1)).toMatchObject({ member: IVY, action: 'undo' });
    },
  );

  it("the second tap on the message's Undo does not press the row under it", async () => {
    const { win, button, answerWith, toast, fetch } = open({ calm: true });
    tap(win, button(IVY));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(saved(IVY));
    await vi.waitFor(() =>
      expect(toast().querySelector('button')).not.toBeNull(),
    );
    await after(750);
    tap(win, toast().querySelector('button'));
    // The message is gone, so the same spot is now a row.
    tap(win, button(JO));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await after(50);
    expect(sent(fetch, 1)).toMatchObject({ member: IVY, action: 'undo' });
    expect(button(JO).textContent?.trim()).toBe('Confirm');
  });

  it.each([
    ['with motion', false],
    ['with reduced motion', true],
  ])(
    '%s: after the list changed, a tap on any row does nothing for a moment; the keyboard is free',
    async (_name, calm) => {
      const { win, button, groupOf, answerWith, fetch } = open({ calm });
      tap(win, button(IVY));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      answerWith(saved(IVY));
      await vi.waitFor(() => expect(groupOf(IVY)).toBe('Paid · 8'));
      // Jo's row is now where Ivy's was: the second tap lands on it.
      tap(win, button(JO));
      await after(400);
      tap(win, button(JO));
      tap(win, button('6020'));
      await after(50);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(button(JO).textContent?.trim()).toBe('Confirm');
      button(JO).click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(sent(fetch, 1).member).toBe(JO);
      await after(400);
      tap(win, button('6020'));
      answerWith(saved(IVY, JO));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
      expect(sent(fetch, 2).member).toBe('6020');
    },
  );

  it('the list also holds taps after a refused press that changed it', async () => {
    const { win, button, answerWith, toast, fetch } = open();
    tap(win, button(IVY));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(
      answer(
        {
          ok: false,
          message: 'That row had already changed.',
          undo: null,
          list: paidListPart(inputOf(withPaid(IVY))).value,
        },
        409,
      ),
    );
    await vi.waitFor(() => expect(toast().textContent).toContain('already'));
    tap(win, button(JO));
    await after(50);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a moment later Undo works by the row', async () => {
    const { button, answerWith, fetch } = open({ calm: true });
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(saved(IVY));
    await vi.waitFor(() =>
      expect(button(IVY).textContent?.trim()).toBe('Undo'),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 900);
    });
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(sent(fetch, 1)).toMatchObject({ member: IVY, action: 'undo' });
  });

  it('holding Enter down is one press', () => {
    const { win, button } = open();
    const keydown = (key: string, repeat: boolean) => {
      const event = Object.assign(
        new win.Event('keydown', { bubbles: true, cancelable: true }),
        { key, repeat },
      );
      button(IVY).dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(keydown('Enter', false)).toBe(false);
    expect(keydown('Enter', true)).toBe(true);
    // Never the keys that move on.
    expect(keydown('Tab', true)).toBe(false);
  });

  it('refused and the list cannot be read: the button comes back, never "Saved"', async () => {
    const { button, answerWith, toast, fetch } = open();
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(answer({ ok: false, message: 'It had changed.' }, 409));
    await vi.waitFor(() => expect(toast().textContent).toBe('It had changed.'));
    expect(button(IVY).textContent?.trim()).toBe('Confirm');
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });

  it('Mark paid: the row stays where it is, opens and asks how; the answer moves it', async () => {
    const { win, row, button, panel, inner, groupOf, answerWith, fetch } = open(
      { calm: true },
    );
    button(KIT).focus();
    button(KIT).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(markedPaid());
    await vi.waitFor(() => expect(row(KIT).textContent).toContain('Paid'));
    // Still first under Not paid yet, whose count is right already.
    expect(groupOf(KIT)).toBe('Not paid yet · 2');
    expect(panel(KIT)?.hasAttribute('open')).toBe(true);
    expect(win.document.body.textContent).toContain('8 of 12');
    expect(win.document.activeElement).toBe(button(KIT));
    // The second press of a double press does nothing here either.
    inner(KIT, 'how-cash')?.click();
    await after(50);
    expect(fetch).toHaveBeenCalledTimes(1);
    await after(750);
    inner(KIT, 'how-cash')?.focus();
    inner(KIT, 'how-cash')?.click();
    expect(inner(KIT, 'how-cash')?.textContent).toBe('Saving');
    expect(button(KIT).textContent?.trim()).toBe('Undo');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(sent(fetch, 1)).toMatchObject({
      member: KIT,
      action: 'how',
      expect: 'paid',
      method: 'cash',
      seen: '',
    });
    answerWith(
      answer({
        ok: true,
        message: 'Saved',
        undo: null,
        list: paidListPart(
          inputOf(
            changed(KIT, {
              state: 'paid',
              amountCents: 1500,
              settledAt: LIST_NOW,
              method: 'cash',
            }),
          ),
        ).value,
      }),
    );
    await vi.waitFor(() => expect(groupOf(KIT)).toBe('Paid · 8'));
    expect(panel(KIT)?.hasAttribute('open')).toBe(false);
    // The button they pressed is folded away: the name has the focus.
    expect(win.document.activeElement).toBe(row(KIT).querySelector('summary'));
  });

  it('skipping "Paid how?": the next press on somebody else moves the row', async () => {
    const { button, groupOf, answerWith, fetch } = open({ calm: true });
    button(KIT).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(markedPaid());
    await vi.waitFor(() => expect(groupOf(KIT)).toBe('Not paid yet · 2'));
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    answerWith(markedPaid());
    await vi.waitFor(() => expect(groupOf(KIT)).toBe('Paid · 8'));
  });

  it('the last unpaid person stays in place too', async () => {
    const { button, groupOf, answerWith, fetch } = open({ calm: true });
    button(KIT).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const list = paidListPart(
      inputOf(
        changed(KIT, {
          state: 'paid',
          amountCents: 1500,
          settledAt: LIST_NOW,
        }),
      ),
    ).value.replace(/<div data-pl-group="not-paid".*?<\/ul>\s*<\/div>/s, '');
    expect(list).not.toContain('data-pl-group="not-paid"');
    answerWith(answer({ ok: true, message: 'Saved', undo: null, list }));
    await vi.waitFor(() => expect(groupOf(KIT)).toMatch(/^Not paid yet/));
  });

  it('a press behind the name keeps other open rows open, and closes its own', async () => {
    const { button, panel, inner, answerWith, fetch } = open({ calm: true });
    panel(JO)?.setAttribute('open', '');
    panel(IVY)?.setAttribute('open', '');
    inner(IVY, 'not-received')?.click();
    expect(inner(IVY, 'not-received')?.textContent).toBe('Saving');
    // One press per person at a time.
    button(IVY).click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(sent(fetch, 0)).toMatchObject({
      member: IVY,
      action: 'not-received',
      expect: 'says_paid',
    });
    answerWith(saved(IVY));
    await vi.waitFor(() =>
      expect(button(IVY).textContent?.trim()).toBe('Undo'),
    );
    expect(panel(JO)?.hasAttribute('open')).toBe(true);
    expect(panel(IVY)?.hasAttribute('open')).toBe(false);
    await after(50);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refused behind the name: that button comes back as it was', async () => {
    const { panel, inner, answerWith, toast, fetch } = open();
    panel('6001')?.setAttribute('open', '');
    const before = inner('6001', 'how-venmo')?.querySelectorAll('svg');
    expect([...(before ?? [])]).toHaveLength(1);
    inner('6001', 'how-venmo')?.click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(page(503));
    await vi.waitFor(() => expect(toast().textContent).toContain('not saved'));
    expect(inner('6001', 'how-venmo')?.textContent?.trim()).toBe('Venmo');
    const now = inner('6001', 'how-venmo')?.querySelectorAll('svg');
    expect([...(now ?? [])]).toHaveLength(1);
    expect(panel('6001')?.hasAttribute('open')).toBe(true);
  });

  it('the row is gone: the focus stays on the list, on nobody', async () => {
    const { win, panel, inner, row, answerWith, fetch } = open({ calm: true });
    panel(PAT)?.setAttribute('open', '');
    inner(PAT, 'undo')?.focus();
    inner(PAT, 'undo')?.click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answerWith(
      answer({
        ok: true,
        message: 'Off the list',
        undo: null,
        list: paidListPart(
          inputOf(changed(PAT, { state: 'unpaid', amountCents: null })),
        ).value,
      }),
    );
    await vi.waitFor(() => expect(row(PAT)).toBeNull());
    expect(win.document.activeElement?.hasAttribute('data-pl')).toBe(true);
  });

  it('copies the reminder where there is a clipboard, and leaves the link alone where not', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const { win, toast } = open({ clipboard: { writeText } });
    win.document.querySelector('[data-pl-copy]')?.click();
    expect(writeText).toHaveBeenCalledWith('Reminder: pay here');
    await vi.waitFor(() =>
      expect(toast().textContent).toContain('Reminder copied'),
    );
    const plain = open();
    const event = new plain.win.Event('click', {
      bubbles: true,
      cancelable: true,
    });
    // jsdom cannot follow a link; stop it after the script has had its turn.
    let left = false;
    (
      plain.win as unknown as {
        addEventListener(type: string, fn: (e: Event) => void): void;
      }
    ).addEventListener('click', (e) => {
      left = !e.defaultPrevented;
      e.preventDefault();
    });
    plain.win.document.querySelector('[data-pl-copy]')?.dispatchEvent(event);
    expect(left).toBe(true);
  });
});

describe('the note above the list, after the event', () => {
  const PEOPLE = ['6001', IVY];
  const over = (
    payments: FeePayment[],
    now = new Date('2026-12-14T21:00:00Z'),
  ): PaidListPageInput => {
    const rsvps = buildEventRsvps({
      ...PAID_EVENT,
      ended: true,
      rsvps: PAID_EVENT.rsvps.filter((r) => PEOPLE.includes(r.meetupMemberId)),
    });
    const mine = payments.filter((p) => PEOPLE.includes(p.meetupMemberId));
    const list = buildPaidList(sampleFee(), mine, rsvps);
    const after = afterEvent({
      fee: sampleFee(),
      payments: mine,
      rsvps,
      list,
      now,
    });
    return { ...inputOf(mine), list, now, after };
  };

  it('the last Confirm says everyone is settled, and Undo takes that away', async () => {
    const world = open({ input: over(PAID_PAYMENTS) });
    const note = () =>
      world.win.document.querySelector('[data-pl-note]')?.textContent ?? '';
    expect(note()).toContain('It stays on your Home');
    world.button(IVY)?.click();
    await vi.waitFor(() => expect(world.fetch).toHaveBeenCalledTimes(1));
    world.answerWith(
      answer({
        ok: true,
        message: 'Sample Ivy marked paid',
        undo: null,
        list: paidListAnswer(over(withPaid(IVY))).value,
      }),
    );
    await vi.waitFor(() => expect(note()).toContain('Everyone is settled'));
    await new Promise((done) => {
      setTimeout(done, 1100);
    });
    world.button(IVY)?.click();
    await vi.waitFor(() => expect(world.fetch).toHaveBeenCalledTimes(2));
    world.answerWith(
      answer({
        ok: true,
        message: 'Sample Ivy is no longer marked paid',
        undo: null,
        list: paidListAnswer(over(PAID_PAYMENTS)).value,
      }),
    );
    await vi.waitFor(() => expect(note()).toContain('It stays on your Home'));
    expect(note()).not.toContain('Everyone is settled');
  });

  it('the same note: "Take it off Home" sends the time of the new list, and nothing is said again', async () => {
    const later = new Date('2026-12-14T21:10:00Z');
    const world = open({ calm: true, input: over(PAID_PAYMENTS) });
    const { document } = world.win;
    const words = document.querySelector('[data-pl-note] p');
    const off = document.querySelector('[data-pl-note] button');
    const seen = () =>
      document
        .querySelector('[data-pl-note] input[name="seen"]')
        ?.getAttribute('value');
    world.button(IVY)?.click();
    await vi.waitFor(() => expect(world.fetch).toHaveBeenCalledTimes(1));
    world.answerWith(
      answer({
        ok: false,
        message: 'That row had already changed.',
        undo: null,
        list: paidListAnswer(over(PAID_PAYMENTS, later)).value,
      }),
    );
    await vi.waitFor(() => expect(seen()).toBe(String(later.getTime())));
    // A new node would be read out again, and would drop the focus.
    expect(document.querySelector('[data-pl-note] p')).toBe(words);
    expect(document.querySelector('[data-pl-note] button')).toBe(off);
  });
});
