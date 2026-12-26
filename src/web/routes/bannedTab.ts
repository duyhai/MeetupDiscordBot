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
import { modal } from '../ui/modal.js';
import {
  type BanStep,
  banStepBody,
  banStepTitle,
  foundName,
} from './banStep.js';
import {
  type BanIdentities,
  otherAccountTags,
  otherAccountsSection,
} from './banOtherAccounts.js';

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

const MAX_SERIAL = 2 ** 31 - 1;

/**
 * The pop-up a refused submit lands back in: Add a ban (its Import part
 * unfolded for 'import'), or one ban's Manage pop-up (its Lift part
 * unfolded for 'lift', and for 'identity' its add-an-account part when the
 * page holds what was typed there).
 */
export type BanOpen =
  | { kind: 'add' | 'import' }
  | { kind: 'ban' | 'lift' | 'identity'; id: number };

const OPEN_BAN = /^(ban|lift|identity)-([1-9][0-9]{0,9})$/;

/** `?open=` as add, import, ban-12, lift-12 or identity-12; anything else is undefined. */
export function parseBanOpen(value: unknown): BanOpen | undefined {
  if (value === 'add' || value === 'import') {
    return { kind: value };
  }
  const match = typeof value === 'string' ? OPEN_BAN.exec(value) : null;
  const id = match ? Number(match[2]) : 0;
  return match && id <= MAX_SERIAL
    ? { kind: match[1] as 'ban' | 'lift' | 'identity', id }
    : undefined;
}

/** What a page can have open: a refused form's pop-up, or one a link names. */
type BanShown = BanOpen | { kind: 'link'; id: number };

/** `?ban=12` (an alert's link, a Reference card's Manage); anything else is undefined. */
export function parseBanLink(value: unknown): number | undefined {
  const id =
    typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value)
      ? Number(value)
      : 0;
  return id >= 1 && id <= MAX_SERIAL ? id : undefined;
}

/** For a link to a ban that is not on the page it should be on, or not there at all. */
export const banNotFoundNotice = (id: number): SafeHtml =>
  html`<p class="note attn">
    Ban #${id} was not found. Look for it in the Active and Lifted lists below.
  </p>`;

function banOpenParam(open: BanOpen): string {
  return 'id' in open ? `${open.kind}-${open.id}` : open.kind;
}

/**
 * '/dashboard/bans' (the Banned page), plus `show`, `result`, the pop-up
 * to reopen and the page (2 and up) when given.
 */
export function bannedTabPath(
  params: {
    show?: BanShow;
    result?: string;
    open?: BanOpen;
    page?: number;
    /** The ban just saved whose next steps are shown. */
    after?: number;
  } = {},
): string {
  const query = new URLSearchParams();
  if (params.show !== undefined) {
    query.set('show', params.show);
  }
  if (params.result !== undefined && params.result !== '') {
    query.set('result', params.result);
  }
  if (params.open !== undefined) {
    query.set('open', banOpenParam(params.open));
  }
  if (params.page !== undefined && params.page > 1) {
    query.set('page', String(params.page));
  }
  if (params.after !== undefined) {
    query.set('after', String(params.after));
  }
  const search = query.toString();
  return `${dashboardPath(DASHBOARD_PATHS.bans)}${search ? `?${search}` : ''}`;
}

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
  'recorded-also-elsewhere':
    'Ban recorded. This Meetup account is also listed on another ban (active or lifted), as an added account. That ban was not changed.',
  'recorded-others-unknown':
    'Ban recorded. We could not check whether this account is on another ban.',
  imported: 'Bans imported.',
  lifted: 'Ban lifted. The record and its photo are kept.',
  'photo-saved': 'Photo saved.',
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'member-id-looks-like-discord':
    'That looks like a Discord id: Meetup ids are shorter. Use the number in the link to their Meetup profile. Nothing was recorded.',
  'bad-member-id':
    'The member id must be the Meetup member number: digits only, not starting with 0, at most 16 digits. Nothing was recorded.',
  'bad-date':
    'The ban date must be blank or a real date from 2013-03-01 through today.',
  'name-too-long': 'The name is too long (up to 500 characters).',
  'notes-too-long': 'The notes are too long (up to 2000 characters).',
  'already-banned':
    'This member already has an active ban. Nothing was recorded.',
  'not-banned': 'No ban was saved. When it is time, add the ban here yourself.',
  'not-active': 'That ban is not active (already lifted, or not found).',
  'reason-required': 'Add a reason for lifting the ban, then try again.',
  'reason-too-long': 'That reason is too long (up to 500 characters).',
  'photo-not-accepted':
    'That photo was not accepted. Pick a JPEG or WebP image and try again.',
  // Bytes: over 150 KB after the metadata strip.
  'photo-too-large': 'That photo is over 150 KB after compression.',
  // Pixels: over 512 px on either side.
  'photo-too-big': 'That photo is over 512 pixels on a side.',
  'identity-added': 'Added to the ban.',
  'identity-removed': 'Removed from the ban.',
  'identity-bad-meetup-id':
    'That is not a Meetup member id. Use the member number (digits only) or the link to their Meetup profile. Nothing was added.',
  'identity-looks-like-discord':
    'That looks like a Discord id: Meetup ids are shorter. Pick Discord id under What it is, then add it again. Nothing was added.',
  'identity-bad-discord-id':
    'That is not a Discord id, a number of 17 to 20 digits. In Discord, right-click the person and pick Copy User ID. Nothing was added.',
  'identity-bad-name':
    'Type the other name as people see it. Nothing was added.',
  'identity-name-is-account':
    'That is an id or a profile link, not a name. Pick Meetup id or Discord id under What it is, then add it again. Nothing was added.',
  'identity-name-too-long':
    'That name is too long (up to 500 characters). Nothing was added.',
  'identity-duplicate': 'That is already on this ban. Nothing was added.',
  'identity-too-many':
    'This ban already has 20 other accounts and names, the most it can hold. Remove one first.',
  'identity-gone': 'That was already removed from the ban.',
  'not-leadership':
    'Only the 1.5 Leadership Team can record, import, upload or lift a ban, or change its other accounts and names. Nothing was changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
  error: 'That did not save. Please try again in a minute.',
} as const satisfies Record<BanResultCode, string>;

const isBanResultCode = (code: unknown): code is BanResultCode =>
  typeof code === 'string' && Object.hasOwn(BAN_RESULT_MESSAGES, code);

/** The codes that report something done: a blurple notice; every other code is coral. */
const BAN_RESULT_INFO: ReadonlySet<BanResultCode> = new Set([
  'recorded',
  'recorded-also-elsewhere',
  'recorded-others-unknown',
  'imported',
  'not-banned',
  'lifted',
  'photo-saved',
  'identity-added',
  'identity-removed',
]);

/** The refusals that are about the viewer, not a form: no pop-up to go back to. */
const BAN_RESULT_NO_POPUP: ReadonlySet<BanResultCode> = new Set([
  'not-leadership',
  'leadership-unavailable',
]);

/**
 * The pop-up to reopen for a result: only a refusal of what was typed or
 * picked reopens one. A success, a role refusal and an unknown code open
 * nothing, whatever `open` says.
 */
export function banOpenFor(code: unknown, open: unknown): BanOpen | undefined {
  return isBanResultCode(code) &&
    !BAN_RESULT_INFO.has(code) &&
    !BAN_RESULT_NO_POPUP.has(code)
    ? parseBanOpen(open)
    : undefined;
}

/** Fixed text for a known code; anything else in the query renders nothing (never echoed). */
export function banResultNotice(code: unknown): SafeHtml | '' {
  if (!isBanResultCode(code)) {
    return '';
  }
  return BAN_RESULT_INFO.has(code)
    ? html`<p class="note info">${BAN_RESULT_MESSAGES[code]}</p>`
    : html`<p class="note attn">${BAN_RESULT_MESSAGES[code]}</p>`;
}

/**
 * What a refused form held, by field name, put back in that form (escaped)
 * on the page the POST itself answers with. It is never put in an address,
 * a cookie, a log or a store: notes and reasons describe incidents.
 */
export type BanKept = Partial<
  Record<
    | 'memberId'
    | 'memberName'
    | 'bannedOn'
    | 'notes'
    | 'reason'
    | 'csv'
    | 'kind'
    | 'value'
    /** Never what was sent: the value the server's own warning asks for. */
    | 'confirm',
    string
  >
>;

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
  /** The other accounts and names of the bans in `rows`. */
  identities: BanIdentities;
  /**
   * The pop-up to render open, holding the notice (a refused submit). One
   * that is not on this page (another page's ban, a Moderator) opens
   * nothing: the notice stays above the list.
   */
  open?: BanOpen;
  /**
   * The ban a link asked for: its pop-up is open, for a Moderator too, on
   * whichever list it is.
   */
  linked?: number;
  /**
   * Set on a page that answers a refused POST in place: what its form held.
   * With no pop-up to put it in, it is shown under the notice to copy.
   */
  kept?: BanKept;
  /** The refusal was `not-active`; see keptToCopy. */
  notActive?: boolean;
  /** Add a ban asks about their events first, with `kept` as typed. */
  step?: BanStep;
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

/** Up to two initials for the no-photo tile: the first and last word that start with a letter. */
export function banInitials(name: string): string {
  const named = name
    .trim()
    .split(/\s+/)
    .filter((word) => /^\p{L}/u.test(word));
  if (named.length === 0) {
    return '?';
  }
  const first = Array.from(named[0])[0];
  const last = named.length > 1 ? Array.from(named[named.length - 1])[0] : '';
  return `${first}${last}`.toLocaleUpperCase('en-US');
}

/**
 * The person's picture: the stored photo, or a drawn tile with their
 * initials. Small (44 px) in the list, large (96 px) in the pop-up.
 */
function banFace(row: BanRow, large: boolean): SafeHtml {
  if (!row.hasPhoto) {
    const initials = banInitials(row.memberName);
    // prettier-ignore
    return large
      ? html`<span class="ban-face none lg" role="img" aria-label="No photo on file">${initials}</span>`
      : html`<span class="ban-face none" role="img" aria-label="No photo on file">${initials}</span>`;
  }
  // Lazy: one photo per request, and a long list should not fetch them all.
  return large
    ? html`<img
        class="ban-face lg"
        src="${localUrl(banPhotoPath(row.id))}"
        width="96"
        height="96"
        alt="Photo of the banned member"
        loading="lazy"
      />`
    : html`<img
        class="ban-face"
        src="${localUrl(banPhotoPath(row.id))}"
        width="44"
        height="44"
        alt="Photo of the banned member"
        loading="lazy"
      />`;
}

type StaffNames = Readonly<Record<string, string>>;

/**
 * The staff ids a page of bans names: who recorded, uploaded and lifted,
 * then who added the other accounts and names.
 */
export function banStaffIds(
  rows: BanRow[],
  identities: BanIdentities,
): (string | null)[] {
  return [
    ...rows.flatMap((r) => [r.recordedBy, r.photoUpdatedBy, r.liftedBy]),
    ...[...identities.values()].flat().map((i) => i.addedBy),
  ];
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

/**
 * On a page that answers a POST in place the address is the form's, so each
 * form there says which list page it is on. So it does on a page a link to
 * one ban opened, whose address names the ban and not the page. Nothing on
 * page 1 of the active list (the default), and nothing on any other page that
 * was asked for by address.
 */
function placeFields(view: BannedTabView): SafeHtml | '' {
  if (view.kept === undefined && view.linked === undefined) {
    return '';
  }
  return html`${
    view.show === 'active'
      ? ''
      : html`<input type="hidden" name="show" value="${view.show}" />`
  }${
    view.page > 1
      ? html`<input type="hidden" name="page" value="${view.page}" />`
      : ''
  }`;
}

function liftForm(row: BanRow, view: BannedTabView, reason: string): SafeHtml {
  // The newline after a textarea's tag is dropped by the browser: with one
  // here, text that itself starts with a newline keeps it.
  // prettier-ignore
  return html`<form method="post" action="${localUrl(banLiftPath(row.id))}">
    ${csrfField(view.csrf)}${placeFields(view)}
    <label
      >Reason
      <textarea
        name="reason"
        rows="2"
        maxlength="${BAN_LIFT_REASON_MAX}"
        required
      >
${reason}</textarea>
    </label>
    <button type="submit" class="danger">Lift ban</button>
  </form>`;
}

/**
 * One active ban's photo upload (Leadership only, display). The file input
 * has no name: only the hidden photo field, filled by BAN_PHOTO_SCRIPT,
 * is sent. The no-JavaScript note shows until the script hides it (the
 * html guard refuses <noscript>). Every attribute is literal except the
 * action and the hidden values. `refused`: the last photo sent was refused,
 * and a browser never gives a picked file back.
 */
function banPhotoForm(
  ban: BanRow,
  view: BannedTabView,
  refused: boolean,
): SafeHtml {
  return html`<form
    method="post"
    action="${localUrl(banPhotoPath(ban.id))}"
    data-ban-photo
  >
    ${csrfField(view.csrf)}${placeFields(view)}
    <input type="hidden" name="photo" value="" />
    ${
      refused
        ? html`<p>Your browser does not keep a picked photo. Pick it again.</p>`
        : ''
    }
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

const nameOf = (row: BanRow): string => row.memberName || row.memberId;

/** A name as it is heard: case and spacing do not tell two people apart. */
const heardName = (row: BanRow): string =>
  nameOf(row).normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The name a row's button is given: with the Meetup id when another ban on the page shares the name. */
function buttonName(row: BanRow, rows: BanRow[]): string {
  const heard = heardName(row);
  return rows.some((other) => other.id !== row.id && heardName(other) === heard)
    ? `${nameOf(row)} (${row.memberId})`
    : nameOf(row);
}

/** The record as it was entered: read-only, the same for everyone who can open the page. */
function banRecord(row: BanRow, names: StaffNames): SafeHtml {
  const history = memberHistoryLink(row.memberId);
  const lifted =
    row.liftedAt === null
      ? ''
      : html`<dt>Lifted</dt>
          <dd>${pacificDateTime(row.liftedAt)} Pacific</dd>
          <dt>Lifted by</dt>
          <dd>${staffLink(row.liftedBy, names)}</dd>
          <dt>Reason</dt>
          <dd>${row.liftReason ? memberText(row.liftReason) : ''}</dd>`;
  return html`<dl class="ban-record">
      <dt>Meetup id</dt>
      <dd>${row.memberId}</dd>
      <dt>Banned on</dt>
      <dd>${row.bannedOn ?? 'Date unknown'}</dd>
      <dt>Recorded by</dt>
      <dd>${staffLink(row.recordedBy, names)}</dd>
      <dt>Notes</dt>
      <dd>
        ${row.notes ? memberText(row.notes) : html`<span class="muted">None</span>`}
      </dd>
      ${lifted}
    </dl>
    ${history ? html`<p><a href="${history}">No-show history</a></p>` : ''}`;
}

/**
 * One ban's pop-up (ui/modal): the photo, the other accounts and names,
 * the record and, for Leadership on an active ban, the photo upload, the
 * add and remove forms and "Lift this ban" folded behind its own disclosure. Leadership's button says Manage; everyone else's (and
 * every lifted ban's) says Details and holds nothing to send.
 */
function banPopup(
  row: BanRow,
  view: BannedTabView,
  open: BanShown | undefined,
): SafeHtml {
  const canChange = view.leader && view.show === 'active';
  const mine = open !== undefined && 'id' in open && open.id === row.id;
  const name = nameOf(row);
  const spoken = buttonName(row, view.rows);
  const source = photoSourceCell(row, view.staffNames);
  const lift = canChange
    ? html`<section class="ban-sec">
        ${collapsible({
          summary: 'Lift this ban',
          body: liftForm(row, view, (mine && view.kept?.reason) || ''),
          open: mine && open.kind === 'lift',
        })}
      </section>`
    : '';
  return modal({
    trigger: canChange
      ? { label: 'Manage', name: `Manage ${spoken}` }
      : { label: 'Details', name: `Details for ${spoken}` },
    title: name,
    wide: true,
    focusTitle: true,
    open: mine,
    body: html`${mine ? view.notice : ''}
      <p class="muted">
        Ban #${row.id}${row.liftedAt === null ? '' : ' (lifted)'}
      </p>
      <div class="ban-manage">
        <section class="ban-sec">
          <h3>Photo</h3>
          <div class="ban-photo-row">
            ${banFace(row, true)}
            <div>
              <p class="muted">${source || 'No photo on file.'}</p>
              ${canChange ? banPhotoForm(row, view, mine && open.kind === 'ban') : ''}
            </div>
          </div>
        </section>
        ${otherAccountsSection({
          banId: row.id,
          identities: view.identities.get(row.id) ?? [],
          staffNames: view.staffNames,
          ...(canChange && {
            edit: {
              csrf: view.csrf,
              place: placeFields(view),
              // Unfolded for a refused add, not for a refused remove.
              ...(mine &&
                open.kind === 'identity' &&
                view.kept && { kept: view.kept }),
            },
          }),
        })}
        <section class="ban-sec">
          <h3>Record</h3>
          ${banRecord(row, view.staffNames)}
        </section>
        ${lift}
      </div>`,
  });
}

/** One slim row: who, when, the note (two lines of it) and the pop-up's button. */
function banRowHtml(
  row: BanRow,
  view: BannedTabView,
  open: BanShown | undefined,
): SafeHtml {
  const who = html`<div class="c-who">
    <div class="ban-who">
      ${banFace(row, false)}
      <div>
        <span class="nm"
          >${memberLink({ id: row.memberId, name: nameOf(row) })}</span
        >
        <span class="id">(${row.memberId})</span>
        <span class="id">Ban #${row.id}</span>
        ${otherAccountTags(view.identities.get(row.id) ?? [])}
      </div>
    </div>
  </div>`;
  // With no date the phone's line (and a screen reader) says "Ban date
  // unknown"; under the Banned column the cell shows "Date unknown".
  const banned =
    row.bannedOn === null
      ? html`<div class="c-date">
          <span class="lbl">Ban date unknown</span>
          <span class="no-date" aria-hidden="true">Date unknown</span>
        </div>`
      : html`<div class="c-date">
          <span class="lbl">Banned </span>${row.bannedOn}
        </div>`;
  // One line each: an empty notes cell has no text at all (:empty hides it on a phone).
  // prettier-ignore
  const clamp = (text: string | null) => {
    return text
      ? html`<div class="c-notes"><span class="ban-notes">${memberText(text)}</span></div>`
      : html`<div class="c-notes"></div>`;
  };
  const middle =
    view.show === 'lifted'
      ? html`<div class="c-lift">
            <span class="lbl">Lifted </span>${pacificDate(row.liftedAt ?? '')}
            <span class="by"
              >by ${staffLink(row.liftedBy, view.staffNames)}</span
            >
          </div>
          ${clamp(row.liftReason)}`
      : clamp(row.notes);
  return html`<li data-ban="${row.id}">
    ${who} ${banned} ${middle}
    <div class="c-act">${banPopup(row, view, open)}</div>
  </li>`;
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
    })}${reference ? referenceChoice : ''}
  </nav>`;
}

function bansList(view: BannedTabView, open: BanShown | undefined): SafeHtml {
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
  const rows = view.rows.map((row) => banRowHtml(row, view, open));
  // The column heads are for the eye; each cell names itself for a screen
  // reader (and on a phone, where the heads are gone).
  return view.show === 'lifted'
    ? html`<ul class="ban-list lifted">
          <li class="hd" aria-hidden="true">
            <span>Member</span><span>Banned</span><span>Lifted</span
            ><span>Reason</span><span></span>
          </li>
          ${rows}
        </ul>
        ${pager}`
    : html`<ul class="ban-list">
          <li class="hd" aria-hidden="true">
            <span>Member</span><span>Banned</span><span>Notes</span
            ><span></span>
          </li>
          ${rows}
        </ul>
        ${pager}`;
}

/**
 * The step between Add ban and saving, on what was typed. Nothing typed is
 * in an address: the form carries it, hidden, exactly as it came.
 */
export function banStep(options: {
  step: BanStep;
  kept: BanKept;
  csrf: string;
  place: SafeHtml | '';
  show: BanShow;
  page: number;
}): { title: SafeHtml; body: SafeHtml } {
  const { step, kept, csrf, place, show, page } = options;
  const found = foundName(step.events);
  return {
    title: banStepTitle(step.events, kept.memberName ?? ''),
    body: banStepBody({
      step,
      action: localUrl(dashboardPath(DASHBOARD_PATHS.bans)),
      notYet: localUrl(bannedTabPath({ show, page, result: 'not-banned' })),
      fields: html`${csrfField(csrf)}${place}
        <input
          type="hidden"
          name="memberId"
          value="${kept.memberId ?? ''}"
        /><input
          type="hidden"
          name="memberName"
          value="${kept.memberName ?? ''}"
        /><input
          type="hidden"
          name="bannedOn"
          value="${kept.bannedOn ?? ''}"
        /><input type="hidden" name="notes" value="${kept.notes ?? ''}" />${
          // Beside the typed name, not in it: "Back to the form" stays as typed.
          found === ''
            ? ''
            : html`<input type="hidden" name="foundName" value="${found}" />`
        }`,
    }),
  };
}

/**
 * Add one ban and import a CSV, behind one "Add a ban" button (ui/modal):
 * Leadership only (display). After a refusal the form that was sent holds
 * what was typed; a date cleared on purpose stays cleared.
 */
function addBanPopup(
  view: BannedTabView,
  open: BanShown | undefined,
): SafeHtml {
  const mine = open?.kind === 'add' || open?.kind === 'import';
  const kept: BanKept = (mine && view.kept) || {};
  if (mine && view.step) {
    const { title, body } = banStep({
      step: view.step,
      kept,
      csrf: view.csrf,
      place: placeFields(view),
      show: view.show,
      page: view.page,
    });
    return modal({
      trigger: { label: 'Add a ban', tone: 'primary' },
      title,
      body,
      open: true,
      // Not on Ban now: Enter must not ban before anything is read.
      focusTitle: true,
      noClose: true,
    });
  }
  // The newline after each textarea's tag: see liftForm.
  // prettier-ignore
  const body = html`${mine ? view.notice : ''}
    <form
      class="ban-add"
      method="post"
      action="${localUrl(dashboardPath(DASHBOARD_PATHS.bans))}"
    >
      ${csrfField(view.csrf)}${placeFields(view)}
      <label class="field"
        >Meetup member id
        <input
          name="memberId"
          inputmode="numeric"
          pattern="[1-9][0-9]{0,19}"
          autocomplete="off"
          value="${kept.memberId ?? ''}"
          required
      /></label>
      <label class="field"
        >Name (optional: left blank, it is taken from Meetup, and stays blank if
        Meetup no longer lists them)
        <input
          name="memberName"
          maxlength="${BAN_NAME_MAX}"
          autocomplete="off"
          value="${kept.memberName ?? ''}"
      /></label>
      <label class="field"
        >Banned on (today unless changed; clear it if the date is unknown)
        <input
          type="date"
          name="bannedOn"
          min="2013-03-01"
          max="${view.today}"
          value="${kept.bannedOn ?? view.today}"
      /></label>
      <label class="field"
        >Notes
        <textarea name="notes" rows="3" maxlength="${BAN_NOTES_MAX}">
${kept.notes ?? ''}</textarea>
      </label>
      <button type="submit">Add ban</button>
    </form>
    ${collapsible({
      // Folded: the import is rare.
      open: open?.kind === 'import',
      summary: 'Import bans from CSV',
      body: html`<form
        class="ban-add"
        method="post"
        action="${localUrl(dashboardPath(DASHBOARD_PATHS.banImport))}"
      >
        ${csrfField(view.csrf)}${placeFields(view)}
        <p class="muted">
          Paste CSV text whose first line is exactly
          <code>${BAN_CSV_HEADER}</code>. banned_on may be blank. If any row is
          refused, nothing is imported.
        </p>
        <label class="field"
          >CSV
          <textarea name="csv" rows="6" required>
${kept.csv ?? ''}</textarea>
        </label>
        <button type="submit">Import bans</button>
      </form>`,
    })}`;
  return modal({
    trigger: { label: 'Add a ban', tone: 'primary' },
    title: 'Add a ban',
    closeLabel: 'Cancel',
    open: mine,
    body,
  });
}

/**
 * The pop-up that is on this page for `view.open`, if any: Add a ban for
 * Leadership, or the Manage pop-up of an active ban listed here. A ban a
 * link asked for opens for everyone who can read the page, lifted or not.
 */
function openOnThisPage(view: BannedTabView): BanShown | undefined {
  const { open, linked } = view;
  if (linked !== undefined) {
    return view.rows.some((row) => row.id === linked)
      ? { kind: 'link', id: linked }
      : undefined;
  }
  // With no notice, only a form that is given back what it held is open.
  if (
    open === undefined ||
    !view.leader ||
    (view.notice === '' && view.kept === undefined)
  ) {
    return undefined;
  }
  if (!('id' in open)) {
    return open;
  }
  return view.show === 'active' && view.rows.some((row) => row.id === open.id)
    ? open
    : undefined;
}

const KEPT_LABELS: [keyof BanKept, string][] = [
  ['memberId', 'Meetup member id'],
  ['memberName', 'Name'],
  ['bannedOn', 'Banned on'],
  ['notes', 'Notes'],
  ['reason', 'Reason'],
  ['csv', 'CSV'],
  ['value', 'Account or name'],
];

/**
 * What a refused form held when there is no pop-up to put it back in (the
 * ban is gone from this page, Discord could not confirm the role, or the
 * list could not be read): read-only boxes to copy from, and no form. A
 * lift refused as not active may be the second of two sent together, whose
 * first saved this same text, so it never says "not saved".
 */
export function keptToCopy(kept: BanKept, notActive = false): SafeHtml | '' {
  const boxes = KEPT_LABELS.filter(([name]) => kept[name]);
  if (boxes.length === 0) {
    return '';
  }
  const lifted = localUrl(bannedTabPath({ show: 'lifted' }));
  const why = notActive
    ? html`The ban may already have been lifted. Check the
        <a href="${lifted}">Lifted list</a>. This is what you typed:`
    : 'What you typed was not saved. Copy it from here to use it again.';
  // The newline after the textarea's tag: see liftForm.
  // prettier-ignore
  return html`<p>${why}</p>
    ${boxes.map(([name, label]) => html`<label class="field">${label}
      <textarea rows="3" readonly>
${kept[name] ?? ''}</textarea></label>`)}`;
}

/**
 * The Banned page's content: the heading with (Leadership) the Add a ban
 * button beside it, the notice, then the list: one slim row per ban, each
 * with its pop-up. A notice that belongs to an open pop-up is shown there
 * instead.
 */
export function bannedTabBody(view: BannedTabView): SafeHtml {
  const open = openOnThisPage(view);
  return html`<div class="ban-top">
      <h1>Banned members</h1>
      ${view.leader ? addBanPopup(view, open) : ''}
    </div>
    ${open === undefined ? html`${view.notice}${keptToCopy(view.kept ?? {}, view.notActive)}` : ''}
    <p class="muted">
      Bans are recorded here only. Discord and Meetup access are changed by
      hand. A lifted ban keeps its photo.
    </p>
    ${
      view.leader
        ? ''
        : html`<p class="muted">
            Only the 1.5 Leadership Team can record, import, upload or lift a
            ban, or change its other accounts and names.
          </p>`
    }
    ${showChoices(view.show, view.counts, view.leader)} ${bansList(view, open)}`;
}
