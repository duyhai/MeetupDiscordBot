/**
 * formModal with KIT_SCRIPT in a real DOM (jsdom, which has no top layer: a
 * small showModal/close stands in, and Esc closes as a browser's does).
 */
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';

import { html, localUrl } from '../../../src/web/html.js';
import { formModal } from '../../../src/web/ui/formModal.js';
import { KIT_SCRIPT } from '../../../src/web/ui/script.js';

/** The DOM as this test uses it: the project has no DOM lib. */
interface El {
  textContent: string;
  value: string;
  open: boolean;
  getAttribute(name: string): string | null;
  querySelector(selector: string): El;
  click(): void;
}
interface Win {
  eval(code: string): unknown;
  document: {
    activeElement: El;
    querySelectorAll(selector: string): Iterable<El>;
  };
}

const popup = (name: string, open: boolean) =>
  formModal({
    trigger: { label: 'Edit', name: `Edit ${name}` },
    title: name,
    action: localUrl('/dashboard/features/x'),
    fields: html`<input name="percent" value="250" />`,
    submitLabel: 'Save',
    open,
  }).value;

it('the button keeps its name, a refused form opens at once with its text, and Cancel gives the button back the focus', () => {
  const dom = new JSDOM(
    `<!doctype html><main>${popup('Sample A', false)}${popup('Sample B', true)}</main>`,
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
  const [first, second] = all('button[aria-haspopup="dialog"]');
  const [a, b] = all('dialog');
  expect(first.getAttribute('aria-label')).toBe('Edit Sample A');
  expect(first.textContent).toBe('Edit');
  expect([a.open, b.open]).toEqual([false, true]);
  expect(b.querySelector('input').value).toBe('250');
  b.querySelector('[data-modal-close]').click();
  expect(b.open).toBe(false);
  expect(window.document.activeElement).toBe(second);
  first.click();
  expect(a.open).toBe(true);
});
