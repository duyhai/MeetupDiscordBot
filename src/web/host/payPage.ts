import dayjs from 'dayjs';

import Configuration from '../../configuration.js';
import {
  HANDLES_SHOWN_DAYS,
  METHOD_NAMES,
  PAY_METHODS,
  PayMethod,
  dollars,
  payByDate,
  shownHandle,
} from '../../lib/fees/feeRules.js';
import { noteFor } from '../../lib/fees/payCode.js';
import { payLink } from '../../lib/fees/payLinks.js';
import { EventHeader, PayView, notReceived } from '../../lib/fees/payView.js';
import type {
  EventFee,
  FeePayment,
} from '../../lib/repositories/postgresEventFeeRepository.js';
import { tz } from '../../util/timezone.js';
import {
  SafeHtml,
  html,
  memberText,
  pageLink,
  payAppHref,
  safeHref,
} from '../html.js';
import { FEE_PAGE } from './feePages.js';
import { dayLabel } from './hostPageKit.js';
import { HOST_BASE } from './hostSession.js';

export const PAY_PAGE = `${HOST_BASE}/pay`;
/** In a host's own preview. Never a real attendee's code. */
const SAMPLE_CODE = 'K7Q2';

export const MONEY_NOTE =
  'Only members going to this event can see this page. The group does not hold or handle this money.';
export const RSVP_UNAVAILABLE = "We can't check your RSVP right now";
export const PAGE_UNAVAILABLE = "We can't open this page right now";

/** The signed-in person, as the page's foot shows them. */
export interface PayPageViewer {
  name: string;
  csrfToken: string;
  /** Hosts and members have a dashboard to go back to; an attendee does not. */
  hasDashboard: boolean;
}

export interface PayPageInput {
  slug: string;
  view: Exclude<PayView, { kind: 'not-found' }>;
  viewer?: PayPageViewer;
  now: Date;
  /** `?app=`: the way to pay the person picked. */
  app?: string;
  /**
   * `?again=1`: their session ended as they pressed a button here. Only
   * ever shown on the signed-out page.
   */
  signedOutAgain?: boolean;
}

const localDay = (at: Date) => tz(dayjs(at)).format('YYYY-MM-DD');
/** 'Dee' from 'Sample Dee' would be wrong: the name is shown as Meetup has it. */
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/**
 * The host in a sentence. Without a name it is "the host", whole, with a
 * capital where a sentence starts; "your host" then has no name after it.
 */
function hostWords(event: EventHeader) {
  const name = event.hostName;
  if (name === undefined) {
    const [the, The] = [html`the host`, html`The host`];
    return { full: the, Full: The, first: the, First: The, your: null };
  }
  const full = memberText(name);
  const first = memberText(firstName(name));
  return { full, Full: full, first, First: first, your: full };
}

/** The group's organizers, as Meetup lists them, each with a way to write. */
const ORGANIZERS_URL = `https://www.meetup.com/${Configuration.meetup.groupUrlName}/members/?op=leaders`;

const organizers = () =>
  html`<a href="${safeHref(ORGANIZERS_URL) ?? ''}" rel="noopener noreferrer"
    >the group's organizers</a
  >`;

/** What to write to someone who does not have the host's paid list. */
const SAY_HOW = 'say how and when you paid, and give your code.';

/** Who to message: the host by first name, or the group's organizers. */
function whoToAsk(event: EventHeader): SafeHtml {
  return event.askOrganizers ? organizers() : hostWords(event).first;
}

/** "your host, Dee Sample,": `end` is the comma or stop that follows a name. */
function yourHost(event: EventHeader, end: ',' | '' = ''): SafeHtml {
  if (event.askOrganizers) {
    return organizers();
  }
  const { your } = hostWords(event);
  return your ? html`your host, ${your}${end}` : html`your host`;
}

function meetupLink(event: EventHeader, label: string): SafeHtml | '' {
  const href = safeHref(event.eventUrl);
  // noreferrer: Meetup never learns this page's address.
  return href
    ? html`<a href="${href}" rel="noopener noreferrer">${label}</a>`
    : '';
}

function payHead(event: EventHeader): SafeHtml {
  const start = tz(dayjs(event.startsAt));
  const link = meetupLink(event, 'Event on Meetup');
  const by = event.hostName && html`Hosted by ${memberText(event.hostName)}`;
  return html`<div class="payhead">
    <div class="pay-date">
      <b>${start.format('MMM')}</b><i>${start.format('D')}</i
      ><u>${start.format('ddd h:mm A').replace(':00', '')}</u>
    </div>
    <div>
      <h1>${memberText(event.title)}</h1>
      <span class="muted">${by ?? ''}${by && link ? ' · ' : ''}${link}</span>
    </div>
  </div>`;
}

function foot(input: PayPageInput, note = true): SafeHtml {
  const { viewer } = input;
  return html`${note ? html`<p class="fine">${MONEY_NOTE}</p>` : ''}
  ${
    viewer
      ? html`<form
          method="post"
          action="${pageLink(`${HOST_BASE}/logout`)}"
          class="pay-foot"
        >
          <input type="hidden" name="_csrf" value="${viewer.csrfToken}" />
          <span class="fine">Signed in as ${memberText(viewer.name)}.</span>
          ${
            viewer.hasDashboard
              ? html`<a href="${pageLink(HOST_BASE)}">Host dashboard</a>`
              : ''
          }
          <button type="submit" class="ghost">Sign out</button>
        </form>`
      : ''
  }`;
}

const perPerson = (amountCents: number) =>
  html`<div class="amount">
    <span class="n">${dollars(amountCents)}</span
    ><span class="to">per person · paid to the host</span>
  </div>`;

function statusBox(title: string, line: SafeHtml | string): SafeHtml {
  return html`<div class="pay-status">
    <div class="txt"><strong>${title}</strong><span>${line}</span></div>
  </div>`;
}

/** `asked`: the page already says who to ask, and how. */
function refundText(
  fee: EventFee,
  event: EventHeader,
  asked = false,
): SafeHtml {
  const { first: host, First: Host } = hostWords(event);
  const payBy = dayLabel(payByDate(localDay(event.startsAt), fee.payByDays));
  switch (fee.refundLine) {
    case 'until-pay-by':
      return html`${Host} refunds you if you cancel before ${payBy}. Refunds
      come from ${host}, the same way you paid.`;
    case 'none':
      return html`${Host} does not give refunds if you cancel. If the event is
      cancelled, ask ${host} directly.`;
    default:
      return html`${Host} decides refunds case by
      case.${asked ? '' : html` Ask ${host} directly, the same way you paid.`}`;
  }
}

const refundFold = (fee: EventFee, event: EventHeader) =>
  html`<details class="acc">
    <summary>If you cancel or the event is cancelled</summary>
    <div class="in"><p>${refundText(fee, event)}</p></div>
  </details>`;

/** Hidden until FEE_COPY_SCRIPT finds a clipboard. Ids are literals. */
function copyFrom(id: 'pay-handle' | 'pay-code' | 'pay-amount'): SafeHtml {
  // prettier-ignore
  return html`<button type="button" class="ghost" data-copy-from="${id}" hidden>Copy</button>`;
}

const METHOD_NOTE: Record<PayMethod, string> = {
  venmo: 'Venmo notes can be public.',
  paypal:
    'PayPal has no note on this link, so paste your code into the note yourself.',
  zelle: 'No link exists for Zelle. Copy these into your bank app.',
  cashapp: 'Copy the $cashtag into Cash App.',
};

/** Where and how to send it, for one way to pay. `code` may be the sample. */
function details(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'pay' | 'host-preview' }>,
  code: string,
  totalCents: number,
): SafeHtml {
  const { fee, handles, event } = view;
  const offered = PAY_METHODS.filter((m) => handles[m] !== undefined);
  if (offered.length === 0) {
    return html`<p class="note attn">
      ${hostWords(event).First} has not added a way to pay yet. Check back
      later, or ask on the event page.
    </p>`;
  }
  const picked = offered.find((m) => m === input.app) ?? offered[0];
  const handle = handles[picked] ?? '';
  const note = noteFor(code);
  const link = payAppHref(payLink(picked, handle, totalCents, note));
  const pills = offered.map((method) => {
    const href = pageLink(`${PAY_PAGE}/${fee.slug}`, { app: method });
    const name = METHOD_NAMES[method];
    // prettier-ignore
    return method === picked
      ? html`<a class="method on" aria-current="true" href="${href}">${name}</a>`
      : html`<a class="method" href="${href}">${name}</a>`;
  });
  const openLabel =
    picked === 'venmo'
      ? 'Open Venmo with this filled in'
      : 'Open PayPal with the amount filled in';
  return html`<div class="stepn"><i>1</i><b>Pick how you pay</b></div>
    <div class="methods">${pills}</div>
    <div class="stepn"><i>2</i><b>Send it, with your code in the note</b></div>
    <div class="kv">
      <span class="txt"
        ><span class="k">${METHOD_NAMES[picked]}</span
        ><span class="v" id="pay-handle"
          >${shownHandle(picked, handle)}</span
        ></span
      >${copyFrom('pay-handle')}
    </div>
    <div class="kv">
      <span class="txt"
        ><span class="k">Amount</span
        ><span class="v" id="pay-amount">${dollars(totalCents)}</span></span
      >${copyFrom('pay-amount')}
    </div>
    <div class="kv code">
      <span class="txt"
        ><span class="k">Your code, for the note</span
        ><span class="v" id="pay-code">${note}</span></span
      >${copyFrom('pay-code')}
    </div>
    ${
      link
        ? html`<a class="button big" href="${link}" rel="noopener noreferrer"
            >${openLabel}</a
          >`
        : ''
    }
    <p class="fine">
      The code is how ${hostWords(event).first} knows it was you. Please put
      nothing else in the note. ${METHOD_NOTE[picked]}
    </p>`;
}

function amountLine(
  view: Extract<PayView, { kind: 'pay' | 'host-preview' }>,
  totalCents: number,
  people: number,
  /** The day it is, while they still have to pay. */
  today?: string,
): SafeHtml {
  const { fee, event } = view;
  const dueDay = payByDate(localDay(event.startsAt), fee.payByDays);
  const due =
    today !== undefined && today > dueDay
      ? 'due now'
      : `by ${dayLabel(dueDay)}`;
  const guests = people - 1;
  const who =
    guests > 0 ? ` · you + ${guests} ${guests === 1 ? 'guest' : 'guests'}` : '';
  return html`<div class="amount">
      <span class="n">${dollars(totalCents)}</span
      ><span class="to">to ${hostWords(event).full}${who} · ${due}</span>
    </div>
    <p class="muted">Covers: ${fee.covers}. You pay the host directly.</p>`;
}

const sayButton = (method: PayMethod) =>
  html`<button type="submit" class="ghost" name="method" value="${method}">
    ${`I've paid with ${METHOD_NAMES[method]}`}
  </button>`;

function payBody(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'pay' }>,
): SafeHtml {
  const { fee, event, payment } = view;
  const { first: host, First: Host } = hostWords(event);
  const csrf = input.viewer?.csrfToken ?? '';
  const picked =
    PAY_METHODS.find((m) => m === input.app && view.handles[m] !== undefined) ??
    PAY_METHODS.find((m) => view.handles[m] !== undefined);
  // Any way this fee takes can be said, also one whose detail the host has
  // deleted since: they may have paid before that. Only the name is shown.
  const sayable = [
    ...(picked === undefined ? [] : [picked]),
    ...fee.methods.filter((m) => view.handles[m] === undefined),
  ];
  const sayButtons =
    sayable.length > 1
      ? html`<div class="actions">${sayable.map(sayButton)}</div>`
      : sayable.map(sayButton);
  const tellHead =
    picked === undefined
      ? html`<div class="stepn"><b>Already paid? Tell ${host}</b></div>`
      : html`<div class="stepn"><i>3</i><b>Tell ${host} you sent it</b></div>`;
  const said = payment.state === 'says_paid';
  // The host looked, and it was not there.
  const missing =
    payment.state === 'unpaid' && payment.notReceivedAt instanceof Date;
  const saidWith = payment.method
    ? ` with ${METHOD_NAMES[payment.method]}`
    : '';
  const saidOn = payment.saidAt
    ? ` on ${tz(dayjs(payment.saidAt)).format('MMM D')}`
    : '';
  const tell =
    sayable.length === 0
      ? ''
      : html`${tellHead}
          <form
            method="post"
            action="${pageLink(`${PAY_PAGE}/${said ? 'unsay' : 'said'}`)}"
            class="pay-status"
          >
            <input type="hidden" name="_csrf" value="${csrf}" />
            <input type="hidden" name="slug" value="${fee.slug}" />
            <input type="hidden" name="amount" value="${view.totalCents}" />
            <div class="txt">
              <strong
                >${
                  said
                    ? `You said you paid${saidWith}${saidOn}`
                    : missing
                      ? html`${Host} did not get your payment yet`
                      : 'Not marked paid yet'
                }</strong
              ><span
                >${
                  said
                    ? html`${Host} still has to check and tick you off.`
                    : missing
                      ? html`Check that it was sent. If it was, message ${host}.
                        If you send it again, press the button.`
                      : html`${Host} ticks you off after checking.`
                }</span
              >
            </div>
            ${said ? html`<button type="submit" class="ghost">Undo</button>` : sayButtons}
          </form>`;
  if (payment.state === 'refunded') {
    const on = payment.refundedAt
      ? ` on ${tz(dayjs(payment.refundedAt)).format('MMM D')}`
      : '';
    const how = html`<summary>Pay again</summary>
      <div class="in">
        ${details(input, view, view.code, view.totalCents)} ${tell}
      </div>`;
    return html`<div class="card">
        ${amountLine(
          view,
          payment.amountCents ?? view.totalCents,
          payment.people,
        )}
        ${statusBox(
          `Refunded${on}`,
          html`${Host} marked your payment as
          refunded.${
            notReceived(payment)
              ? html` ${Host} did not get your later payment. ${ifSent(event)}`
              : ''
          }`,
        )}
        ${notReceived(payment) ? codeBox(view.code) : ''}
      </div>
      ${
        // Picking another way to pay reloads the page: keep it open then.
        input.app === undefined
          ? html`<details class="acc">${how}</details>`
          : html`<details class="acc" open>${how}</details>`
      }
      ${refundFold(fee, event)}`;
  }
  if (payment.state === 'paid') {
    const on = payment.settledAt
      ? ` on ${tz(dayjs(payment.settledAt)).format('MMM D')}`
      : '';
    return html`<div class="card">
        ${amountLine(view, view.totalCents, view.people)}
        <div class="pay-status ok">
          <div class="txt">
            <strong>Paid. ${Host} ticked you off${on}</strong
            ><span>Nothing else to do.</span>
          </div>
        </div>
      </div>
      <details class="acc">
        <summary>Show the payment details again</summary>
        <div class="in">
          ${details(input, view, view.code, view.totalCents)}
        </div>
      </details>
      ${refundFold(fee, event)}`;
  }
  return html`<div class="card">
      ${amountLine(
        view,
        view.totalCents,
        view.people,
        said ? undefined : localDay(input.now),
      )}
      ${
        view.guestsKnown
          ? ''
          : html`<p class="fine">
              Bringing guests? The fee is per person, so send
              ${dollars(fee.amountCents)} for each of you.
            </p>`
      }
      ${details(input, view, view.code, view.totalCents)} ${tell}
    </div>
    ${refundFold(fee, event)}`;
}

/**
 * Going, while the host cannot settle the fee (EventHeader.askOrganizers):
 * their code and what is noted, "I've paid" and Undo, and who to message.
 * Nothing to pay with.
 */
function heldBody(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'pay' }>,
): SafeHtml {
  const { fee, event, payment } = view;
  const { first: host, First: Host } = hostWords(event);
  const day = (at: Date | null) => {
    return at ? ` on ${tz(dayjs(at)).format('MMM D')}` : '';
  };
  const cannotPay = statusBox(
    "You can't pay here right now",
    html`Message ${organizers()} on Meetup about the fee.`,
  );
  const form = (path: 'said' | 'unsay', words: SafeHtml, buttons: SafeHtml) =>
    html`<form
      method="post"
      action="${pageLink(`${PAY_PAGE}/${path}`)}"
      class="pay-status"
    >
      <input
        type="hidden"
        name="_csrf"
        value="${input.viewer?.csrfToken ?? ''}"
      />
      <input type="hidden" name="slug" value="${fee.slug}" />
      <input type="hidden" name="amount" value="${view.totalCents}" />
      <div class="txt">${words}</div>
      ${buttons}
    </form>`;
  // By name only: how they paid, never where.
  const sayPaid = (words: SafeHtml) =>
    form(
      'said',
      words,
      html`<div class="actions">
        ${PAY_METHODS.filter((m) => fee.methods.includes(m)).map(sayButton)}
      </div>`,
    );
  const via = payment.method ? ` with ${METHOD_NAMES[payment.method]}` : '';
  let noted: SafeHtml;
  switch (payment.state) {
    case 'says_paid':
      noted = form(
        'unsay',
        html`<strong>You said you paid${via}${day(payment.saidAt)}</strong
          ><span
            >Nothing else to do here. Questions? Message ${organizers()} on
            Meetup.</span
          >`,
        html`<button type="submit" class="ghost">Undo</button>`,
      );
      break;
    case 'paid':
      noted = html`<div class="pay-status ok">
        <div class="txt">
          <strong>Paid. ${Host} ticked you off${day(payment.settledAt)}</strong
          ><span>Nothing else to do.</span>
        </div>
      </div>`;
      break;
    case 'refunded':
      noted = html`${statusBox(
        `Refunded${day(payment.refundedAt)}`,
        html`${Host} marked your payment as
        refunded.${
          notReceived(payment)
            ? html` ${Host} did not get your later payment. ${ifSent(event)}`
            : ''
        }`,
      )}
      ${cannotPay}
      ${sayPaid(
        html`<strong>Already paid again?</strong
          ><span
            >If you sent ${dollars(view.totalCents)} again, press the button for
            how you paid, so it is noted here.</span
          >`,
      )}`;
      break;
    default:
      noted = html`${cannotPay}
      ${sayPaid(
        notReceived(payment)
          ? html`<strong>${Host} did not get your payment yet</strong
              ><span
                >${ifSent(event)} If you sent it again, press the button for how
                you paid.</span
              >`
          : html`<strong>Already paid?</strong
              ><span
                >If you sent ${host} the money, press the button for how you
                paid, so it is noted here.</span
              >`,
      )}`;
  }
  // Refunded: what they were given back, as the page always shows it.
  const refunded = payment.state === 'refunded';
  const people = refunded ? payment.people : view.people;
  const amountCents =
    (refunded ? payment.amountCents : null) ?? view.totalCents;
  return html`<div class="card">
      ${heldAmount(fee, amountCents, people)}
      ${
        view.guestsKnown
          ? ''
          : html`<p class="fine">
              Bringing guests? The fee is ${dollars(fee.amountCents)} for each
              of you.
            </p>`
      }
      ${codeBox(view.code)} ${noted}
    </div>
    <details class="acc">
      <summary>If you cancel or the event is cancelled</summary>
      <div class="in">
        <p>
          If you already paid, message ${organizers()} on Meetup about a refund:
          ${SAY_HOW}
        </p>
      </div>
    </details>`;
}

const coversLine = (fee: EventFee) =>
  fee.covers && html`<p class="muted">Covers: ${fee.covers}.</p>`;

/** The amount alone: not who to send it to, nor by when. */
function heldAmount(
  fee: EventFee,
  totalCents: number,
  people: number,
): SafeHtml {
  const guests = people - 1;
  const who =
    guests > 0 ? ` + ${guests} ${guests === 1 ? 'guest' : 'guests'}` : '';
  return html`<div class="amount">
      <span class="n">${dollars(totalCents)}</span
      ><span class="to">for you${who}</span>
    </div>
    ${coversLine(fee)}`;
}

function previewBody(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'host-preview' }>,
): SafeHtml {
  const { fee, event } = view;
  if (event.askOrganizers) {
    return html`<div class="card">
      <div class="amount">
        <span class="n">${dollars(fee.amountCents)}</span
        ><span class="to">per person</span>
      </div>
      ${coversLine(fee)}
      ${statusBox(
        'Your co-host set this fee',
        html`Hosts do not pay it. People going can't pay here right now. This
        page tells them to message ${organizers()} on Meetup.`,
      )}
    </div>`;
  }
  if (!view.own) {
    return html`<div class="card">
      ${amountLine(view, fee.amountCents, 1, localDay(input.now))}
      ${statusBox(
        'Your co-host set this fee',
        html`Hosts do not pay it. People going see where and how to pay
        ${hostWords(event).full} here.`,
      )}
    </div>`;
  }
  return html`<p class="note info">
      This is your own event, so this is a preview of what people going see. The
      code is a sample: each person gets their own.
      <a href="${pageLink(FEE_PAGE, { event: fee.meetupEventId })}"
        >Change the fee</a
      >
    </p>
    <div class="card">
      ${amountLine(view, fee.amountCents, 1, localDay(input.now))}
      ${details(input, view, SAMPLE_CODE, fee.amountCents)}
    </div>
    ${refundFold(fee, event)}`;
}

/** What a payment row says, in the person's own words. */
function saidLine(payment: FeePayment, event: EventHeader): SafeHtml | string {
  const { Full: host } = hostWords(event);
  const day = (at: Date | null) => {
    return at ? ` on ${tz(dayjs(at)).format('MMM D')}` : '';
  };
  const via = payment.method ? ` with ${METHOD_NAMES[payment.method]}` : '';
  switch (payment.state) {
    case 'says_paid':
      return `You said you paid${via}${day(payment.saidAt)}.`;
    case 'paid':
      return html`${host} marked you as paid${day(payment.settledAt)}.`;
    case 'refunded':
      return html`${host} marked your payment as
      refunded${day(payment.refundedAt)}.${
        notReceived(payment)
          ? html` ${host} did not get your later payment.`
          : ''
      }`;
    default:
      return notReceived(payment)
        ? html`${host} did not get your payment.`
        : 'You had not marked this as paid.';
  }
}

function ifSent(event: EventHeader): SafeHtml {
  return event.askOrganizers
    ? html`If you did send it, message ${organizers()} on Meetup: ${SAY_HOW}`
    : html`If you did send it, message ${hostWords(event).first} on Meetup and
      give your code.`;
}

/** What is left to do about a refund, or about a payment that never came. */
function askAfter(payment: FeePayment, event: EventHeader): SafeHtml | '' {
  if (notReceived(payment)) {
    return html`<p>${ifSent(event)}</p>`;
  }
  return payment.state === 'refunded'
    ? html`<p>
        Did the refund not arrive? Message ${whoToAsk(event)} on Meetup and give
        your code.
      </p>`
    : '';
}

const codeBox = (code: string) =>
  html`<div class="kv code">
    <span class="txt"
      ><span class="k">Your code</span
      ><span class="v">${noteFor(code)}</span></span
    >
  </div>`;

/**
 * HANDLES_SHOWN_DAYS after the event: no way to pay is shown any more.
 * Someone who opened the page in time still sees their code and what they
 * said.
 */
function closedBody(view: Extract<PayView, { kind: 'closed' }>): SafeHtml {
  const { payment, event } = view;
  const settled = payment?.state === 'paid' || payment?.state === 'refunded';
  const who = yourHost(event, ',');
  return html`<div class="card">
    ${statusBox(
      'This page no longer shows how to pay',
      html`The event was ${HANDLES_SHOWN_DAYS} or more days ago.
      ${
        settled
          ? html`Questions about the fee? Message ${who} on Meetup.`
          : html`Message ${who} on Meetup about the fee.`
      }`,
    )}
    ${
      payment
        ? html`${codeBox(payment.code)}
            <p class="muted">${saidLine(payment, event)}</p>`
        : ''
    }
  </div>`;
}

function ifSpotOpens(event: EventHeader): string {
  return event.askOrganizers
    ? 'If a spot opens for you, come back to this page.'
    : 'If a spot opens for you, this page will show where and how to pay.';
}

/** They paid or said so, and are not going any more. Nothing to pay with. */
function leftBody(
  view: Extract<PayView, { kind: 'left' }>,
  now: Date,
): SafeHtml {
  const { payment, event, fee, waitlisted } = view;
  const { full: host, first } = hostWords(event);
  const theirs = payment.state === 'says_paid' || payment.state === 'paid';
  let ask = askAfter(payment, event);
  if (theirs && event.askOrganizers) {
    ask = html`<h2>Want your money back?</h2>
      <p>Message ${organizers()} on Meetup: ${SAY_HOW}</p>`;
  } else if (theirs) {
    ask = html`<h2>Want your money back?</h2>
      <p>${refundText(fee, event, true)}</p>
      <p>
        ${fee.refundLine === 'none' ? 'Questions? ' : ''}Message ${first} on
        Meetup and give your code.
      </p>`;
  }
  const rsvp = meetupLink(event, 'RSVP on Meetup');
  const nothingMore = 'There is nothing more to pay.';
  return html`<div class="card">
      ${
        // An unpaid row can still hold an old amount (see payView).
        payment.state === 'unpaid' || payment.amountCents === null
          ? ''
          : html`<div class="amount">
              <span class="n">${dollars(payment.amountCents)}</span
              ><span class="to">to ${host}</span>
            </div>`
      }
      ${codeBox(payment.code)}
      <p class="muted">${saidLine(payment, event)}</p>
      ${
        waitlisted
          ? statusBox(
              "You're on the waitlist now",
              // The host does not have their money: a spot would cost it.
              theirs
                ? nothingMore
                : `Don't pay again yet. ${ifSpotOpens(event)}`,
            )
          : statusBox("You're not going to this event any more", nothingMore)
      }
      <div class="after-ask">${ask}</div>
    </div>
    ${
      waitlisted || now >= event.startsAt
        ? ''
        : html`<p class="fine">
            Coming after all? ${rsvp || 'RSVP on Meetup'}, then come back to
            this link.
          </p>`
    }`;
}

/** What someone with a payment row sees once the event is cancelled. */
function cancelledBody(
  view: Extract<PayView, { kind: 'cancelled' }>,
): SafeHtml {
  const { payment, event } = view;
  // Only the host having their money is something to ask back.
  const theirs = payment.state === 'says_paid' || payment.state === 'paid';
  const ask = askAfter(payment, event);
  const refund = event.askOrganizers
    ? html`Message ${organizers()} on Meetup about a refund: ${SAY_HOW}`
    : html`Ask ${yourHost(event, ',')} about a refund.`;
  return html`<div class="card">
    ${statusBox(
      'This event was cancelled',
      theirs ? refund : 'There is nothing to pay any more.',
    )}
    ${codeBox(view.code)}
    <p class="muted">${saidLine(payment, event)}</p>
    ${ask && html`<div class="after-ask">${ask}</div>`}
  </div>`;
}

const signInLink = (slug: string) =>
  pageLink(`${HOST_BASE}/auth/meetup/start`, { next: `${PAY_PAGE}/${slug}` });

function signedOutNote(input: PayPageInput): SafeHtml | '' {
  return input.signedOutAgain
    ? html`<p class="note attn">
        You were signed out, and nothing was changed. Sign in again to carry on.
      </p>`
    : '';
}

/** A cancelled event, for anyone. Says nothing about any payment. */
function cancelledPublicBody(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'cancelled-public' }>,
): SafeHtml {
  const { event } = view;
  const nothing = statusBox(
    'This event was cancelled',
    'There is nothing to pay any more.',
  );
  if (!view.canSignIn) {
    const href = safeHref(event.eventUrl);
    return html`<div class="card">
      ${nothing}
      <div class="after-ask">
        <h2>Did you already pay?</h2>
        <p>
          Message ${yourHost(event, ',')} on Meetup. Say how and when you paid,
          and give the code from your payment note, if you have one.
        </p>
        ${
          event.askOrganizers
            ? ''
            : html`<p>
                Any refund would come from ${hostWords(event).first}, the same
                way you paid.
              </p>`
        }
        ${
          href && !event.askOrganizers
            ? html`<p>
                <a class="button" href="${href}" rel="noopener noreferrer"
                  >Open the event on Meetup</a
                >
              </p>`
            : ''
        }
      </div>
    </div>`;
  }
  return html`${signedOutNote(input)}
    <div class="card">
      ${nothing}
      <div class="after-ask">
        <h2>Did you already pay?</h2>
        <p>
          Sign in to see your code and what is noted about your payment. Then
          ask ${yourHost(event, ',')} about a refund.
        </p>
      </div>
      <div class="signin">
        <a class="button" href="${signInLink(input.slug)}"
          >Sign in with Meetup to see your code</a
        >
        <p class="fine">
          This works if you opened this page while you were going. We never post
          or change anything on your Meetup account.
        </p>
      </div>
    </div>`;
}

function signedOutBody(
  input: PayPageInput,
  view: Extract<PayView, { kind: 'signed-out' }>,
): SafeHtml {
  const rsvp = meetupLink(view.event, 'RSVP on Meetup first');
  return html`${signedOutNote(input)}
    <div class="card">
      ${perPerson(view.amountCents)}
      <p class="muted">Covers: ${view.covers}.</p>
      <div class="lockrow">
        <span>Where to pay</span><span class="bar"></span><span>hidden</span>
      </div>
      <div class="lockrow">
        <span>Your code</span><span class="bar"></span><span>hidden</span>
      </div>
      <div class="signin">
        <a class="button" href="${signInLink(input.slug)}"
          >Sign in with Meetup to see how to pay</a
        >
        <p class="fine">
          We only check that you RSVP'd. We never post or change anything on
          your Meetup account.
        </p>
      </div>
    </div>
    <details class="acc">
      <summary>Why do I need to sign in?</summary>
      <div class="in">
        <p>
          The host's payment details are private. Only people going to this
          event can see them, and each person gets their own code so the host
          knows who paid.
        </p>
      </div>
    </details>
    <p class="fine">
      Not going yet? ${rsvp || 'RSVP on Meetup first'}, then come back to this
      link.
    </p>`;
}

/** The body of a pay page, for one PayView. Only `pay` and `host-preview` reach a handle. */
export function payPageBody(input: PayPageInput): SafeHtml {
  const { view } = input;
  let inner: SafeHtml;
  let note = false;
  switch (view.kind) {
    case 'pay':
      inner = view.event.askOrganizers
        ? heldBody(input, view)
        : payBody(input, view);
      note = true;
      break;
    case 'host-preview':
      inner = previewBody(input, view);
      note = true;
      break;
    case 'signed-out':
      inner = signedOutBody(input, view);
      break;
    case 'waitlist':
      inner = html`<div class="card">
        ${perPerson(view.amountCents)}
        ${statusBox(
          "You're on the waitlist. Don't pay yet",
          ifSpotOpens(view.event),
        )}
      </div>`;
      break;
    case 'not-going':
      inner = html`<div class="card">
        ${perPerson(view.amountCents)}
        ${statusBox(
          "You're not on the list for this event",
          html`${meetupLink(view.event, 'RSVP on Meetup first') || 'RSVP on Meetup first'},
          then come back to this link.`,
        )}
      </div>`;
      break;
    case 'closed':
      inner = closedBody(view);
      break;
    case 'left':
      inner = leftBody(view, input.now);
      break;
    case 'cancelled-public':
      inner = cancelledPublicBody(input, view);
      break;
    case 'cancelled':
      inner = cancelledBody(view);
      break;
    case 'removed':
      inner = html`<div class="card">
        ${statusBox(
          'This event has no fee any more',
          view.event.askOrganizers
            ? html`If you already paid, message ${organizers()} on Meetup about
              it.`
            : 'If you already paid the host, ask them about it directly.',
        )}
      </div>`;
      break;
    default:
      inner = html`<div class="card">
        ${statusBox(
          view.cannotOpen ? PAGE_UNAVAILABLE : RSVP_UNAVAILABLE,
          view.cannotOpen
            ? 'Please try again in a few minutes.'
            : 'Nothing is wrong on your side, and nothing was changed. Please try again in a few minutes.',
        )}
      </div>`;
  }
  const head =
    view.event === undefined ? html`<h1>Event fee</h1>` : payHead(view.event);
  return html`<div class="pay">${head}${inner}${foot(input, note)}</div>`;
}

/** What an address with no fee behind it says. */
export function payNotFoundBody(): SafeHtml {
  return html`<div class="pay">
    <div class="card">
      <h1>No pay page here</h1>
      <p>
        This address does not lead to an event fee. Check the link in the
        event's description on Meetup.
      </p>
    </div>
  </div>`;
}
