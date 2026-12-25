import { randomUUID } from 'node:crypto';

import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { pacificToday, utcDateOnly } from '../../lib/helpers/suspensionList.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import {
  SuspensionComment,
  SuspensionDateEdit,
  SuspensionPageRow,
  SuspensionState,
} from '../../lib/repositories/postgresSuspensionRepository.js';
import {
  AddSuspensionCode,
  SUSPENSION_DAYS_MAX,
  SUSPENSION_NOTES_MAX,
  SuspensionReview,
} from '../../lib/suspensions/add.js';
import {
  CommentCode,
  SUSPENSION_COMMENT_MAX,
  isSubmissionKey,
} from '../../lib/suspensions/comment.js';
import {
  DateEditCode,
  FIRST_SUSPENSION_DAY,
} from '../../lib/suspensions/dateEdit.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl, memberText, pageLink } from '../html.js';
import { discordUserLink, memberHistoryLink, memberLink } from '../links.js';
import { loadStaffNames, staffLink } from '../staffNames.js';
import {
  dashboardPage,
  load,
  loadOptional,
  parseRowId,
  notFound,
  pacificDate,
  pacificDateTime,
  unavailable,
} from '../pageKit.js';
import { PAGE_SIZE, pageNav, parsePage } from '../paging.js';
import { collapsible } from '../ui/collapsible.js';
import { confirmModal } from '../ui/modal.js';
import { bannedTabPath } from './bannedTab.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { LeadershipDisplayCache } from './workspace.js';
import { leadershipOf, withDeadline } from './workspaceActions.js';

const logger = new Logger({ name: 'dashboard' });

const WHAT = 'Suspension records';
const STATES: readonly SuspensionState[] = ['active', 'past', 'voided'];
const TAB_LABELS: Record<SuspensionState, string> = {
  active: 'Active',
  past: 'Past',
  voided: 'Voided',
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `?state=`: one of the three record tabs (a plain string), else active. */
function parseState(value: unknown): SuspensionState {
  return STATES.find((s) => s === value) ?? 'active';
}

/** '/dashboard/suspensions/12/date': only for a record id from 1 to 2^31-1. Throws RangeError. */
export function suspensionDatePath(id: number): string {
  if (!Number.isSafeInteger(id) || id < 1 || id > 2 ** 31 - 1) {
    throw new RangeError('suspensionDatePath needs a record id');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.suspensionDate.replace(':id', String(id))}`;
}

/** '/dashboard/suspensions/12/comments': suspensionDatePath's rule. Throws RangeError. */
export function suspensionCommentsPath(id: number): string {
  if (!Number.isSafeInteger(id) || id < 1 || id > 2 ** 31 - 1) {
    throw new RangeError('suspensionCommentsPath needs a record id');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.suspensionComments.replace(':id', String(id))}`;
}

/** Fixed text per Edit date result. Nothing from the request is echoed. */
export const DATE_EDIT_MESSAGES = {
  'date-changed':
    'Date changed. The length and end date were worked out again, and the old date is kept on the record.',
  'date-confirmed':
    'Date confirmed. The suspension now counts in that month on Trends, and the confirmation is kept on the record.',
  'date-unchanged': 'That is already the date. Nothing changed.',
  'not-live': 'That suspension is voided or no longer exists. Nothing changed.',
  'date-taken':
    'This member already has another suspension on that date. Nothing changed.',
  overlaps:
    'On that date this suspension would overlap another of this member’s suspensions. Nothing changed.',
  reorders:
    'Another suspension sits between the old and new dates; void and re-record instead. Nothing changed.',
  'linked-month':
    'This suspension is linked to a no-show workspace card, and that date is ' +
    'outside the card’s month. Void it on the card and record it again to ' +
    'move it to another month.',
  'bad-date': `The date must be a real date from ${FIRST_SUSPENSION_DAY} through today.`,
  invalid:
    'That request could not be understood. Reload the page and try again.',
  error: 'That did not save. Please try again in a minute.',
  'not-leadership':
    'Only the 1.5 Leadership Team can change a suspension date. Nothing changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing changed; try again in a minute.',
} as const satisfies Record<
  DateEditCode | 'not-leadership' | 'leadership-unavailable',
  string
>;

export type DateEditResult = keyof typeof DATE_EDIT_MESSAGES;

export const isDateEditResult = (code: unknown): code is DateEditResult =>
  typeof code === 'string' && Object.hasOwn(DATE_EDIT_MESSAGES, code);

function dateEditNotice(code: unknown): SafeHtml | '' {
  if (!isDateEditResult(code)) {
    return '';
  }
  return code === 'date-changed' || code === 'date-confirmed'
    ? html`<p class="note info">${DATE_EDIT_MESSAGES[code]}</p>`
    : html`<p class="note attn">${DATE_EDIT_MESSAGES[code]}</p>`;
}

const isValidDate = (v: unknown): v is Date =>
  v instanceof Date && !Number.isNaN(v.getTime());

/** Text columns: a string, null, or absent. */
const isOptionalText = (v: unknown): boolean =>
  v === null || v === undefined || typeof v === 'string';

const TEXT_FIELDS = [
  'notes',
  'voidReason',
  'memberName',
  'linkedName',
  'voidedBy',
  'linkedDiscordId',
] as const;

/**
 * A row this tab can render; anything else is the 503 page, never a 500. A
 * voided-tab row must carry a valid void time.
 */
function isPageRow(
  row: unknown,
  state: SuspensionState,
): row is SuspensionPageRow {
  if (typeof row !== 'object' || row === null) {
    return false;
  }
  const r = row as Record<string, unknown>;
  return (
    Number.isSafeInteger(r.id) &&
    typeof r.memberId === 'string' &&
    isValidDate(r.suspendedAt) &&
    Number.isSafeInteger(r.durationDays) &&
    typeof r.lastDay === 'string' &&
    DAY.test(r.lastDay) &&
    (state === 'voided'
      ? isValidDate(r.voidedAt)
      : r.voidedAt === null ||
        r.voidedAt === undefined ||
        isValidDate(r.voidedAt)) &&
    TEXT_FIELDS.every((field) => isOptionalText(r[field]))
  );
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Stored name (at suspension time), then the members table, then the id. Never a live Meetup lookup. */
function memberCell(row: SuspensionPageRow): SafeHtml {
  const name = text(row.memberName) || text(row.linkedName) || row.memberId;
  const history = memberHistoryLink(row.memberId);
  return html`${memberLink({ id: row.memberId, name })}${
    row.linkedDiscordId
      ? html` · ${discordUserLink(row.linkedDiscordId, 'Discord')}`
      : ''
  }${history ? html` · <a href="${history}">No-show history</a>` : ''}`;
}

/** One date fix, as the record shows it. */
function editLine(
  edit: SuspensionDateEdit,
  names: Readonly<Record<string, string>>,
): SafeHtml {
  if (edit.oldDay === edit.newDay) {
    // A placeholder date confirmed as the real one: nothing moved.
    return html`<li>
      Date confirmed as ${edit.newDay} by ${staffLink(edit.editedBy, names)} on
      ${pacificDate(edit.editedAt)}
    </li>`;
  }
  return html`<li>
    Was ${edit.oldDay} (${edit.oldDurationDays} days), changed to ${edit.newDay}
    (${edit.newDurationDays} days) by ${staffLink(edit.editedBy, names)} on
    ${pacificDate(edit.editedAt)}
  </li>`;
}

/** A record's comments, oldest first, or that they could not be read. */
function commentList(
  comments: SuspensionComment[] | 'unavailable',
  names: Readonly<Record<string, string>>,
): SafeHtml | '' {
  if (comments === 'unavailable') {
    return html`<p class="muted">Comments could not be loaded.</p>`;
  }
  if (comments.length === 0) {
    return '';
  }
  return html`<ul class="rec-comments" aria-label="Comments">
    ${comments.map(
      (c) =>
        html`<li>
          <div class="rec-comment-text">${memberText(c.body)}</div>
          <span class="muted"
            >${staffLink(c.authorId, names)}, ${pacificDate(c.createdAt)}</span
          >
        </li>`,
    )}
  </ul>`;
}

interface RowView {
  voided: boolean;
  names: Readonly<Record<string, string>>;
  edits: ReadonlyMap<number, SuspensionDateEdit[]>;
  /** The Edit date pop-up's form, or undefined (not Leadership, or voided). */
  editForm: ((row: SuspensionPageRow) => SafeHtml) | undefined;
  /** By record id; undefined when they could not be read. */
  comments: ReadonlyMap<number, SuspensionComment[]> | undefined;
  /** The Add a comment pop-up's form, or undefined (not Leadership). */
  commentForm: ((row: SuspensionPageRow) => SafeHtml) | undefined;
}

function recordRow(row: SuspensionPageRow, view: RowView): SafeHtml {
  const { voided, names } = view;
  const edits = view.edits.get(row.id) ?? [];
  return html`<tr>
    <td data-label="Record" class="rec-short">#${row.id}</td>
    <td data-label="Member" class="rec-member">${memberCell(row)}</td>
    <td data-label="Suspended" class="rec-dates">
      <span class="nowrap">${utcDateOnly(row.suspendedAt)}</span> through
      <span class="nowrap">${row.lastDay}</span>
      ${
        row.dateEstimated === true && !voided
          ? html`<span class="badge attn">Date not recorded</span>`
          : ''
      }
      ${
        edits.length > 0
          ? html`<ul class="rec-edits muted">
              ${edits.map((e) => editLine(e, names))}
            </ul>`
          : ''
      }
      ${
        view.editForm
          ? html`<div class="rec-actions">${view.editForm(row)}</div>`
          : ''
      }
    </td>
    <td data-label="Length" class="rec-short">${row.durationDays} days</td>
    <td data-label="Notes" class="rec-text">
      ${row.notes ? memberText(row.notes) : ''}
      ${commentList(
        view.comments ? (view.comments.get(row.id) ?? []) : 'unavailable',
        names,
      )}
      ${
        view.commentForm
          ? html`<div class="rec-actions">${view.commentForm(row)}</div>`
          : ''
      }
    </td>
    ${
      voided
        ? html`<td data-label="Voided" class="rec-when">
              ${pacificDateTime(row.voidedAt ?? '')} Pacific
            </td>
            <td data-label="Voided by" class="rec-who">
              ${staffLink(row.voidedBy, names)}
            </td>
            <td data-label="Reason" class="rec-text">
              ${row.voidReason ? memberText(row.voidReason) : ''}
            </td>`
        : ''
    }
  </tr>`;
}

/** 'Label (n)', or the bare label when the count could not be read. */
function tabLabel(label: string, count: number | undefined): string {
  return count === undefined ? label : `${label} (${Number(count) || 0})`;
}

/** The three record tabs. Bans have their own page (Member moderation → Banned). */
function tabs(
  current: SuspensionState,
  counts: Record<SuspensionState, number> | undefined,
): SafeHtml {
  const path = dashboardPath(DASHBOARD_PATHS.suspensions);
  return html`<nav class="pager choices" aria-label="Suspension records">
    ${STATES.map((tab) => {
      const label = tabLabel(TAB_LABELS[tab], counts?.[tab]);
      return tab === current
        ? html`<strong>${label}</strong>`
        : html`<a href="${pageLink(path, { state: tab })}">${label}</a>`;
    })}
  </nav>`;
}

function recordsTable(
  state: SuspensionState,
  rows: SuspensionPageRow[],
  page: number,
  view: RowView,
): SafeHtml {
  const pager = pageNav(
    dashboardPath(DASHBOARD_PATHS.suspensions),
    page,
    rows.length === PAGE_SIZE,
    { state },
  );
  if (rows.length === 0) {
    return page > 1
      ? html`<p>No more records.</p>
          ${pager}`
      : html`<p>No ${TAB_LABELS[state].toLowerCase()} suspensions.</p>`;
  }
  const { voided } = view;
  // prettier-ignore
  const table = voided
    ? html`<table class="stack records voided">`
    : html`<table class="stack records">`;
  return html`${table}
      <thead>
        <tr>
          <th class="rec-short">Record</th>
          <th class="rec-member">Member</th>
          <th class="rec-dates">Suspended</th>
          <th class="rec-short">Length</th>
          <th class="rec-text">Notes</th>
          ${
            voided
              ? html`<th class="rec-when">Voided</th>
                  <th class="rec-who">Voided by</th>
                  <th class="rec-text">Reason</th>`
              : ''
          }
        </tr>
      </thead>
      <tbody>
        ${rows.map((row) => recordRow(row, view))}
      </tbody>
    </table>
    ${pager}`;
}

const EDIT_DATE_TIP =
  'Fixes the date this suspension starts. The length and end date are ' +
  'worked out again from the member’s other live suspensions before the new ' +
  'date, as when recording. The old date, the new one, you and the time are ' +
  'kept on the record and posted to the moderation log. Other suspensions ' +
  'are not changed: a date that passes another suspension, or overlaps ' +
  'one, is refused. Nothing changes on Meetup. On a record marked “Date ' +
  'not recorded”, saving the date shown confirms it as the real one.';

/** The Edit date pop-up for one live record: Leadership only (display; the POST asks Discord live). */
function editDateForm(
  row: SuspensionPageRow,
  state: SuspensionState,
  csrf: string,
  today: string,
): SafeHtml {
  return confirmModal({
    trigger: { label: 'Edit date', tone: 'ghost' },
    title: `Change the date of suspension #${row.id}`,
    tip: EDIT_DATE_TIP,
    action: localUrl(suspensionDatePath(row.id)),
    fields: html`<input type="hidden" name="_csrf" value="${csrf}" />
      <input type="hidden" name="state" value="${state}" />
      <label class="field"
        >Suspended from
        <input
          type="date"
          name="date"
          value="${utcDateOnly(row.suspendedAt)}"
          min="${FIRST_SUSPENSION_DAY}"
          max="${today}"
          required
      /></label>`,
    confirmLabel: 'Change the date',
    tone: 'primary',
  });
}

/** Fixed text per Add a comment result (`?comment=`). Nothing from the request is echoed. */
export const COMMENT_MESSAGES = {
  saved: 'Comment saved.',
  blank: 'Write something in the comment first. Nothing was saved.',
  'too-long': `The comment is too long (up to ${SUSPENSION_COMMENT_MAX} characters). Nothing was saved.`,
  'not-found': 'That suspension no longer exists. Nothing was saved.',
  invalid:
    'That request could not be understood. Reload the page and try again.',
  error:
    'That may not have saved. Try again in a minute: sending the same comment from this page never saves it twice.',
  'not-leadership':
    'Only the 1.5 Leadership Team can comment on a suspension. Nothing was saved.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was saved; try again in a minute.',
} as const satisfies Record<
  CommentCode | 'error' | 'not-leadership' | 'leadership-unavailable',
  string
>;

export type CommentResult = keyof typeof COMMENT_MESSAGES;

export const isCommentResult = (code: unknown): code is CommentResult =>
  typeof code === 'string' && Object.hasOwn(COMMENT_MESSAGES, code);

/** `?comment=` (and, for `saved`, `?record=` as a record number) as a notice. */
function commentNotice(code: unknown, record: unknown): SafeHtml | '' {
  if (!isCommentResult(code)) {
    return '';
  }
  if (code !== 'saved') {
    return html`<p class="note attn">${COMMENT_MESSAGES[code]}</p>`;
  }
  const id = parseRowId(record);
  return html`<p class="note info">
    ${id === undefined ? COMMENT_MESSAGES.saved : `Comment saved on suspension #${id}.`}
  </p>`;
}

/** Where a comment form was opened from, and what it carries back. */
interface CommentOrigin {
  id: number;
  state: SuspensionState;
  page: number;
  /** One per rendered page: the same text sent twice with it is stored once. */
  key: string;
}

const COMMENT_TIP =
  'A note for staff, shown under this record with your name and the date. ' +
  'It does not change the suspension, and nothing is sent to the member or ' +
  'to Meetup. A comment cannot be edited or deleted afterwards.';

/** The comment form's fields, prefilled when the form comes back. */
function commentFields(
  origin: CommentOrigin,
  csrf: string,
  value = '',
): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="key" value="${origin.key}" />
    <input type="hidden" name="state" value="${origin.state}" />
    <input type="hidden" name="page" value="${String(origin.page)}" />
    <label class="field"
      >Comment (up to ${SUSPENSION_COMMENT_MAX} characters)
      <textarea
        name="comment"
        rows="4"
        maxlength="${SUSPENSION_COMMENT_MAX}"
        required
      >
${value}</textarea>
    </label>`;
}

/** The Add a comment pop-up: Leadership only (display; the POST asks Discord live). */
function commentForm(origin: CommentOrigin, csrf: string): SafeHtml {
  return confirmModal({
    trigger: { label: 'Add a comment', tone: 'ghost' },
    title: `Comment on suspension #${origin.id}`,
    tip: COMMENT_TIP,
    action: localUrl(suspensionCommentsPath(origin.id)),
    fields: commentFields(origin, csrf),
    confirmLabel: 'Save comment',
    tone: 'primary',
  });
}

/** The records page a comment came from: '/dashboard/suspensions?state=past&page=2'. */
function commentOriginUrl(
  origin: CommentOrigin,
  extra: Record<string, string> = {},
): string {
  const query = new URLSearchParams({
    state: origin.state,
    page: String(origin.page),
    ...extra,
  });
  return `${dashboardPath(DASHBOARD_PATHS.suspensions)}?${query.toString()}`;
}

/** The comment form on its own, text and key kept, after a failure worth retrying. */
function commentRetryPage(
  res: Response,
  origin: CommentOrigin,
  view: { code: CommentResult; value: string; status: number },
): void {
  dashboardPage(res, {
    title: 'Add a comment',
    status: view.status,
    body: html`<div class="card">
      <h1>Comment on suspension #${origin.id}</h1>
      <p class="note attn">${COMMENT_MESSAGES[view.code]}</p>
      <form
        class="ban-add"
        method="post"
        action="${localUrl(suspensionCommentsPath(origin.id))}"
      >
        <p class="muted">${COMMENT_TIP}</p>
        ${commentFields(origin, dashboardLocals(res).session.csrfToken, view.value)}
        <button type="submit">Save comment</button>
      </form>
      <p><a href="${localUrl(commentOriginUrl(origin))}">Cancel</a></p>
    </div>`,
  });
}

/**
 * Fixed text per Add suspension result (`?added=`, apart from Edit date's
 * `?result=`). Nothing from the request is echoed but the record number.
 */
export const ADD_SUSPENSION_MESSAGES = {
  recorded:
    'Suspension recorded and posted to the moderation log. It counts and is listed exactly as one recorded from the CSV.',
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'member-id-looks-like-discord':
    'That looks like a Discord id: Meetup ids are shorter. Use the number in the link to their Meetup profile. Nothing was recorded.',
  'bad-member-id':
    'The member id must be the number in their Meetup profile link: ' +
    'digits only, not starting with 0, at most 16 digits. Nothing was recorded.',
  'bad-duration': `The length must be a whole number of days from 1 to ${SUSPENSION_DAYS_MAX}. Nothing was recorded.`,
  'bad-date': `The date must be a real date from ${FIRST_SUSPENSION_DAY} through today. Nothing was recorded.`,
  'notes-required':
    'Write the reason in Notes, then try again. Nothing was recorded.',
  'notes-too-long': `The notes are too long (up to ${SUSPENSION_NOTES_MAX} characters). Nothing was recorded.`,
  'already-suspended':
    'This member already has a live suspension covering that date. Nothing was recorded.',
  overlaps:
    'Those days overlap a later live suspension of this member. Nothing was recorded.',
  banned:
    'This member has an active ban, maybe under another of their accounts, so ' +
    'no suspension is recorded. If the ban was a mistake, lift it on the ' +
    'Banned page first. Nothing was recorded.',
  'lookup-unavailable':
    'Meetup could not be reached to check who that member id is, so nothing was recorded. Try again in a minute.',
  error: 'That did not save. Please try again in a minute.',
  'not-leadership':
    'Only the 1.5 Leadership Team can record a suspension. Nothing was recorded.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was recorded; try again in a minute.',
} as const satisfies Record<
  AddSuspensionCode | 'error' | 'not-leadership' | 'leadership-unavailable',
  string
>;

export type AddSuspensionResult = keyof typeof ADD_SUSPENSION_MESSAGES;

export const isAddSuspensionResult = (
  code: unknown,
): code is AddSuspensionResult =>
  typeof code === 'string' && Object.hasOwn(ADD_SUSPENSION_MESSAGES, code);

/** `?added=` (and, for `recorded`, `?record=` as a record number) as a notice. */
function addNotice(code: unknown, record: unknown): SafeHtml | '' {
  if (!isAddSuspensionResult(code)) {
    return '';
  }
  if (code !== 'recorded') {
    return html`<p class="note attn">${ADD_SUSPENSION_MESSAGES[code]}</p>`;
  }
  const id = parseRowId(typeof record === 'string' ? record : undefined);
  return html`<p class="note info">
    ${id === undefined ? '' : `#${id}: `}${ADD_SUSPENSION_MESSAGES.recorded}
  </p>`;
}

/** '/dashboard/suspensions?added=…[&record=…]'. */
function addResultPath(code: AddSuspensionResult, recordId?: number): string {
  const query = new URLSearchParams({ added: code });
  if (recordId !== undefined && Number.isSafeInteger(recordId)) {
    query.set('record', String(recordId));
  }
  return `${dashboardPath(DASHBOARD_PATHS.suspensions)}?${query.toString()}`;
}

/** The form's four fields as typed (each a string, or blank). */
interface AddFormValues {
  memberId: string;
  durationDays: string;
  suspendedOn: string;
  notes: string;
}

const ADD_FIELDS = [
  'memberId',
  'durationDays',
  'suspendedOn',
  'notes',
] as const;

/** The posted fields as strings; undefined when one came more than once. */
function addFormValues(
  body: Record<string, unknown> | undefined,
): AddFormValues | undefined {
  if (ADD_FIELDS.some((name) => Array.isArray(body?.[name]))) {
    return undefined;
  }
  const field = (name: (typeof ADD_FIELDS)[number]) => {
    const value = body?.[name];
    return typeof value === 'string' ? value : '';
  };
  return {
    memberId: field('memberId'),
    durationDays: field('durationDays'),
    suspendedOn: field('suspendedOn'),
    notes: field('notes'),
  };
}

const ADD_TIP =
  'For a suspension that is not on a no-show workspace card: another rule ' +
  'broken, a correction, or a ban that should have been a suspension (lift ' +
  'the ban on the Banned page first). The next page shows who Meetup says ' +
  'the id is before anything is recorded.';

/** The Add suspension fields, prefilled when the form comes back. */
function addFormFields(
  csrf: string,
  today: string,
  values: AddFormValues | undefined,
): SafeHtml {
  return html`<form
    class="ban-add"
    method="post"
    action="${localUrl(dashboardPath(DASHBOARD_PATHS.suspensionAdd))}"
  >
    <input type="hidden" name="_csrf" value="${csrf}" />
    <p class="muted">${ADD_TIP}</p>
    <label class="field"
      >Meetup member id
      <input
        name="memberId"
        inputmode="numeric"
        pattern="[1-9][0-9]{0,19}"
        autocomplete="off"
        value="${values?.memberId ?? ''}"
        required
    /></label>
    <label class="field"
      >Length in days (the policy is 30 × 2 for each earlier suspension; the
      next page shows it)
      <input
        type="number"
        name="durationDays"
        min="1"
        max="${SUSPENSION_DAYS_MAX}"
        step="1"
        value="${values?.durationDays ?? ''}"
        required
    /></label>
    <label class="field"
      >Suspended on (today unless changed)
      <input
        type="date"
        name="suspendedOn"
        min="${FIRST_SUSPENSION_DAY}"
        max="${today}"
        value="${values?.suspendedOn || today}"
        required
    /></label>
    <label class="field"
      >Notes (the reason; required)
      <textarea
        name="notes"
        rows="3"
        maxlength="${SUSPENSION_NOTES_MAX}"
        required
      >
${values?.notes ?? ''}</textarea>
    </label>
    <button type="submit">Check the member</button>
  </form>`;
}

/** The hidden copy of the checked fields the confirm and edit forms carry. */
function hiddenFields(csrf: string, r: SuspensionReview): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="memberId" value="${r.memberId}" />
    <input
      type="hidden"
      name="durationDays"
      value="${String(r.durationDays)}"
    />
    <input type="hidden" name="suspendedOn" value="${r.suspendedOn}" />
    <input type="hidden" name="notes" value="${r.notes}" />`;
}

/** Why the review cannot be recorded, or undefined when it can. */
function reviewRefusal(r: SuspensionReview): SafeHtml | undefined {
  if (r.banned) {
    return html`<p class="note attn">${ADD_SUSPENSION_MESSAGES.banned}</p>`;
  }
  if (r.conflict) {
    const c = r.conflict;
    return c.covers
      ? html`<p class="note attn">
          This member already has suspension #${c.id}, ${c.from} through
          ${c.through}, which covers ${r.suspendedOn}. Nothing can be recorded
          over it; void it first if it is wrong.
        </p>`
      : html`<p class="note attn">
          These days would overlap suspension #${c.id}, ${c.from} through
          ${c.through}. Shorten the length or change the date.
        </p>`;
  }
  return undefined;
}

/** The review card: who Meetup says the id is, the dates and the policy check. */
function reviewBody(r: SuspensionReview, csrf: string): SafeHtml {
  const refusal = reviewRefusal(r);
  const editForm = html`<form
    method="post"
    action="${localUrl(dashboardPath(DASHBOARD_PATHS.suspensionAdd))}"
  >
    ${hiddenFields(csrf, r)}
    <input type="hidden" name="edit" value="1" />
    <button type="submit" class="ghost">Change something</button>
  </form>`;
  return html`<div class="card">
    <h1>Check this suspension</h1>
    <p class="muted">Nothing has been recorded yet.</p>
    <dl class="facts">
      <dt>Member</dt>
      <dd>
        ${
          r.memberName === undefined
            ? html`${memberLink({ id: r.memberId, name: `Member ${r.memberId}` })}
                <p class="note attn">
                  Meetup does not list member ${r.memberId} as a current member
                  of the group. Have they left, or is the id mistyped? It can
                  still be recorded (as the CSV import does), and the moderation
                  log will flag it.
                </p>`
            : html`${memberLink({ id: r.memberId, name: r.memberName })}
              (${r.memberId})`
        }
      </dd>
      <dt>Suspended</dt>
      <dd>${r.suspendedOn} through ${r.lastDay} (${r.durationDays} days)</dd>
      <dt>Policy</dt>
      <dd>
        ${r.priorCount} earlier live suspension${r.priorCount === 1 ? '' : 's'},
        so the policy length is ${r.expectedDays} days.
        ${
          r.expectedDays === r.durationDays
            ? ''
            : html`<p class="note attn">
                ${r.durationDays} days is not the policy length. It will be
                recorded as typed and flagged in the moderation log.
              </p>`
        }
      </dd>
      <dt>Notes</dt>
      <dd>${memberText(r.notes)}</dd>
    </dl>
    ${
      refusal ??
      html`<form
        method="post"
        action="${localUrl(dashboardPath(DASHBOARD_PATHS.suspensions))}"
      >
        ${hiddenFields(csrf, r)}
        <button type="submit">Record suspension</button>
      </form>`
    }
    ${editForm}
    <p>
      <a href="${localUrl(dashboardPath(DASHBOARD_PATHS.suspensions))}"
        >Cancel</a
      >
    </p>
  </div>`;
}

/** The Add suspension page on its own: the form again, with a notice. */
function addFormPage(
  res: Response,
  view: {
    today: string;
    values: AddFormValues | undefined;
    notice: SafeHtml | '';
    status: number;
  },
): void {
  dashboardPage(res, {
    title: 'Add a suspension',
    status: view.status,
    body: html`<div class="card">
      <h1>Add a suspension</h1>
      ${view.notice}
      ${addFormFields(dashboardLocals(res).session.csrfToken, view.today, view.values)}
      <p>
        <a href="${localUrl(dashboardPath(DASHBOARD_PATHS.suspensions))}"
          >Cancel</a
        >
      </p>
    </div>`,
  });
}

type SuspensionRouteDeps = Pick<
  DashboardPageDeps,
  'now' | 'suspensions' | 'isLeadership' | 'staffNames' | 'suspensionActions'
>;

/** How long Edit date's service call may run before the route answers 'error'. */
export const DATE_EDIT_DEADLINE_MS = 20_000;

/**
 * How long each Add suspension step may run before the route answers
 * 'error' (its Meetup read is bounded at 5 s inside). A call still running
 * is left to finish or fail: its transaction commits or rolls back whole.
 */
export const ADD_SUSPENSION_DEADLINE_MS = 20_000;

/** How long saving a comment may run before the route answers 'error'. */
export const COMMENT_DEADLINE_MS = 20_000;

export function registerSuspensionRoutes(
  router: express.Router,
  deps: SuspensionRouteDeps,
): void {
  // As the workspace month page: a cached live answer (up to 60 s) decides
  // only whether rows offer Edit date and Add a comment. The POSTs ask Discord live.
  const displayLeadership = new LeadershipDisplayCache(() =>
    deps.now().getTime(),
  );
  router.get(DASHBOARD_PATHS.suspensions, (async (req, res) => {
    // The Banned tab moved to its own page (Member moderation → Banned):
    // old links and bookmarks land there, with only the known parameters.
    if (req.query.state === 'banned') {
      // 302: a moved page, but not promised forever. Only the known
      // parameters go along (show=lifted, a valid page).
      const show = req.query.show === 'lifted' ? 'lifted' : undefined;
      const page = parsePage(req.query.page);
      const target = bannedTabPath(show ? { show } : {});
      res.redirect(
        302,
        page > 1
          ? `${target}${target.includes('?') ? '&' : '?'}page=${page}`
          : target,
      );
      return;
    }
    const state = parseState(req.query.state);
    const page = parsePage(req.query.page);
    const today = pacificToday(deps.now());
    const { session } = dashboardLocals(res);
    // leadershipOf never rejects.
    const leadership = displayLeadership
      .get(session.userId, () =>
        leadershipOf(deps.isLeadership, session.userId),
      )
      .then((answer) => answer === 'leader');
    const loaded = await load(res, WHAT, async () => {
      const reader = await deps.suspensions();
      const [counts, rows] = await Promise.all([
        reader.countByState(today),
        reader.listPage({
          state,
          today,
          offset: (page - 1) * PAGE_SIZE,
          limit: PAGE_SIZE,
        }),
      ]);
      return { counts, rows };
    });
    if (!loaded.ok) {
      await leadership;
      return;
    }
    const { counts, rows } = loaded.value;
    if (!Array.isArray(rows) || !rows.every((row) => isPageRow(row, state))) {
      await leadership;
      unavailable(res, WHAT);
      return;
    }
    // Both optional: a failing read only hides the "was …" lines, or puts a
    // short message where the comments go.
    const ids = rows.map((r) => r.id);
    const [edits, comments] = await Promise.all([
      loadOptional('Suspension date edits', async () =>
        (await deps.suspensions()).listDateEdits(ids),
      ),
      loadOptional('Suspension comments', async () =>
        (await deps.suspensions()).listComments(ids),
      ),
    ]);
    const editMap = edits.ok ? edits.value : new Map<number, never[]>();
    const staffNames = await loadStaffNames(deps.staffNames, [
      ...rows.map((r) => r.voidedBy),
      ...[...editMap.values()].flat().map((e) => e.editedBy),
      ...(comments.ok ? [...comments.value.values()].flat() : []).map(
        (c) => c.authorId,
      ),
    ]);
    const leader = await leadership;
    // Adding and dating are for live records; comments are for every tab.
    const canEdit = leader && state !== 'voided';
    const csrf = session.csrfToken;
    const key = randomUUID();
    dashboardPage(res, {
      title: 'Suspension records',
      body: html`<div class="card">
        <h1>Suspension records</h1>
        ${dateEditNotice(req.query.result)}
        ${addNotice(req.query.added, req.query.record)}
        ${commentNotice(req.query.comment, req.query.record)}
        ${
          canEdit
            ? collapsible({
                summary: 'Add a suspension',
                body: addFormFields(csrf, today, undefined),
              })
            : ''
        }
        ${tabs(state, counts)}
        ${
          state === 'active'
            ? html`<p class="muted">
                Same split as /meetup_list_suspensions: active through the last
                suspended day, Pacific time.
              </p>`
            : ''
        }
        ${
          state === 'voided'
            ? html`<p class="muted">
                Voided records are kept as the audit trail. They no longer
                count, and /meetup_list_suspensions does not show them.
              </p>`
            : ''
        }
        ${recordsTable(state, rows, page, {
          voided: state === 'voided',
          names: staffNames,
          edits: editMap,
          editForm: canEdit
            ? (row) => editDateForm(row, state, csrf, today)
            : undefined,
          comments: comments.ok ? comments.value : undefined,
          commentForm: leader
            ? (row) => commentForm({ id: row.id, state, page, key }, csrf)
            : undefined,
        })}
      </div>`,
    });
  }) as RequestHandler);

  /**
   * The live 1.5 Leadership Team check every Add suspension POST starts
   * with. True when the request may go on; otherwise it has answered.
   */
  async function leaderOrBack(res: Response): Promise<boolean> {
    const { session } = dashboardLocals(res);
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer === 'leader') {
      return true;
    }
    res.redirect(
      303,
      addResultPath(
        answer === 'not-leader' ? 'not-leadership' : 'leadership-unavailable',
      ),
    );
    return false;
  }

  /** A service call under ADD_SUSPENSION_DEADLINE_MS; a throw or timeout is undefined (logged by class only). */
  async function call<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await withDeadline(ADD_SUSPENSION_DEADLINE_MS, fn);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard add suspension failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return undefined;
    }
  }

  // POST /dashboard/suspensions/add: step one, the review. Writes nothing;
  // a refused form comes back filled in, with its notice. CSRF, Origin,
  // Sec-Fetch-Site and the per-user rate limit are the router's
  // unsafe-method guard.
  router.post(DASHBOARD_PATHS.suspensionAdd, (async (req, res) => {
    if (!(await leaderOrBack(res))) {
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const values = addFormValues(body);
    if (values === undefined || Array.isArray(body?.edit)) {
      res.redirect(303, addResultPath('invalid'));
      return;
    }
    const today = pacificToday(deps.now());
    if (body?.edit === '1') {
      addFormPage(res, { today, values, notice: '', status: 200 });
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.suspensionActions.review({
        // Always the session's user, never a form field.
        actor: session.userId,
        leadershipConfirmed: true,
        ...values,
      }),
    );
    if (result === undefined) {
      addFormPage(res, {
        today,
        values,
        notice: html`<p class="note attn">${ADD_SUSPENSION_MESSAGES.error}</p>`,
        status: 503,
      });
      return;
    }
    if (!('review' in result)) {
      addFormPage(res, {
        today,
        values,
        notice: html`<p class="note attn">
          ${ADD_SUSPENSION_MESSAGES[result.code]}
        </p>`,
        status: result.code === 'lookup-unavailable' ? 503 : 422,
      });
      return;
    }
    dashboardPage(res, {
      title: 'Check this suspension',
      body: reviewBody(result.review, session.csrfToken),
    });
  }) as RequestHandler);

  // POST /dashboard/suspensions: step two, record it (the same checks
  // again, then recordCsvRows under the member lock), then back to the
  // records with the result.
  router.post(DASHBOARD_PATHS.suspensions, (async (req, res) => {
    if (!(await leaderOrBack(res))) {
      return;
    }
    const values = addFormValues(
      req.body as Record<string, unknown> | undefined,
    );
    if (values === undefined) {
      res.redirect(303, addResultPath('invalid'));
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.suspensionActions.add({
        actor: session.userId,
        leadershipConfirmed: true,
        ...values,
      }),
    );
    res.redirect(
      303,
      result === undefined
        ? addResultPath('error')
        : addResultPath(result.code, result.recordId),
    );
  }) as RequestHandler);

  // POST /dashboard/suspensions/:id/date: Leadership's date fix. CSRF,
  // Origin, Sec-Fetch-Site and the per-user rate limit are the router's
  // unsafe-method guard; the Leadership check is live, every time.
  router.post(DASHBOARD_PATHS.suspensionDate, (async (req, res) => {
    const id = parseRowId(req.params.id);
    if (id === undefined) {
      notFound(res);
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const tab = body?.state === 'past' ? 'past' : 'active';
    const back = (code: DateEditResult) =>
      res.redirect(
        303,
        `${dashboardPath(DASHBOARD_PATHS.suspensions)}?state=${tab}&result=${code}`,
      );
    const { session } = dashboardLocals(res);
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer !== 'leader') {
      back(
        answer === 'not-leader' ? 'not-leadership' : 'leadership-unavailable',
      );
      return;
    }
    if (Array.isArray(body?.date)) {
      back('invalid');
      return;
    }
    try {
      const result = await withDeadline(DATE_EDIT_DEADLINE_MS, () =>
        deps.suspensionActions.editDate({
          // Always the session's user, never a form field.
          actor: session.userId,
          id,
          date: body?.date,
          leadershipConfirmed: true,
        }),
      );
      back(result.code);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard suspension date edit failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back('error');
    }
  }) as RequestHandler);

  // POST /dashboard/suspensions/:id/comments: Leadership's comment on a
  // record, live or voided. The guards are Edit date's: the router's
  // unsafe-method guard, then a live Leadership check. A failure worth
  // retrying brings the form back with its text and key; everything else
  // returns to the tab and page it came from.
  router.post(DASHBOARD_PATHS.suspensionComments, (async (req, res) => {
    const id = parseRowId(req.params.id);
    if (id === undefined) {
      notFound(res);
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const from = {
      id,
      state: parseState(body?.state),
      page: parsePage(body?.page),
    };
    const back = (code: CommentResult) =>
      res.redirect(
        303,
        commentOriginUrl(
          { ...from, key: '' },
          { comment: code, ...(code === 'saved' && { record: String(id) }) },
        ),
      );
    const key = body?.key;
    const comment = body?.comment;
    const { session } = dashboardLocals(res);
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer === 'not-leader') {
      back('not-leadership');
      return;
    }
    if (!isSubmissionKey(key) || typeof comment !== 'string') {
      back('invalid');
      return;
    }
    const retry = (code: CommentResult, status: number) =>
      commentRetryPage(res, { ...from, key }, { code, value: comment, status });
    if (answer !== 'leader') {
      retry('leadership-unavailable', 503);
      return;
    }
    try {
      const { code } = await withDeadline(COMMENT_DEADLINE_MS, () =>
        deps.suspensionActions.comment({
          // Always the session's user, never a form field.
          actor: session.userId,
          leadershipConfirmed: true,
          id,
          comment,
          submissionKey: key,
        }),
      );
      if (code === 'too-long') {
        retry(code, 422);
        return;
      }
      back(code);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard suspension comment failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      retry('error', 503);
    }
  }) as RequestHandler);
}
