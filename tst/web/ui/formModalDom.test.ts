/**
 * formModal with KIT_SCRIPT in a real DOM (jsdom, which has no top layer: a
 * small showModal/close stands in, and Esc closes as a browser's does).
 */
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';

import { html, localUrl } from '../../../src/web/html.js';
import { formModal } from '../../../src/web/ui/modal.js';
import { KIT_SCRIPT } from '../../../src/web/ui/script.js';

/** The DOM as this test uses it: the project has no DOM lib. */
interface El {
  textContent: string;
  value: string;
  open: boolean;
  getAttribute(name: string): string | null;
  querySelector(selector: string): El;
  click(): void;
  close(): void;
}
interface Win {
  eval(code: string): unknown;
  document: {
    activeElement: El;
    querySelectorAll(selector: string): Iterable<El>;
  };
}

const field = (value: string) =>
  html`<input name="percent" value="${value}" />`;
const popup = (name: string, refused?: string) =>
  formModal({
    trigger: { label: 'Edit', name: `Edit ${name}` },
    title: name,
    action: localUrl('/dashboard/features/x'),
    csrf: 'token',
    fields: field('25'),
    ...(refused && {
      refused: html`<p class="refusal">No.</p>
        ${field(refused)}`,
    }),
    submitLabel: 'Save',
  }).value;

function page() {
  const dom = new JSDOM(
    `<!doctype html><main>${popup('Sample A')}${popup('Sample B', '250')}</main>`,
    { runScripts: 'outside-only' },
  );
  const window = dom.window as Win;
  window.eval(`HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new Event('close'));};
Object.defineProperty(HTMLDialogElement.prototype,'open',{get(){return this.hasAttribute('open');}});`);
  window.eval(KIT_SCRIPT.value);
  const all = (selector: string) => [
    ...window.document.querySelectorAll(selector),
  ];
  const [editA, editB] = all('button[aria-haspopup="dialog"]');
  const [a, b] = all('dialog');
  return { window, editA, editB, a, b };
}
const percent = (dialog: El) => dialog.querySelector('[name="percent"]');

it('the button keeps its name, a refused form opens at once with its text, and Cancel gives the button back the focus', () => {
  const { window, editA, editB, a, b } = page();
  expect(editA.getAttribute('aria-label')).toBe('Edit Sample A');
  expect(editA.textContent).toBe('Edit');
  expect([a.open, b.open]).toEqual([false, true]);
  expect(percent(b).value).toBe('250');
  b.querySelector('[data-modal-close]').click();
  expect(b.open).toBe(false);
  expect(window.document.activeElement).toBe(editB);
  editA.click();
  expect(a.open).toBe(true);
});

it.each(['Cancel', 'Escape'])(
  '%s drops the choice: Edit shows what is stored',
  (how) => {
    const { editA, a } = page();
    editA.click();
    percent(a).value = '99';
    if (how === 'Cancel') {
      a.querySelector('[data-modal-close]').click();
    } else {
      a.close();
    }
    editA.click();
    expect(a.open).toBe(true);
    expect(percent(a).value).toBe('25');
    expect(a.querySelector('[name="_csrf"]').value).toBe('token');
  },
);

it('after a refused save, Cancel then Edit shows what is stored, without the message', () => {
  const { editB, b } = page();
  expect(b.querySelector('.refusal')).not.toBeNull();
  b.querySelector('[data-modal-close]').click();
  editB.click();
  expect(percent(b).value).toBe('25');
  expect(b.querySelector('.refusal')).toBeNull();
  expect(b.querySelector('template')).toBeNull();
  // And again: a second choice is dropped the same way.
  percent(b).value = '7';
  b.close();
  editB.click();
  expect(percent(b).value).toBe('25');
});
