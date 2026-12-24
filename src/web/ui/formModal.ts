import { SafeHtml, SafeUrl, html } from '../html.js';

/**
 * A ghost button that opens one POST form in a dialog: the form's fields,
 * then Cancel and the submit button. The markup is modal.ts's (a
 * details[data-modal]): without JavaScript the summary opens the form in
 * place, and KIT_SCRIPT makes it a dialog, which Esc, Cancel and the
 * backdrop close, with focus going back to the button.
 *
 * `name` is the button's accessible name, for a list where every row has
 * the same label; start it with the label. `open` starts it open, for the
 * page a refused submit lands back on.
 *
 * Its own file, so it does not collide with the Banned page's changes to
 * modal.ts; once both are in, `name` and `open` belong in the shared shell.
 */
export function formModal(options: {
  trigger: { label: string; name: string };
  title: string;
  action: SafeUrl;
  fields: SafeHtml;
  submitLabel: string;
  open?: boolean;
}): SafeHtml {
  const { trigger, title, action, fields, submitLabel } = options;
  // One line each, so a button's text is exactly its label.
  // prettier-ignore
  const inner = html`<summary class="button ghost" aria-label="${trigger.name}">${trigger.label}</summary>
    <dialog class="ui-dialog">
      <div class="ui-dialog-box">
        <h2 class="ui-dialog-title" data-modal-title>${title}</h2>
        <form class="request-form" method="post" action="${action}">
          <div class="ui-dialog-body">${fields}</div>
          <div class="ui-dialog-actions">
            <button type="button" class="ghost" data-modal-close>Cancel</button>
            <button type="submit">${submitLabel}</button>
          </div>
        </form>
      </div>
    </dialog>`;
  // The open attribute is a literal: two templates, never an interpolation.
  return options.open
    ? html`<details class="ui-modal" data-modal open>${inner}</details>`
    : html`<details class="ui-modal" data-modal>${inner}</details>`;
}
