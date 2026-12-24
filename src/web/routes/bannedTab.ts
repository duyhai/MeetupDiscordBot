import { BAN_CSV_HEADER } from '../../lib/bans/banCsv.js';
import type { BanResultCode } from '../../lib/bans/service.js';
import {
  BAN_LIFT_REASON_MAX,
  BAN_NAME_MAX,
  BAN_NOTES_MAX,
  BanRow,
  BanState,
} from '../../lib/bans/types.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import { memberHistoryLink, memberLink } from '../links.js';
import { staffLink } from '../staffNames.js';
import { pacificDate, pacificDateTime } from '../pageKit.js';
import { PAGE_SIZE, pageNav } from '../paging.js';
import { collapsible } from '../ui/collapsible.js';

export const BAN_STATES: readonly BanState[] = ['active', 'lifted'];

const SHOW_LABELS: Record<BanState, string> = {
  active: 'Active',
  lifted: 'Lifted',
};

/** What the choices row can mark as current: a state, or the Reference view. */
export type BanShow = BanState | 'reference';

/** `?show=` when it is one of the two states (a plain string), else active. */
export function parseBanShow(value: unknown): BanState {
  return BAN_STATES.find((s) => s === value) ?? 'active';
}

/** '/dashboard/bans' (the Banned page), plus `show` and `result` when given. */
export function bannedTabPath(
  params: { show?: BanShow; result?: string } = {},
): string {
  const query = new URLSearchParams();
  if (params.show !== undefined) {
    query.set('show', params.show);
  }
  if (params.result !== undefined && params.result !== '') {
    query.set('result', params.result);
  }
  const search = query.toString();
  return `${dashboardPath(DASHBOARD_PATHS.bans)}${search ? `?${search}` : ''}`;
}

const MAX_SERIAL = 2 ** 31 - 1;

/** '/dashboard/bans/12/photo': only for a ban id from 1 to 2^31-1. Throws RangeError. */
export function banPhotoPath(id: number): string {
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_SERIAL) {
    throw new RangeError('banPhotoPath needs a ban id from 1 to 2^31-1');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.banPhoto.replace(':id', String(id))}`;
}

/** '/dashboard/bans/12/lift': only for a ban id from 1 to 2^31-1. Throws RangeError. */
export function banLiftPath(id: number): string {
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_SERIAL) {
    throw new RangeError('banLiftPath needs a ban id from 1 to 2^31-1');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.banLift.replace(':id', String(id))}`;
}

/** Fixed text per ban result code. Nothing from the request or the database is ever shown. */
export const BAN_RESULT_MESSAGES = {
  recorded: 'Ban recorded.',
  imported: 'Bans imported.',
  lifted: 'Ban lifted. The record and its photo are kept.',
  'photo-saved': 'Photo saved.',
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'bad-member-id':
    'The member id must be the Meetup member number, 1 to 20 digits. Nothing was recorded.',
  'bad-date':
    'The ban date must be blank or a real date from 2013-03-01 through today.',
  'name-too-long': 'The name is too long (up to 500 characters).',
  'notes-too-long': 'The notes are too long (up to 2000 characters).',
  'already-banned':
    'This member already has an active ban. Nothing was recorded.',
  'not-active': 'That ban is not active (already lifted, or not found).',
  'reason-required': 'Add a reason for lifting the ban, then try again.',
  'reason-too-long': 'That reason is too long (up to 500 characters).',
  'photo-not-accepted':
    'That photo was not accepted. Pick a JPEG or WebP image and try again.',
  // Bytes: over 150 KB after the metadata strip.
  'photo-too-large': 'That photo is over 150 KB after compression.',
  // Pixels: over 512 px on either side.
  'photo-too-big': 'That photo is over 512 pixels on a side.',
  'not-leadership':
    'Only the 1.5 Leadership Team can record, import, upload or lift a ban. Nothing was changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
  error: 'That did not save. Please try again in a minute.',
} as const satisfies Record<BanResultCode, string>;

const isBanResultCode = (code: unknown): code is BanResultCode =>
  typeof code === 'string' && Object.hasOwn(BAN_RESULT_MESSAGES, code);

/** The codes that report something done: a blurple notice; every other code is coral. */
const BAN_RESULT_INFO: ReadonlySet<BanResultCode> = new Set([
  'recorded',
  'imported',
  'lifted',
  'photo-saved',
]);

/** Fixed text for a known code; anything else in the query renders nothing (never echoed). */
export function banResultNotice(code: unknown): SafeHtml | '' {
  if (!isBanResultCode(code)) {
    return '';
  }
  return BAN_RESULT_INFO.has(code)
    ? html`<p class="note info">${BAN_RESULT_MESSAGES[code]}</p>`
    : html`<p class="note attn">${BAN_RESULT_MESSAGES[code]}</p>`;
}

export interface BannedTabView {
  show: BanState;
  rows: BanRow[];
  counts: Record<BanState, number>;
  page: number;
  notice: SafeHtml | '';
  /**
   * The viewer may change bans: shows the forms. A display check only;
   * every POST asks Discord live.
   */
  leader: boolean;
  csrf: string;
  /** Pacific today ('YYYY-MM-DD'): the date field's max. */
  today: string;
  /** Staff display names (loadStaffNames); a missing one is "staff member". */
  staffNames: StaffNames;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isValidDate = (v: unknown): v is Date =>
  v instanceof Date && !Number.isNaN(v.getTime());

const isOptionalDate = (v: unknown): boolean => v === null || isValidDate(v);

const isOptionalText = (v: unknown): boolean =>
  v === null || typeof v === 'string';

/**
 * A row this tab can render; anything else is the 503 page, never a 500.
 * A lifted-tab row must carry a valid lift time.
 */
export function isBanRow(row: unknown, show: BanState): row is BanRow {
  if (typeof row !== 'object' || row === null) {
    return false;
  }
  const r = row as Record<string, unknown>;
  return (
    Number.isSafeInteger(r.id) &&
    (r.id as number) >= 1 &&
    (r.id as number) <= MAX_SERIAL &&
    typeof r.memberId === 'string' &&
    typeof r.memberName === 'string' &&
    (r.bannedOn === null ||
      (typeof r.bannedOn === 'string' && DAY.test(r.bannedOn))) &&
    typeof r.notes === 'string' &&
    typeof r.recordedBy === 'string' &&
    isValidDate(r.createdAt) &&
    typeof r.hasPhoto === 'boolean' &&
    (r.photoSource === null ||
      r.photoSource === 'upload' ||
      r.photoSource === 'profile' ||
      r.photoSource === 'identity-thumb') &&
    isOptionalDate(r.photoUpdatedAt) &&
    isOptionalText(r.photoUpdatedBy) &&
    (show === 'lifted' ? isValidDate(r.liftedAt) : r.liftedAt === null) &&
    isOptionalText(r.liftedBy) &&
    isOptionalText(r.liftReason)
  );
}

function photoCell(row: BanRow): SafeHtml {
  // Lazy: one photo per request, and a long list should not fetch them all.
  return row.hasPhoto
    ? html`<img
        class="ban-photo"
        src="${localUrl(banPhotoPath(row.id))}"
        width="96"
        height="96"
        alt="Photo of the banned member"
        loading="lazy"
      />`
    : html`<span class="muted">No photo</span>`;
}

type StaffNames = Readonly<Record<string, string>>;

/** The staff ids a page of bans names: who recorded, uploaded and lifted. */
export function banStaffIds(rows: BanRow[]): (string | null)[] {
  return rows.flatMap((r) => [r.recordedBy, r.photoUpdatedBy, r.liftedBy]);
}

function photoSourceCell(row: BanRow, names: StaffNames): SafeHtml | '' {
  if (!row.hasPhoto || row.photoUpdatedAt === null) {
    return '';
  }
  const on = pacificDate(row.photoUpdatedAt);
  if (row.photoSource === 'upload') {
    return html`Uploaded by ${staffLink(row.photoUpdatedBy, names)} on ${on}`;
  }
  if (row.photoSource === 'profile') {
    return html`From their profile on ${on}`;
  }
  if (row.photoSource === 'identity-thumb') {
    return html`From a stored profile thumbnail on ${on}`;
  }
  return '';
}

function csrfField(csrf: string): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

function liftForm(row: BanRow, csrf: string): SafeHtml {
  return html`<form method="post" action="${localUrl(banLiftPath(row.id))}">
    ${csrfField(csrf)}
    <label
      >Reason
      <textarea
        name="reason"
        rows="2"
        maxlength="${BAN_LIFT_REASON_MAX}"
        required
      ></textarea>
    </label>
    <button type="submit" class="danger">Lift ban</button>
  </form>`;
}

/**
 * One active ban's photo upload (Leadership only, display). The file input
 * has no name: only the hidden photo field, filled by BAN_PHOTO_SCRIPT,
 * is sent. The no-JavaScript note shows until the script hides it (the
 * html guard refuses <noscript>). Every attribute is literal except the
 * action and the CSRF value.
 */
export function banPhotoForm(ban: BanRow, csrf: string): SafeHtml {
  return html`<form
    method="post"
    action="${localUrl(banPhotoPath(ban.id))}"
    data-ban-photo
  >
    ${csrfField(csrf)}
    <input type="hidden" name="photo" value="" />
    <p class="note attn" data-ban-photo-nojs>
      Turn on JavaScript to upload a photo. The page makes the photo smaller
      before sending it.
    </p>
    <label class="field" hidden
      >Pick a photo <input type="file" accept="image/*"
    /></label>
    <canvas class="ban-preview" width="0" height="0" hidden></canvas>
    <p class="muted" role="status" data-ban-photo-status></p>
    <button type="submit" disabled>
      ${ban.hasPhoto ? 'Replace photo' : 'Upload photo'}
    </button>
  </form>`;
}

function banRowHtml(
  row: BanRow,
  lifted: boolean,
  actions: SafeHtml | undefined,
  names: StaffNames,
): SafeHtml {
  const history = memberHistoryLink(row.memberId);
  return html`<tr>
    <td data-label="Photo" class="ban-fixed">${photoCell(row)}</td>
    <td data-label="Member">
      ${memberLink({ id: row.memberId, name: row.memberName || row.memberId })}
      (${row.memberId})${
        history ? html` · <a href="${history}">No-show history</a>` : ''
      }
    </td>
    <td data-label="Banned" class="ban-date">
      ${row.bannedOn ?? 'Date unknown'}
    </td>
    <td data-label="Recorded by" class="ban-fixed">
      ${staffLink(row.recordedBy, names)}
    </td>
    <td data-label="Notes">${row.notes ? memberText(row.notes) : ''}</td>
    <td data-label="Photo from" class="ban-fixed">
      ${photoSourceCell(row, names)}
    </td>
    ${
      lifted
        ? html`<td data-label="Lifted" class="ban-fixed">
              ${pacificDateTime(row.liftedAt ?? '')} Pacific
            </td>
            <td data-label="Lifted by" class="ban-fixed">
              ${staffLink(row.liftedBy, names)}
            </td>
            <td data-label="Reason">
              ${row.liftReason ? memberText(row.liftReason) : ''}
            </td>`
        : ''
    }
    ${actions ?? ''}
  </tr>`;
}

/**
 * Active, Lifted and, with `reference` (1.5 Leadership Team, display), the
 * Reference view. Without it the row is exactly the two states.
 */
export function showChoices(
  current: BanShow,
  counts: Record<BanState, number>,
  reference: boolean,
): SafeHtml {
  const referenceChoice =
    current === 'reference'
      ? html`<strong>Reference view</strong>`
      : html`<a href="${localUrl(bannedTabPath({ show: 'reference' }))}"
          >Reference view</a
        >`;
  return html`<nav class="pager choices" aria-label="Bans">
    ${BAN_STATES.map((show) => {
      const label = `${SHOW_LABELS[show]} (${Number(counts[show]) || 0})`;
      return show === current
        ? html`<strong>${label}</strong>`
        : html`<a href="${localUrl(bannedTabPath({ show }))}">${label}</a>`;
    })}
    ${reference ? referenceChoice : ''}
  </nav>`;
}

function bansTable(view: BannedTabView): SafeHtml {
  const pager = pageNav(
    dashboardPath(DASHBOARD_PATHS.bans),
    view.page,
    view.rows.length === PAGE_SIZE,
    { show: view.show },
  );
  if (view.rows.length === 0) {
    return view.page > 1
      ? html`<p>No more bans.</p>
          ${pager}`
      : html`<p>No ${SHOW_LABELS[view.show].toLowerCase()} bans.</p>`;
  }
  const lifted = view.show === 'lifted';
  const canLift = view.leader && !lifted;
  return html`<table class="stack bans">
      <thead>
        <tr>
          <th>Photo</th>
          <th>Member</th>
          <th>Banned</th>
          <th>Recorded by</th>
          <th>Notes</th>
          <th>Photo from</th>
          ${
            lifted
              ? html`<th>Lifted</th>
                  <th>Lifted by</th>
                  <th>Reason</th>`
              : ''
          }
          ${canLift ? html`<th>Actions</th>` : ''}
        </tr>
      </thead>
      <tbody>
        ${view.rows.map((row) =>
          banRowHtml(
            row,
            lifted,
            canLift
              ? html`<td data-label="Actions" class="ban-actions">
                  ${banPhotoForm(row, view.csrf)} ${liftForm(row, view.csrf)}
                </td>`
              : undefined,
            view.staffNames,
          ),
        )}
      </tbody>
    </table>
    ${pager}`;
}

/** Add one ban and import a CSV: Leadership only (display). */
function leaderForms(view: BannedTabView): SafeHtml {
  return html`<h2>Add a ban</h2>
    <form
      class="ban-add"
      method="post"
      action="${localUrl(dashboardPath(DASHBOARD_PATHS.bans))}"
    >
      ${csrfField(view.csrf)}
      <label class="field"
        >Meetup member id
        <input
          name="memberId"
          inputmode="numeric"
          pattern="[1-9][0-9]{0,19}"
          autocomplete="off"
          required
      /></label>
      <label class="field"
        >Name (optional: left blank, it is taken from Meetup, and stays blank if
        Meetup no longer lists them)
        <input name="memberName" maxlength="${BAN_NAME_MAX}" autocomplete="off"
      /></label>
      <label class="field"
        >Banned on (today unless changed; clear it if the date is unknown)
        <input
          type="date"
          name="bannedOn"
          min="2013-03-01"
          max="${view.today}"
          value="${view.today}"
      /></label>
      <label class="field"
        >Notes
        <textarea name="notes" rows="3" maxlength="${BAN_NOTES_MAX}"></textarea>
      </label>
      <button type="submit">Add ban</button>
    </form>
    ${collapsible({
      // Folded: the import is rare, and the list should stay near the top.
      summary: 'Import bans from CSV',
      body: html`<form
        class="ban-add"
        method="post"
        action="${localUrl(dashboardPath(DASHBOARD_PATHS.banImport))}"
      >
        ${csrfField(view.csrf)}
        <p class="muted">
          Paste CSV text whose first line is exactly
          <code>${BAN_CSV_HEADER}</code>. banned_on may be blank. If any row is
          refused, nothing is imported.
        </p>
        <label class="field"
          >CSV
          <textarea name="csv" rows="6" required></textarea>
        </label>
        <button type="submit">Import bans</button>
      </form>`,
    })}`;
}

/**
 * The Banned page's content: the notice, then (Leadership) the Add ban and
 * import forms at the top, then the list.
 */
export function bannedTabBody(view: BannedTabView): SafeHtml {
  return html`${view.notice}
    <p class="muted">
      Bans are recorded here only. Discord and Meetup access are changed by
      hand. A lifted ban keeps its photo.
    </p>
    ${
      view.leader
        ? leaderForms(view)
        : html`<p class="muted">
            Only the 1.5 Leadership Team can record, import, upload or lift a
            ban.
          </p>`
    }
    <h2>Banned members</h2>
    ${showChoices(view.show, view.counts, view.leader)} ${bansTable(view)}`;
}
