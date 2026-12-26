import { SafeHtml, SafeUrl, html } from '../html.js';

/** How a trigger or confirm button looks: the stylesheet's button classes. */
export type ButtonTone = 'primary' | 'ghost' | 'danger';

const TRIGGER_CLASS: Record<ButtonTone, string> = {
  primary: 'button',
  ghost: 'button ghost',
  danger: 'button danger',
};

export interface ModalTrigger {
  /** The button's text (escaped). */
  label: string;
  /** Defaults to ghost. */
  tone?: ButtonTone;
  /**
   * A one-line hover hint (the title attribute, escaped). Hover only: touch
   * devices never show it, so the dialog's tip must say the same thing.
   */
  hint?: string;
  /**
   * The button's accessible name (aria-label, escaped), for a list where
   * every row has the same label: "Manage Sample Alder Nguyen". Start it
   * with the label, so what is seen is what is spoken.
   */
  name?: string;
}

/** How a modal sits on the page; all default to off. */
export interface ModalLayout {
  /**
   * Starts open: the details is open in place, and KIT_SCRIPT opens the
   * dialog as the page loads. For the page a failed submit lands back on.
   */
  open?: boolean;
  /** A wider dialog (class "wide"), for a body laid out in two columns. */
  wide?: boolean;
  /**
   * Opening puts focus on the title, not on the first control: for a
   * pop-up that is mostly read (a record), whose first control would
   * otherwise be some link in its text. The title is not a tab stop.
   */
  focusTitle?: boolean;
}

/**
 * The shell both modals share. Markup is a details[data-modal]: without
 * JavaScript (or without <dialog> support) the summary opens the panel in
 * place, so every form in it stays reachable. KIT_SCRIPT turns the summary
 * into a real button that opens the dialog with showModal; see script.ts.
 */
function shell(
  trigger: ModalTrigger,
  title: SafeHtml | string,
  inner: SafeHtml,
  layout: ModalLayout = {},
): SafeHtml {
  const cls = TRIGGER_CLASS[trigger.tone ?? 'ghost'];
  const { hint, name, label } = trigger;
  // One line each, so the summary's text is exactly the label.
  let summary: SafeHtml;
  if (hint !== undefined && name !== undefined) {
    // prettier-ignore
    summary = html`<summary class="${cls}" title="${hint}" aria-label="${name}">${label}</summary>`;
  } else if (hint !== undefined) {
    // prettier-ignore
    summary = html`<summary class="${cls}" title="${hint}">${label}</summary>`;
  } else if (name !== undefined) {
    // prettier-ignore
    summary = html`<summary class="${cls}" aria-label="${name}">${label}</summary>`;
  } else {
    // prettier-ignore
    summary = html`<summary class="${cls}">${label}</summary>`;
  }
  // The attributes are literals: two templates, never an interpolation.
  // prettier-ignore
  const heading = layout.focusTitle
    ? html`<h2 class="ui-dialog-title" data-modal-title tabindex="-1" autofocus>${title}</h2>`
    : html`<h2 class="ui-dialog-title" data-modal-title>${title}</h2>`;
  // prettier-ignore
  const dialog = html`<dialog class="${layout.wide ? 'ui-dialog wide' : 'ui-dialog'}">
    <div class="ui-dialog-box">
      ${heading}
      ${inner}
    </div>
  </dialog>`;
  // The open attribute is a literal: two templates, never an interpolation.
  return layout.open
    ? html`<details class="ui-modal" data-modal open>
        ${summary} ${dialog}
      </details>`
    : html`<details class="ui-modal" data-modal>${summary} ${dialog}</details>`;
}

/**
 * A button that opens a dialog: a title, the body, and a Close button. Esc
 * and the backdrop close it too, and focus goes back to the button.
 */
export function modal(options: {
  trigger: ModalTrigger;
  title: SafeHtml | string;
  body: SafeHtml;
  closeLabel?: string;
  open?: boolean;
  wide?: boolean;
  focusTitle?: boolean;
  /** The body brings its own way out: no Close button (Esc still closes). */
  noClose?: boolean;
}): SafeHtml {
  return shell(
    options.trigger,
    options.title,
    html`<div class="ui-dialog-body">${options.body}</div>
      ${
        options.noClose
          ? ''
          : html`<div class="ui-dialog-actions">
              <button type="button" class="ghost" data-modal-close>
                ${options.closeLabel ?? 'Close'}
              </button>
            </div>`
      }`,
    {
      open: options.open,
      wide: options.wide,
      focusTitle: options.focusTitle,
    },
  );
}

/**
 * A modal holding one POST form whose submit is the confirming action: a
 * short tip, the form's own fields (hidden inputs included), then Cancel and
 * the confirm button (danger-styled unless tone says otherwise). Nothing is
 * sent until the confirm button is pressed.
 */
export function confirmModal(options: {
  trigger: ModalTrigger;
  title: string;
  /** What the action does, in a sentence or two. */
  tip: SafeHtml | string;
  action: SafeUrl;
  fields: SafeHtml;
  confirmLabel: string;
  /** Defaults to danger. */
  tone?: 'danger' | 'primary';
}): SafeHtml {
  // One line each, so the button's text is exactly the label.
  // prettier-ignore
  const confirm =
    (options.tone ?? 'danger') === 'danger'
      ? html`<button type="submit" class="danger strong">${options.confirmLabel}</button>`
      : html`<button type="submit">${options.confirmLabel}</button>`;
  return shell(
    options.trigger,
    options.title,
    html`<form method="post" action="${options.action}">
      <div class="ui-dialog-body">
        <p class="ui-tip">${options.tip}</p>
        ${options.fields}
      </div>
      <div class="ui-dialog-actions">
        <button type="button" class="ghost" data-modal-close>Cancel</button>
        ${confirm}
      </div>
    </form>`,
  );
}

/**
 * A modal holding one POST form that edits something stored: its fields,
 * then Cancel and the submit button. Every press of the trigger shows
 * `fields`, the stored values, whatever was picked and then cancelled
 * (KIT_SCRIPT, data-modal-reset). `refused` is for the page that answers a
 * refused submit: the message and the fields as they were sent. The modal
 * then starts open with those, and the stored ones wait in a template.
 */
export function formModal(options: {
  trigger: ModalTrigger;
  title: string;
  action: SafeUrl;
  csrf: string;
  fields: SafeHtml;
  refused?: SafeHtml;
  submitLabel: string;
}): SafeHtml {
  const { fields, refused } = options;
  const body = refused
    ? html`${refused}<template data-modal-stored>${fields}</template>`
    : fields;
  // One line each, so the button's text is exactly the label.
  // prettier-ignore
  const submit = html`<button type="submit">${options.submitLabel}</button>`;
  return shell(
    options.trigger,
    options.title,
    html`<form
      class="request-form"
      method="post"
      action="${options.action}"
      data-modal-reset
    >
      <input type="hidden" name="_csrf" value="${options.csrf}" />
      <div class="ui-dialog-body">${body}</div>
      <div class="ui-dialog-actions">
        <button type="button" class="ghost" data-modal-close>Cancel</button>
        ${submit}
      </div>
    </form>`,
    { open: refused !== undefined },
  );
}
