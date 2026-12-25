import {
  DEFAULT_PAY_BY_DAYS,
  FeeFormErrors,
  Handles,
  METHOD_NAMES,
  PAY_METHODS,
  PayMethod,
  REFUND_LINES,
  RefundLine,
  dollars,
  openPayByDays,
  payByDate,
  shownHandle,
} from '../../lib/fees/feeRules.js';
import { LeftToSettle, leftWords } from '../../lib/fees/afterEvent.js';
import { noteFor } from '../../lib/fees/payCode.js';
import type { EventFee } from '../../lib/repositories/postgresEventFeeRepository.js';
import { SafeHtml, html, memberText, pageLink, safeHref } from '../html.js';
import { dayLabel } from './hostPageKit.js';
import { PAYMENT_DETAILS_PAGE, PAYMENT_DETAILS_TITLE } from './hostLayout.js';
import { HOST_BASE } from './hostSession.js';

export const FEE_PAGE = `${HOST_BASE}/fee`;
export const FEE_TELL_PAGE = `${HOST_BASE}/fee/tell`;
export const FEE_PAID_PAGE = `${HOST_BASE}/fee/paid`;
/** Shown in the host's preview. Never a real attendee's code. */
const SAMPLE_CODE = 'K7Q2';

export const RULES_TEXT =
  'The money goes straight from each person to you. The group never holds ' +
  'it and this site never connects to your payment account. A fee is for ' +
  'shared costs only, like food or a venue.';
export const OWNER_ONLY = 'Only the host who set this fee can change it.';
export const CANCELLED = 'This event was cancelled on Meetup.';
export const STARTED =
  'This event has already started, so its fee can no longer be set or changed.';

/** What the form shows: saved values, or exactly what was just typed. */
export interface FeeFormView {
  amount: string;
  covers: string;
  payBy: string;
  refund: string;
  on: Record<PayMethod, boolean>;
  typed: Record<PayMethod, string>;
  /**
   * What the page first showed as saved, in its stored form, '' for none.
   * It goes along with the form, so a save can tell what was changed
   * elsewhere since. Absent: a form that did not say.
   */
  was: Partial<Record<PayMethod, string>>;
  errors: FeeFormErrors;
}

export const METHOD_HELP: Record<PayMethod, string> = {
  venmo: "Opens with the amount and each person's code filled in.",
  paypal: 'Opens with the amount filled in. They paste the code.',
  zelle: 'No link exists for Zelle. People copy this into their bank app.',
  cashapp: 'People copy your $cashtag into Cash App.',
};
const METHOD_PLACEHOLDER: Record<PayMethod, string> = {
  venmo: '@your-venmo',
  paypal: 'paypal.me/yourname',
  zelle: 'Email or US phone number',
  cashapp: '$yourcashtag',
};

/** The amount as the form takes it: '15', '15.50'. */
const amountText = (amountCents: number) => dollars(amountCents).slice(1);

/** The form for a saved fee, or for none yet with the saved handles ticked. */
export function savedView(
  fee: EventFee | undefined,
  handles: Handles,
): FeeFormView {
  const was: FeeFormView['was'] = {};
  const on = {} as Record<PayMethod, boolean>;
  const typed = {} as Record<PayMethod, string>;
  for (const method of PAY_METHODS) {
    const handle = handles[method];
    typed[method] = handle === undefined ? '' : shownHandle(method, handle);
    on[method] = fee ? fee.methods.includes(method) : handle !== undefined;
    was[method] = handle ?? '';
  }
  return {
    amount: fee ? amountText(fee.amountCents) : '',
    covers: fee?.covers ?? '',
    payBy: String(fee?.payByDays ?? DEFAULT_PAY_BY_DAYS),
    refund: fee?.refundLine ?? 'until-pay-by',
    on,
    typed,
    was,
    errors: {},
  };
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** The form as it was sent, for a re-render beside its messages. */
export function typedView(
  body: Record<string, unknown>,
  errors: FeeFormErrors,
): FeeFormView {
  const was: FeeFormView['was'] = {};
  const on = {} as Record<PayMethod, boolean>;
  const typed = {} as Record<PayMethod, string>;
  for (const method of PAY_METHODS) {
    on[method] = body[`${method}_on`] === 'on';
    typed[method] = str(body[method]).slice(0, 200);
    // Never what is saved now: an old form stays an old form.
    const sent = body[`was_${method}`];
    if (typeof sent === 'string') {
      was[method] = sent.slice(0, 200);
    }
  }
  return {
    amount: str(body.amount).slice(0, 20),
    covers: str(body.covers).slice(0, 200),
    payBy: str(body.payBy),
    refund: str(body.refund),
    on,
    typed,
    was,
    errors,
  };
}

/**
 * The form as it was sent, after a detail it would write was changed or
 * deleted elsewhere (`stale`): those show what is saved now, and say so.
 */
export function changedView(
  body: Record<string, unknown>,
  stale: readonly PayMethod[],
  handles: Handles,
): FeeFormView {
  const errors: FeeFormErrors = {};
  const view = typedView(body, errors);
  const now = savedView(undefined, handles);
  for (const method of stale) {
    view.typed[method] = now.typed[method];
    view.was[method] = now.was[method];
    errors[method] =
      handles[method] === undefined
        ? 'It is deleted now. Type it again, or untick it.'
        : 'This is what is saved now.';
  }
  return view;
}

export function errorText(message: string | undefined): SafeHtml | '' {
  return message ? html`<span class="field-error">${message}</span>` : '';
}

function payByLabel(eventDay: string, days: number): string {
  const day = dayLabel(payByDate(eventDay, days));
  if (days === 0) {
    return `${day} (the day of the event)`;
  }
  return `${day} (${days} ${days === 1 ? 'day' : 'days'} before)`;
}

/** Only dates that are not over; the latest one when the picked one is. */
function payByOptions(
  view: FeeFormView,
  eventDay: string,
  today: string,
): SafeHtml[] {
  const open = openPayByDays(eventDay, today);
  const picked = open.find((days) => String(days) === view.payBy) ?? open[0];
  return open.map((days) => {
    const label = payByLabel(eventDay, days);
    return days === picked
      ? html`<option value="${days}" selected>${label}</option>`
      : html`<option value="${days}">${label}</option>`;
  });
}

function refundOptions(view: FeeFormView): SafeHtml[] {
  return (Object.keys(REFUND_LINES) as RefundLine[]).map((key) => {
    const label = REFUND_LINES[key];
    return key === view.refund
      ? html`<option value="${key}" selected>${label}</option>`
      : html`<option value="${key}">${label}</option>`;
  });
}

// One literal per method: names and ids are never interpolated (html.ts).
function methodBox(method: PayMethod, checked: boolean): SafeHtml {
  switch (method) {
    case 'venmo':
      return checked
        ? html`<input
            type="checkbox"
            name="venmo_on"
            aria-label="Venmo"
            checked
          />`
        : html`<input type="checkbox" name="venmo_on" aria-label="Venmo" />`;
    case 'paypal':
      return checked
        ? html`<input
            type="checkbox"
            name="paypal_on"
            aria-label="PayPal"
            checked
          />`
        : html`<input type="checkbox" name="paypal_on" aria-label="PayPal" />`;
    case 'zelle':
      return checked
        ? html`<input
            type="checkbox"
            name="zelle_on"
            aria-label="Zelle"
            checked
          />`
        : html`<input type="checkbox" name="zelle_on" aria-label="Zelle" />`;
    default:
      return checked
        ? html`<input
            type="checkbox"
            name="cashapp_on"
            aria-label="Cash App"
            checked
          />`
        : html`<input
            type="checkbox"
            name="cashapp_on"
            aria-label="Cash App"
          />`;
  }
}

// One literal per method: names are never interpolated (html.ts).
export function hiddenWas(method: PayMethod, value: string): SafeHtml {
  switch (method) {
    case 'venmo':
      return html`<input type="hidden" name="was_venmo" value="${value}" />`;
    case 'paypal':
      return html`<input type="hidden" name="was_paypal" value="${value}" />`;
    case 'zelle':
      return html`<input type="hidden" name="was_zelle" value="${value}" />`;
    default:
      return html`<input type="hidden" name="was_cashapp" value="${value}" />`;
  }
}

export function methodField(method: PayMethod, value: string): SafeHtml {
  const hint = METHOD_PLACEHOLDER[method];
  const label = `Your ${METHOD_NAMES[method]} details`;
  switch (method) {
    case 'venmo':
      return html`<b data-method-name="venmo">Venmo</b
        ><input
          type="text"
          name="venmo"
          value="${value}"
          placeholder="${hint}"
          maxlength="100"
          autocomplete="off"
          aria-label="${label}"
        />`;
    case 'paypal':
      return html`<b data-method-name="paypal">PayPal</b
        ><input
          type="text"
          name="paypal"
          value="${value}"
          placeholder="${hint}"
          maxlength="100"
          autocomplete="off"
          aria-label="${label}"
        />`;
    case 'zelle':
      return html`<b data-method-name="zelle">Zelle</b
        ><input
          type="text"
          name="zelle"
          value="${value}"
          placeholder="${hint}"
          maxlength="100"
          autocomplete="off"
          aria-label="${label}"
        />`;
    default:
      return html`<b data-method-name="cashapp">Cash App</b
        ><input
          type="text"
          name="cashapp"
          value="${value}"
          placeholder="${hint}"
          maxlength="100"
          autocomplete="off"
          aria-label="${label}"
        />`;
  }
}

function methodPill(method: PayMethod, shown: boolean): SafeHtml {
  const name = METHOD_NAMES[method];
  // prettier-ignore
  return shown
    ? html`<span class="method" data-preview-method="${method}">${name}</span>`
    : html`<span class="method" data-preview-method="${method}" hidden>${name}</span>`;
}

/** What attendees will see, from the form's values; FEE_PREVIEW_SCRIPT keeps it current. */
function preview(view: FeeFormView, hostName: string): SafeHtml {
  const first = PAY_METHODS.find((method) => view.on[method]);
  const cents = /^\$?[0-9]{1,3}(\.[0-9]{1,2})?$/.test(view.amount.trim())
    ? Math.round(Number(view.amount.trim().replace('$', '')) * 100)
    : undefined;
  const handleRow =
    first === undefined
      ? html`<div class="kv" data-preview-handle hidden>
          <span class="txt"
            ><span class="k" data-preview-handle-name></span
            ><span class="v" data-preview-handle-value></span
          ></span>
        </div>`
      : html`<div class="kv" data-preview-handle>
          <span class="txt"
            ><span class="k" data-preview-handle-name
              >${METHOD_NAMES[first]}</span
            ><span class="v" data-preview-handle-value
              >${view.typed[first]}</span
            ></span
          >
        </div>`;
  const amount = cents === undefined ? '$' : dollars(cents);
  // prettier-ignore
  return html`<div class="peek" data-fee-preview>
    <div class="card">
      <div class="amount">
        <span class="n" data-preview-amount>${amount}</span>
        <span class="to">to ${memberText(hostName)}</span>
      </div>
      <div class="methods">
        ${PAY_METHODS.map((method) => methodPill(method, view.on[method]))}
      </div>
      ${handleRow}
      <div class="kv">
        <span class="txt"
          ><span class="k">Their own code</span
          ><span class="v">${noteFor(SAMPLE_CODE)}</span></span
        >
      </div>
      <p class="fine">Covers: <span data-preview-covers>${view.covers}</span></p>
    </div>
  </div>`;
}

export interface SetFeePageInput {
  event: {
    id: string;
    title: string;
    /** YYYY-MM-DD in the group's timezone. */
    day: string;
    going: number;
  };
  /** YYYY-MM-DD in the group's timezone. */
  today: string;
  hostName: string;
  csrfToken: string;
  view: FeeFormView;
  /** The viewer's own active fee, when there is one. */
  fee: EventFee | undefined;
  hasSavedHandles: boolean;
  /**
   * Why there is no form: another host's fee, the event has started, or it
   * was cancelled on Meetup (then the owner can still remove the fee).
   */
  closed?: 'not-owner' | 'started' | 'cancelled';
  notice?: SafeHtml | '';
}

function head(input: SetFeePageInput): SafeHtml {
  const { event } = input;
  return html`<p class="crumb">
      <a href="${pageLink(HOST_BASE)}">Home</a> › ${memberText(event.title)}
    </p>
    <div class="hello">
      <h1>Fee for ${memberText(event.title)}</h1>
      <span class="muted">${dayLabel(event.day)} · ${event.going} going</span>
    </div>`;
}

/** From a page of a fee that can no longer be changed. */
export const detailsLink = () =>
  html`<p>
    <a href="${pageLink(PAYMENT_DETAILS_PAGE)}"
      >Change or delete my payment details</a
    >
  </p>`;

const rulesCard = () =>
  html`<div class="card">
    <h2>Good to know</h2>
    <p class="muted">${RULES_TEXT}</p>
  </div>`;

/** The set-fee page (mockup fees-01, option A). */
export function setFeeBody(input: SetFeePageInput): SafeHtml {
  const { event, view, fee, csrfToken } = input;
  if (input.closed !== undefined) {
    return html`${head(input)}${input.notice ?? ''}
      <div class="card">
        ${
          input.closed === 'cancelled'
            ? html`<p class="note attn">${CANCELLED}</p>
                ${
                  fee
                    ? html`<p>
                          <a
                            href="${pageLink(FEE_PAID_PAGE, { event: event.id })}"
                            >Who paid</a
                          >
                        </p>
                        <p>
                          The fee is still on: people who opened the pay page
                          see that the event was cancelled, with their code.
                          Those who paid are told to ask you about a refund. The
                          fee can no longer be changed.
                        </p>
                        <p>
                          Sort out refunds before you remove the fee. Once it is
                          removed, people who are signed out can no longer open
                          the pay page to find their code.
                        </p>
                        <form
                          method="post"
                          action="${pageLink(`${FEE_PAGE}/remove`)}"
                        >
                          <input
                            type="hidden"
                            name="_csrf"
                            value="${csrfToken}"
                          />
                          <input
                            type="hidden"
                            name="event"
                            value="${event.id}"
                          />
                          <button type="submit" class="ghost">
                            Remove this fee
                          </button>
                        </form>
                        <p class="fine">
                          Removing it does not refund anyone. If someone already
                          paid you, settle that with them directly.
                        </p>`
                    : ''
                }`
            : html`<p class="note attn">
                ${input.closed === 'not-owner' ? OWNER_ONLY : STARTED}
              </p>`
        }
        ${
          input.closed === 'started' && fee
            ? html`<p>
                  <a href="${pageLink(FEE_PAID_PAGE, { event: event.id })}"
                    >Who paid</a
                  >
                </p>
                <p>
                  <a href="${pageLink(FEE_TELL_PAGE, { event: event.id })}"
                    >The text you pasted for this fee</a
                  >
                </p>`
            : ''
        }
        ${fee || input.hasSavedHandles ? detailsLink() : ''}
        <div class="actions">
          <a class="button ghost" href="${pageLink(HOST_BASE)}">Back to Home</a>
        </div>
      </div>
      ${rulesCard()}`;
  }
  const { errors } = view;
  const invalid = (bad: boolean) => String(bad);
  const methodRows = PAY_METHODS.map(
    (method) =>
      html`<div class="${view.on[method] ? 'handle' : 'handle off'}">
        ${methodBox(method, view.on[method])}${methodField(method, view.typed[method])}
        <small>${METHOD_HELP[method]}</small>
        ${errors[method] ? html`<small>${errorText(errors[method])}</small>` : ''}
        ${view.was[method] === undefined ? '' : hiddenWas(method, view.was[method])}
      </div>`,
  );
  return html`${head(input)}${input.notice ?? ''}
    <form method="post" action="${pageLink(FEE_PAGE)}" data-fee-form>
      <input type="hidden" name="_csrf" value="${csrfToken}" />
      <input type="hidden" name="event" value="${event.id}" />
      <div class="fee-grid">
        <div>
          <div class="card">
            <h2>The fee</h2>
            <div class="row2f">
              <label class="f"
                ><span>Amount per person</span
                ><span class="money"
                  ><input
                    type="text"
                    name="amount"
                    value="${view.amount}"
                    inputmode="decimal"
                    maxlength="7"
                    autocomplete="off"
                    required
                    aria-invalid="${invalid(errors.amountCents !== undefined)}" /></span
                >${errorText(errors.amountCents)}</label
              >
              <label class="f"
                ><span>Pay by</span
                ><select name="payBy">
                  ${payByOptions(view, event.day, input.today)}</select
                >${errorText(errors.payByDays)}</label
              >
            </div>
            <label class="f"
              ><span>What it covers</span
              ><input
                type="text"
                name="covers"
                value="${view.covers}"
                maxlength="80"
                required
                aria-invalid="${invalid(errors.covers !== undefined)}"
              /><small
                >One short line. People pay more willingly when they
                know.</small
              >${errorText(errors.covers)}</label
            >
            <label class="f"
              ><span>If someone cancels</span
              ><select name="refund">
                ${refundOptions(view)}</select
              >${errorText(errors.refundLine)}</label
            >
          </div>
          <div class="card">
            <h2>Where people pay you</h2>
            <p class="muted">
              Tick the ones you use. The ones you tick are saved to your profile
              for next time. Unticking one, or clearing its field, does not
              delete what is saved. To change or delete what is saved, open
              <a href="${pageLink(PAYMENT_DETAILS_PAGE)}"
                >${PAYMENT_DETAILS_TITLE}</a
              >.
            </p>
            ${errorText(errors.methods)} ${methodRows}
            <div class="lock">
              <b>Who sees these:</b> only signed-in members who RSVP'd to this
              event. Never on a public page, never in search.
            </div>
            <div class="actions">
              <button type="submit">Save fee</button>
              <a class="button ghost" href="${pageLink(HOST_BASE)}">Cancel</a>
            </div>
          </div>
        </div>
        <div>
          <div class="card">
            <h2>What attendees see</h2>
            ${preview(view, input.hostName)}
            <p class="fine">
              Each person gets their own short code to put in the payment note.
              That is how you tell who paid.
            </p>
          </div>
          ${rulesCard()}
        </div>
      </div>
    </form>
    ${
      fee
        ? html`<div class="card">
            <h2>This fee is on</h2>
            <p>
              <a href="${pageLink(FEE_PAID_PAGE, { event: event.id })}"
                >Who paid</a
              >
            </p>
            <p>
              <a href="${pageLink(FEE_TELL_PAGE, { event: event.id })}"
                >Text to paste into your event description</a
              >
            </p>
            <form method="post" action="${pageLink(`${FEE_PAGE}/remove`)}">
              <input type="hidden" name="_csrf" value="${csrfToken}" />
              <input type="hidden" name="event" value="${event.id}" />
              <button type="submit" class="ghost">Remove this fee</button>
            </form>
            <p class="fine">
              Removing it does not refund anyone. If someone already paid you,
              settle that with them directly.
            </p>
          </div>`
        : ''
    }
    ${
      input.hasSavedHandles
        ? html`<details class="acc">
            <summary>Delete my saved payment details</summary>
            <div class="in">
              <p>
                This removes your Venmo, PayPal, Zelle and Cash App details from
                your profile. Pay pages for your events will then show no way to
                pay until you add them again.
              </p>
              <form
                method="post"
                action="${pageLink(`${FEE_PAGE}/handles/delete`)}"
              >
                <input type="hidden" name="_csrf" value="${csrfToken}" />
                <input type="hidden" name="event" value="${event.id}" />
                <button type="submit" class="ghost">Delete them</button>
              </form>
            </div>
          </details>`
        : ''
    }`;
}

/** 'Hot pot and drinks' reads as '(hot pot and drinks)'; 'BBQ' stays. */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text)
    ? text[0].toLowerCase() + text.slice(1)
    : text;
}

/**
 * The three texts a host can paste. Only `everything` carries handles, and
 * only the ones ticked for this fee: it is the host's own choice to make
 * them public, and the page says so.
 */
export function feeTemplates(input: {
  fee: EventFee;
  handles: Handles;
  payUrl: string;
  /** As people read it: 'Wed, Dec 9'. */
  payBy: string;
  title: string;
  /** The pay page no longer shows how to pay (HANDLES_SHOWN_DAYS). */
  payPageClosed?: boolean;
}): { linkOnly: string; everything: string; reminder: string } {
  const { fee, handles, payUrl, payBy, title } = input;
  const amount = dollars(fee.amountCents);
  const first = `💵 This event has a ${amount} fee (${lowerFirst(fee.covers)}), paid directly to the host by ${payBy}.`;
  const lines = fee.methods.flatMap((method) => {
    const handle = handles[method];
    return handle === undefined
      ? []
      : [`${METHOD_NAMES[method]}: ${shownHandle(method, handle)}`];
  });
  return {
    linkOnly: `${first}\n\nSee where and how to pay:\n${payUrl}`,
    everything:
      `${first}\n\n${lines.join('\n')}\n` +
      `In the note, put only your code. Get your code here:\n${payUrl}`,
    reminder: `Reminder: ${title} has a ${amount} fee, due ${payBy}. ${
      input.payPageClosed
        ? 'Message me on Meetup to pay it.'
        : `Pay here: ${payUrl}`
    }`,
  };
}

/**
 * A Copy button for one of this page's texts, by a literal id. Rendered
 * hidden: FEE_COPY_SCRIPT shows it when the browser has a clipboard.
 */
function copyFrom(
  id: 'fee-tpl-link' | 'fee-tpl-all' | 'fee-tpl-reminder',
  ghost = false,
): SafeHtml {
  // prettier-ignore
  return ghost
    ? html`<button type="button" class="ghost" data-copy-from="${id}" hidden>Copy</button>`
    : html`<button type="button" data-copy-from="${id}" hidden>Copy</button>`;
}

/** The description text page (mockup fees-06). */
export function tellBody(input: {
  event: { id: string; title: string; eventUrl: string };
  texts: ReturnType<typeof feeTemplates>;
  hasHandles: boolean;
  saved: boolean;
}): SafeHtml {
  const { event, texts } = input;
  const feePage = pageLink(FEE_PAGE, { event: event.id });
  const meetup = safeHref(event.eventUrl);
  return html`<p class="crumb">
      <a href="${pageLink(HOST_BASE)}">Home</a> ›
      <a href="${feePage}">${memberText(event.title)}</a> › Fee
    </p>
    <div class="hello">
      <h1>Tell people about the fee</h1>
      <span class="muted"
        >Paste one of these into your Meetup event description</span
      >
    </div>
    ${input.saved ? html`<p class="note info">Fee saved.</p>` : ''}
    <div class="two">
      <div class="card focus">
        <h2>Link only <span class="badge ok">Recommended</span></h2>
        <p class="muted">
          Your handle stays private. People sign in to see it and get their own
          code.
        </p>
        <div class="tpl" id="fee-tpl-link">${texts.linkOnly}</div>
        <div class="actions">
          ${copyFrom('fee-tpl-link')}
          ${
            meetup
              ? html`<a
                  class="button ghost"
                  href="${meetup}"
                  rel="noopener noreferrer"
                  >Open my event on Meetup</a
                >`
              : ''
          }
        </div>
      </div>
      <div class="card">
        <h2>Everything in the description</h2>
        <p class="muted">
          Your handle becomes public on Meetup. People still open the link to
          get their code for the note.
        </p>
        ${
          input.hasHandles
            ? html`<div class="tpl" id="fee-tpl-all">${texts.everything}</div>
                <div class="actions">${copyFrom('fee-tpl-all', true)}</div>`
            : html`<p class="note attn">
                You have no saved payment details for this fee, so there is
                nothing to put here. <a href="${feePage}">Add them</a>.
              </p>`
        }
      </div>
    </div>
    <div class="card">
      <h2>Also handy</h2>
      <p class="muted">
        A reminder you can paste as a comment on the event or in Discord.
      </p>
      <div class="tpl" id="fee-tpl-reminder">${texts.reminder}</div>
      <div class="actions">${copyFrom('fee-tpl-reminder', true)}</div>
    </div>
    <p><a href="${feePage}">Change or remove the fee</a></p>`;
}

/** How the paid list of an event to come stands, for its host. */
export interface FeeStanding {
  paid: number;
  /** Of how many; undefined when Meetup cannot say who is going. */
  asked: number | undefined;
  saysPaid: number;
}

const paidList = (eventId: string) =>
  pageLink(FEE_PAID_PAGE, { event: eventId });

const sayTheyPaid = (count: number) =>
  `${count} ${count === 1 ? 'says' : 'say'} they paid`;

/** '7 of 12 paid' with its bar, and '2 say they paid' (mockup fees-02, A). */
function standingPart({ paid, asked, saysPaid }: FeeStanding): SafeHtml {
  const bar =
    asked === undefined || asked === 0
      ? ''
      : html`<progress
          class="pl-bar fee-bar"
          value="${paid}"
          max="${asked}"
          aria-hidden="true"
        ></progress>`;
  const count =
    asked === undefined
      ? paid === 0
        ? ''
        : ` · ${paid} paid`
      : asked === 0
        ? ''
        : ` · ${paid} of ${asked} paid`;
  return html`${count}${bar}${
    saysPaid === 0
      ? ''
      : html` <span class="badge attn">${sayTheyPaid(saysPaid)}</span>`
  }`;
}

/** The line under an event on Home. */
export function homeFeeLine(
  eventId: string,
  fee: EventFee | undefined,
  mine: boolean,
  standing?: FeeStanding,
): SafeHtml {
  if (!fee) {
    return html`<div class="fee-line">
      <span>No fee</span>
      <a href="${pageLink(FEE_PAGE, { event: eventId })}">Add a fee</a>
    </div>`;
  }
  const change = pageLink(FEE_PAGE, { event: eventId });
  if (fee.state === 'removed') {
    // prettier-ignore
    return html`<div class="fee-line">
      <span>Fee removed</span>
      <span class="links"><a href="${paidList(eventId)}">Paid list</a> <a href="${change}">Add a fee</a></span>
    </div>`;
  }
  const tell = pageLink(FEE_TELL_PAGE, { event: eventId });
  // prettier-ignore
  const links = mine
    ? html`<span class="links"><a href="${paidList(eventId)}">Paid list</a>
      <a href="${tell}">Text to paste</a> <a href="${change}">Change</a></span>`
    : html`<span class="muted">Set by your co-host</span>`;
  return html`<div class="fee-line">
    <span
      ><strong>${dollars(fee.amountCents)} fee</strong>${
        standing ? standingPart(standing) : ''
      }</span
    >
    ${links}
  </div>`;
}

/** "Needs you", before the event: someone's word waits to be checked. */
export function saysPaidRow(
  fee: EventFee,
  title: string,
  saysPaid: number,
): SafeHtml {
  const where = fee.methods.includes('venmo') ? 'Venmo or bank' : 'account';
  return html`<li class="needs-row">
    <div class="needs-what">
      <strong
        >${saysPaid === 1 ? '1 person says' : `${saysPaid} people say`} they
        paid for ${memberText(title)}</strong
      >
      <span class="muted">Check your ${where}, then tick them off</span>
    </div>
    <a class="button" href="${paidList(fee.meetupEventId)}"
      >Check<span class="sr-only"> who paid for ${memberText(title)}</span></a
    >
  </li>`;
}

/** "Needs you", after the event (D93, answer A). */
export function settleUpRow(
  eventId: string,
  event: { title: string; day: string },
  after: LeftToSettle,
): SafeHtml {
  // The date stays in one piece on a small phone.
  const day = dayLabel(event.day).replaceAll(' ', '\u00a0');
  return html`<li class="needs-row">
    <div class="needs-what">
      <strong>${leftWords(after)}</strong>
      <span class="muted">${memberText(event.title)} · ${day}</span>
    </div>
    <a class="button" href="${paidList(eventId)}"
      >Open paid list<span class="sr-only">
        for ${memberText(event.title)}</span
      ></a
    >
  </li>`;
}
