import dayjs from 'dayjs';

import { dollars } from '../../lib/fees/feeRules.js';
import {
  PAID_GROUPS,
  PaidGroup,
  PaidList,
  PaidPill,
  PaidRow,
  TickAction,
} from '../../lib/fees/paidList.js';
import { tz } from '../../util/timezone.js';
import { SafeHtml, html, memberText, pageLink } from '../html.js';
import { FEE_PAGE, FEE_PAID_PAGE, FEE_TELL_PAGE } from './feePages.js';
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
  'paid-not-going': 'Paid, no longer going',
  waitlist: 'Waitlist',
};
const BUTTONS: Record<TickAction, string> = {
  confirm: 'Confirm',
  'mark-paid': 'Mark paid',
  undo: 'Undo',
  refund: 'Mark refunded',
};
const BUTTON_CLASS: Record<TickAction, string> = {
  confirm: '',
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

/** '$15 · Venmo · Dec 4', the app by its name alone. */
function detail(row: PaidRow, now: Date): string {
  if (row.group === 'waitlist') {
    return 'Not asked to pay';
  }
  if (row.refund) {
    const { amountCents, at } = row.refund;
    const on = at === null ? '' : ` on ${tz(dayjs(at)).format('MMM D')}`;
    return `${dollars(row.amountCents)} · refunded ${dollars(amountCents)}${on}`;
  }
  const settled = row.state === 'paid' || row.state === 'refunded';
  return [
    dollars(row.amountCents),
    row.state === 'unpaid' && row.opened ? 'opened the page' : undefined,
    row.method ?? undefined,
    row.when === null
      ? undefined
      : settled
        ? tz(dayjs(row.when)).format('MMM D')
        : shortWhen(row.when, now),
    row.state === 'says_paid' && row.going === false
      ? 'no longer going'
      : undefined,
  ]
    .filter((part) => part !== undefined)
    .join(' · ');
}

const tick = () =>
  html`<svg class="pl-tick" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M2 6.5 4.8 9.3 10 3" />
  </svg>`;

export interface PaidListPageInput {
  event: {
    id: string;
    title: string;
    /** YYYY-MM-DD in the group's timezone. */
    day: string;
  };
  amountCents: number;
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
  /** After a press without scripts. */
  notice?: 'done' | 'stale' | 'not-now';
}

function rowItem(input: PaidListPageInput, row: PaidRow): SafeHtml {
  const { action } = row;
  const quote = action === null ? undefined : row.can[action];
  const guests = row.people > 1 ? ` +${row.people - 1}` : '';
  const paid = row.pill === 'Paid';
  return html`<li
    class="${row.group === 'waitlist' ? 'waiting' : ''}"
    data-pl-row="${row.meetupMemberId}"
  >
    <div class="who">
      <strong>${memberText(row.name)}${guests}</strong>
      <span class="${PILL_CLASS[row.pill]}"
        >${paid ? tick() : ''}${row.pill}</span
      >
      <span class="sub">${detail(row, input.now)}</span>
    </div>
    <span class="code">${row.code ?? ''}</span>
    <div class="act">
      ${
        action === null || quote === undefined
          ? ''
          : html`<form
              method="post"
              action="${pageLink(`${FEE_PAID_PAGE}/tick`)}"
              data-pl-tick
            >
              <input type="hidden" name="_csrf" value="${input.csrfToken}" />
              <input type="hidden" name="event" value="${input.event.id}" />
              <input
                type="hidden"
                name="member"
                value="${row.meetupMemberId}"
              />
              <input type="hidden" name="action" value="${action}" />
              <input type="hidden" name="expect" value="${row.state}" />
              <input type="hidden" name="amount" value="${quote.amountCents}" />
              <input type="hidden" name="people" value="${quote.people}" />
              <button
                type="submit"
                class="${BUTTON_CLASS[action]}"
                aria-label="${BUTTONS[action]}: ${row.name}"
              >
                ${BUTTONS[action]}
              </button>
            </form>`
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
  return html`<h2 class="pl-grp">
      ${headingOf(group, rows)}
      ${
        group === 'says-paid'
          ? html`<span class="count">${rows.length}</span>`
          : `· ${rows.length}`
      }
    </h2>
    <ul class="pl">
      ${rows.map((row) => rowItem(input, row))}
    </ul>`;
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

/** Who paid (mockup fees-05, B grouped, v2). */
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
    <div class="card">${paidListPart(input)}</div>
    <div class="pl-toast" role="status" data-pl-toast></div>`;
}
