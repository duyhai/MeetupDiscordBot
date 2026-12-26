import dayjs from 'dayjs';

import type { AfterEvent } from '../../lib/fees/afterEvent.js';
import { PayMethod, dollars } from '../../lib/fees/feeRules.js';
import {
  PAID_GROUPS,
  PaidGroup,
  PaidList,
  PaidPill,
  PaidRow,
  PaidWith,
  TickAction,
  paidWithName,
} from '../../lib/fees/paidList.js';
import { tz } from '../../util/timezone.js';
import {
  SafeHtml,
  html,
  memberText,
  pageLink,
  paidHowTarget,
} from '../html.js';
import {
  FEE_PAGE,
  FEE_PAID_PAGE,
  FEE_TELL_PAGE,
  detailsLink,
} from './feePages.js';
import { dayLabel } from './hostPageKit.js';
import { HOST_BASE } from './hostSession.js';

export const TICK_STALE =
  'That row had already changed. Nothing was done. This is the list as it is now.';
/** The row is as it was, but this press does not fit it. */
export const TICK_NOT_NOW =
  "That can't be done for this person now. Nothing was done. This is the list as it is now.";
export const PAID_OFFLINE =
  "We can't reach Meetup right now, so this shows only what is saved here.";
const PAID_REMOVED =
  'This fee is removed, so nobody is asked to pay any more. The list stays so you can settle refunds.';
const PAID_CANCELLED =
  'This event was cancelled on Meetup, so nobody is asked to pay any more. The list stays so you can settle refunds.';

const HEADINGS: Record<PaidGroup, string> = {
  'says-paid': 'Say they paid',
  'not-paid': 'Not paid yet',
  paid: 'Paid',
  'refunded-going': 'Refunded, still going',
  'paid-not-going': 'Paid, no longer going',
  waitlist: 'Waitlist',
};
type PlainAction = Exclude<TickAction, 'how'>;
const BUTTONS: Record<PlainAction, string> = {
  confirm: 'Confirm',
  'not-received': 'Not received',
  'mark-paid': 'Mark paid',
  undo: 'Undo',
  refund: 'Mark refunded',
};
/** The class of the main button; behind the name all are ghost buttons. */
const BUTTON_CLASS: Record<PlainAction, string> = {
  confirm: '',
  'not-received': 'ghost',
  'mark-paid': 'ghost',
  undo: 'undo',
  refund: 'ghost',
};
const PILL_CLASS: Record<PaidPill, string> = {
  'Says paid': 'badge attn',
  'Not paid': 'badge neutral',
  'Not opened yet': 'badge neutral',
  Paid: 'badge ok',
  'Paid, not going': 'badge attn',
  Refunded: 'badge neutral',
  Waitlist: 'badge neutral',
};

/** '3h ago' today, 'yesterday', then 'Dec 4'; days are the group's. */
export function shortWhen(when: Date, now: Date): string {
  const [then, today] = [tz(dayjs(when)), tz(dayjs(now))];
  if (then.format('YYYY-MM-DD') === today.format('YYYY-MM-DD')) {
    const minutes = Math.floor((now.getTime() - when.getTime()) / 60_000);
    if (minutes < 1) {
      return 'just now';
    }
    return minutes < 60
      ? `${minutes}m ago`
      : `${Math.floor(minutes / 60)}h ago`;
  }
  if (
    then.format('YYYY-MM-DD') === today.subtract(1, 'day').format('YYYY-MM-DD')
  ) {
    return 'yesterday';
  }
  return then.format('MMM D');
}

/** The choices for "Paid how?", in the order they are offered. */
const WAYS: readonly PaidWith[] = [
  'cash',
  'venmo',
  'zelle',
  'paypal',
  'cashapp',
];

/** What the host may answer to "Paid how?" for this row. */
export const waysFor = (
  row: Pick<PaidRow, 'method'>,
  methods: readonly PayMethod[],
): PaidWith[] =>
  WAYS.filter(
    (way) =>
      way === 'cash' ||
      methods.includes(way) ||
      // Already recorded, though the fee no longer takes it.
      way === row.method,
  );

const day = (at: Date) => tz(dayjs(at)).format('MMM D');

/** '$15', and what they owe now when that is more. */
function money(row: PaidRow): string {
  const was = dollars(row.amountCents);
  if (row.owesNow === undefined) {
    return was;
  }
  const { people, amountCents } = row.owesNow;
  return people > 1
    ? `${was}, now ${dollars(amountCents)} for ${people}`
    : `${was}, fee is now ${dollars(amountCents)}`;
}

function refunded(row: PaidRow): string | undefined {
  if (!row.refund) {
    return undefined;
  }
  const { amountCents, at } = row.refund;
  if (amountCents === row.amountCents) {
    return `refunded${at === null ? '' : ` ${day(at)}`}`;
  }
  return `refunded ${dollars(amountCents)}${at === null ? '' : ` on ${day(at)}`}`;
}

/** '$15 · Venmo · Dec 4 · K7Q2', the app by its name alone. */
function detail(row: PaidRow, now: Date): SafeHtml {
  if (row.group === 'waitlist') {
    return html`Not asked to pay`;
  }
  const settled = row.state === 'paid' || row.state === 'refunded';
  const again = refunded(row);
  const after = [
    again,
    row.notReceived
      ? 'not received'
      : row.state === 'unpaid' && row.opened
        ? 'opened the page'
        : undefined,
    again === undefined && row.method !== null
      ? paidWithName(row.method)
      : undefined,
    again !== undefined || row.when === null
      ? undefined
      : settled
        ? day(row.when)
        : shortWhen(row.when, now),
    row.state === 'says_paid' && row.going === false
      ? 'no longer going'
      : undefined,
  ].filter((part) => part !== undefined);
  // Words, not a button: tapping the person opens the question.
  const ask =
    row.state === 'paid' && row.method === null
      ? html`<span class="pl-ask"> · <u>Paid how?</u></span>`
      : '';
  const code =
    row.code === null
      ? html` <span class="nowrap">· no code yet</span>`
      : html` <span class="nowrap"
          >· <span class="code">${row.code}</span></span
        >`;
  return html`${money(row)}${ask}${after.map((part) => ` · ${part}`)}${code}`;
}

const tick = () =>
  html`<svg class="pl-tick" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2 6.5 4.8 9.3 10 3" />
  </svg>`;

/** What each button behind the name does, in a line beside it. */
function why(row: PaidRow, action: PlainAction): string {
  switch (action) {
    case 'not-received':
      return `You looked and the money is not there. ${
        {
          'not-paid': 'Goes back to Not paid yet.',
          refunded: 'Goes back to Refunded.',
          'off-list': 'Takes them off this list.',
        }[row.withoutIt]
      }`;
    case 'refund':
      return 'You gave the money back.';
    case 'undo':
      return row.state === 'refunded'
        ? 'You marked this refunded by mistake. Goes back to Paid.'
        : 'You marked this paid by mistake. The money never came.';
    default:
      return 'They paid you again.';
  }
}

export interface PaidListPageInput {
  event: {
    id: string;
    title: string;
    /** YYYY-MM-DD in the group's timezone. */
    day: string;
  };
  amountCents: number;
  /** The ways to pay this fee takes. */
  methods: readonly PayMethod[];
  list: PaidList;
  csrfToken: string;
  now: Date;
  /** Generic text with the pay link. It names nobody. */
  reminder: string;
  /** The fee can still be changed: it is on and the event is to come. */
  canChange: boolean;
  /** Why nobody is asked to pay any more. */
  closed?: 'removed' | 'cancelled';
  /** Meetup could not say who is going. */
  offline: boolean;
  /** Once the event is over or cancelled: what is left, and until when. */
  after?: AfterEvent;
  /** After a press without scripts. */
  notice?: 'done' | 'stale' | 'not-now';
}

/**
 * One press as an ordinary form, so it works without scripts. `key` names
 * the button within its row, for PAID_LIST_SCRIPT.
 */
function pressForm(
  input: PaidListPageInput,
  row: PaidRow,
  action: TickAction,
  key: string,
  button: SafeHtml,
  way?: PaidWith,
): SafeHtml | '' {
  const quote = row.can[action];
  if (quote === undefined) {
    return '';
  }
  return html`<form
    method="post"
    action="${pageLink(`${FEE_PAID_PAGE}/tick`)}"
    data-pl-tick="${key}"
  >
    <input type="hidden" name="_csrf" value="${input.csrfToken}" />
    <input type="hidden" name="event" value="${input.event.id}" />
    <input type="hidden" name="member" value="${row.meetupMemberId}" />
    <input type="hidden" name="action" value="${action}" />
    <input type="hidden" name="expect" value="${row.state}" />
    <input type="hidden" name="amount" value="${quote.amountCents}" />
    <input type="hidden" name="people" value="${quote.people}" />
    <input type="hidden" name="version" value="${row.version}" />
    ${
      way === undefined
        ? ''
        : html`<input type="hidden" name="method" value="${way}" />
            <input type="hidden" name="seen" value="${row.method ?? ''}" />`
    }
    ${button}
  </form>`;
}

/** "Paid how?": saved as paid already, so it can be left alone. */
function howPart(input: PaidListPageInput, row: PaidRow): SafeHtml {
  return html`<div
    class="pl-how"
    role="group"
    aria-label="Paid how? ${row.name}"
    data-pl-how
  >
    ${paidHowTarget(row.meetupMemberId)}<b>Paid how?</b>
    ${waysFor(row, input.methods).map((way) => {
      const on = way === row.method;
      return pressForm(
        input,
        row,
        'how',
        `how-${way}`,
        html`<button
          type="submit"
          class="ghost${on ? ' on' : ''}"
          aria-pressed="${on ? 'true' : 'false'}"
        >
          ${on ? tick() : ''}${paidWithName(way)}
        </button>`,
        way,
      );
    })}
  </div>`;
}

/** What tapping the person opens: every press but the main one. */
function panel(input: PaidListPageInput, row: PaidRow): SafeHtml {
  return html`<div class="pl-panel">
    ${row.more.map((action) => {
      if (action === 'how') {
        return howPart(input, row);
      }
      return html`<div class="pl-do">
        ${pressForm(
          input,
          row,
          action,
          action,
          html`<button
            type="submit"
            class="ghost"
            aria-label="${BUTTONS[action]}: ${row.name}. ${why(row, action)}"
          >
            ${BUTTONS[action]}
          </button>`,
        )}<span class="why" aria-hidden="true">${why(row, action)}</span>
      </div>`;
    })}
  </div>`;
}

function rowItem(input: PaidListPageInput, row: PaidRow): SafeHtml {
  const { action } = row;
  const people = row.owesNow?.people ?? row.people;
  const guests = people > 1 ? ` +${people - 1}` : '';
  const opens = row.more.length > 0;
  // No block element: this is also what a <summary> may hold.
  const who = html`<span class="who">
    <strong>${memberText(row.name)}${guests}</strong>
    <span class="${PILL_CLASS[row.pill]}"
      >${row.pill === 'Paid' ? tick() : ''}${row.pill}</span
    >
    ${opens ? html`<span class="chev" aria-hidden="true"></span>` : ''}
    <span class="sub">${detail(row, input.now)}</span>
  </span>`;
  const classes = [
    row.group === 'waitlist' ? 'waiting' : '',
    // How much room the button on the right needs.
    action === 'refund' ? 'wide' : '',
    action === 'undo' ? 'slim' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return html`<li class="${classes}" data-pl-row="${row.meetupMemberId}">
    ${
      opens
        ? html`<details>
            <summary>${who}</summary>
            ${panel(input, row)}
          </details>`
        : who
    }
    <div class="act">
      ${
        action === null || action === 'how'
          ? ''
          : pressForm(
              input,
              row,
              action,
              action,
              html`<button
                type="submit"
                class="${BUTTON_CLASS[action]}"
                aria-label="${BUTTONS[action]}: ${row.name}"
              >
                ${BUTTONS[action]}
              </button>`,
            )
      }
    </div>
  </li>`;
}

/** Refunded people stay listed there while they go, or Meetup cannot say. */
function headingOf(group: PaidGroup, rows: readonly PaidRow[]): string {
  if (group !== 'paid-not-going' || rows.every((row) => row.going === false)) {
    return HEADINGS[group];
  }
  return rows.every((row) => row.state === 'refunded')
    ? 'Refunded'
    : 'Refunded or no longer going';
}

function groupBlock(input: PaidListPageInput, group: PaidGroup): SafeHtml | '' {
  const rows = input.list.groups[group];
  if (rows.length === 0) {
    return '';
  }
  const noCode = group === 'not-paid' && rows.some((row) => row.code === null);
  return html`<div data-pl-group="${group}">
    <h2 class="pl-grp">
      ${headingOf(group, rows)}
      ${
        group === 'says-paid'
          ? html`<span class="count">${rows.length}</span>`
          : `· ${rows.length}`
      }
    </h2>
    ${
      noCode
        ? html`<p class="pl-hint">
            People get a code when they open the pay link.
          </p>`
        : ''
    }
    <ul class="pl">
      ${rows.map((row) => rowItem(input, row))}
    </ul>
  </div>`;
}

/**
 * Everything that a press can change, and only that: PAID_LIST_SCRIPT puts
 * the answer to a press in its place.
 */
export function paidListPart(input: PaidListPageInput): SafeHtml {
  const { list } = input;
  const unpaid = list.groups['not-paid'].length;
  const nobody = PAID_GROUPS.every((group) => list.groups[group].length === 0);
  const remind = input.closed === undefined && unpaid > 0;
  return html`<div data-pl>
    ${
      list.peopleAsked === 0
        ? ''
        : html`<div class="pl-sum">
            <div>
              <div class="n">${list.peoplePaid} of ${list.peopleAsked}</div>
              <div class="l">people paid</div>
            </div>
            <div>
              <div class="n">${dollars(list.paidCents)}</div>
              <div class="l">of ${dollars(list.expectedCents)} expected</div>
            </div>
            <progress
              class="pl-bar"
              value="${list.peoplePaid}"
              max="${list.peopleAsked}"
              aria-label="People who paid"
            ></progress>
          </div>`
    }
    ${
      nobody
        ? html`<p class="muted">
            ${
              input.offline || input.closed
                ? 'There is nobody to list.'
                : 'Nobody is going yet. People show up here once they RSVP on Meetup.'
            }
          </p>`
        : PAID_GROUPS.map((group) => groupBlock(input, group))
    }
    ${
      list.guestsUnknown
        ? html`<p class="fine">
            Meetup did not say how many guests some people bring. Their amount
            here is for one person.
          </p>`
        : ''
    }
    <div class="actions">
      ${
        remind
          ? html`<a
                class="button ghost"
                href="${pageLink(FEE_TELL_PAGE, { event: input.event.id })}"
                data-pl-copy
                >Copy a reminder for the ${unpaid} not paid</a
              ><span hidden data-pl-reminder>${input.reminder}</span>`
          : ''
      }
      ${
        input.canChange
          ? html`<a
              class="button ghost"
              href="${pageLink(FEE_PAGE, { event: input.event.id })}"
              >Change fee</a
            >`
          : ''
      }
    </div>
  </div>`;
}

const TAKE_OFF_PAGE = `${FEE_PAID_PAGE}/off-home`;
const date = (at: Date) => html`<span class="nowrap">${day(at)}</span>`;

/** Whether the event is on Home, until when, and where the list is then. */
function afterNote(input: PaidListPageInput): SafeHtml | '' {
  const { after } = input;
  if (after === undefined) {
    return '';
  }
  if (after.state === 'open') {
    // My hosting lists past events only: a cancelled one is not there.
    return html`<div class="note info pl-over">
      <p>
        ${
          after.cancelled
            ? 'This event stays on your Home'
            : 'This event is over. It stays on your Home'
        }
        until everyone is settled, or until
        ${date(after.homeUntil)}.${
          after.cancelled
            ? ' After that nothing links to this list, because My hosting leaves out cancelled events.'
            : ''
        }
      </p>
      <form method="post" action="${pageLink(TAKE_OFF_PAGE)}">
        <input type="hidden" name="_csrf" value="${input.csrfToken}" />
        <input type="hidden" name="event" value="${input.event.id}" />
        <input type="hidden" name="seen" value="${input.now.getTime()}" />
        <button type="submit" class="ghost">Take it off Home</button>
      </form>
    </div>`;
  }
  return html`<p class="note">
    ${after.state === 'settled' ? 'Everyone is settled. ' : ''}This event is off
    your Home now.
    ${
      after.cancelled
        ? 'Save the address of this page if you still need the list. The site deletes it on'
        : 'You can still open this list from My hosting until'
    }
    ${date(after.listUntil)}.
  </p>`;
}

/** The note in its place. PAID_LIST_SCRIPT changes it with the list. */
const notePart = (input: PaidListPageInput) =>
  html`<div data-pl-note role="status">${afterNote(input)}</div>`;

/** What a press answers with: every part of the page it can change. */
export const paidListAnswer = (input: PaidListPageInput): SafeHtml =>
  html`${notePart(input)}${paidListPart(input)}`;

/** Who paid (mockups fees-05, B grouped, v2, and fees-row, B). */
export function paidListBody(input: PaidListPageInput): SafeHtml {
  const { event } = input;
  return html`<p class="crumb">
      <a href="${pageLink(HOST_BASE)}">Home</a> › ${memberText(event.title)}
    </p>
    <div class="hello">
      <h1>Who paid</h1>
      <span class="muted"
        >${memberText(event.title)} · ${dayLabel(event.day)} ·
        ${dollars(input.amountCents)} each</span
      >
    </div>
    ${
      input.notice === 'done'
        ? html`<p class="note info">Saved.</p>`
        : input.notice === 'stale'
          ? html`<p class="note attn">${TICK_STALE}</p>`
          : input.notice === 'not-now'
            ? html`<p class="note attn">${TICK_NOT_NOW}</p>`
            : ''
    }
    ${input.offline ? html`<p class="note attn">${PAID_OFFLINE}</p>` : ''}
    ${
      input.closed === undefined
        ? ''
        : html`<p class="note info">
            ${input.closed === 'removed' ? PAID_REMOVED : PAID_CANCELLED}
          </p>`
    }
    ${notePart(input)}
    <div class="card">${paidListPart(input)}</div>
    ${detailsLink()}
    <div class="pl-toast" role="status" data-pl-toast></div>`;
}
