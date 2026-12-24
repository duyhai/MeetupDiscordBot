import {
  BAN_IDENTITY_LABELS,
  type BanIdentityCheck,
  type BanIdentityWarning,
} from '../../lib/bans/identities.js';
import {
  BAN_NAME_MAX,
  type BanIdentity,
  type BanIdentityKind,
} from '../../lib/bans/types.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
} from '../../lib/reports/dashboardPaths.js';
import { type SafeHtml, html, localUrl, memberText } from '../html.js';
import { pacificDate } from '../pageKit.js';
import { staffLink } from '../staffNames.js';
import { collapsible } from '../ui/collapsible.js';

/**
 * A ban's other accounts and names on the Banned page: the tags anyone who
 * can open the page reads, and the 1.5 Leadership Team's add and remove
 * forms in the Manage pop-up.
 */

/** The other accounts and names of the bans on a page, by ban id. */
export type BanIdentities = ReadonlyMap<number, readonly BanIdentity[]>;

/** What a refused add had typed, to put back in that ban's form. */
export interface BanIdentityTyped {
  kind: string;
  value: string;
  /** Set after a warning: the box to tick, and the value it sends. */
  confirm?: string;
}

/** A list row shows this many tags and counts the rest; the pop-up shows all. */
const ROW_TAGS_MAX = 4;

const MAX_SERIAL = 2 ** 31 - 1;
const isSerial = (id: unknown): id is number =>
  Number.isSafeInteger(id) &&
  (id as number) >= 1 &&
  (id as number) <= MAX_SERIAL;

const KINDS = Object.keys(BAN_IDENTITY_LABELS) as BanIdentityKind[];

/** The add form's choices: a Meetup id may be pasted as the profile link. */
const KIND_CHOICES: Record<BanIdentityKind, string> = {
  ...BAN_IDENTITY_LABELS,
  meetup: 'Meetup id or profile link',
};

/** What the page can render; anything else is the 503 page, as isBanRow. */
export function isBanIdentities(value: unknown): value is BanIdentities {
  return (
    value instanceof Map &&
    [...(value as Map<unknown, unknown>).values()].every(
      (list) =>
        Array.isArray(list) &&
        list.every((item: unknown) => {
          const i = (item ?? {}) as Record<string, unknown>;
          return (
            isSerial(i.id) &&
            isSerial(i.banId) &&
            KINDS.some((kind) => kind === i.kind) &&
            typeof i.value === 'string' &&
            typeof i.addedBy === 'string' &&
            i.createdAt instanceof Date &&
            !Number.isNaN(i.createdAt.getTime())
          );
        }),
    )
  );
}

function banIdentitiesPath(banId: number): string {
  if (!isSerial(banId)) {
    throw new RangeError('banIdentitiesPath needs a ban id from 1 to 2^31-1');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.banIdentities.replace(':id', String(banId))}`;
}

function banIdentityRemovePath(identity: BanIdentity): string {
  if (!isSerial(identity.banId) || !isSerial(identity.id)) {
    throw new RangeError('banIdentityRemovePath needs ids from 1 to 2^31-1');
  }
  return `${DASHBOARD_BASE}${DASHBOARD_PATHS.banIdentityRemove
    .replace(':id', String(identity.banId))
    .replace(':identityId', String(identity.id))}`;
}

/** "Meetup id: 9104": a name is the person's own text, so isolated. */
function tagText(identity: BanIdentity): SafeHtml {
  const label = BAN_IDENTITY_LABELS[identity.kind];
  // One line each: the text is exactly the label, a colon and the value.
  // prettier-ignore
  return identity.kind === 'name'
    ? html`<span>${label}: ${memberText(identity.value)}</span>`
    : html`<span>${label}: ${identity.value}</span>`;
}

/** The tags under the name in a list row; nothing for a ban with none. */
export function otherAccountTags(
  identities: readonly BanIdentity[],
): SafeHtml | '' {
  if (identities.length === 0) {
    return '';
  }
  const more = identities.length - ROW_TAGS_MAX;
  return html`<ul class="ban-tags" aria-label="Other accounts and names">
    ${identities
      .slice(0, ROW_TAGS_MAX)
      .map((i) => html`<li class="ban-tag">${tagText(i)}</li>`)}
    ${more > 0 ? html`<li class="muted">and ${more} more</li>` : ''}
  </ul>`;
}

/**
 * A tag's Remove: a details, so it asks once with or without JavaScript,
 * and says who added it and when.
 */
function removeForm(
  identity: BanIdentity,
  csrf: string,
  staffNames: Readonly<Record<string, string>>,
): SafeHtml {
  const what = `Remove ${BAN_IDENTITY_LABELS[identity.kind]} ${identity.value}`;
  // prettier-ignore
  const summary = html`<summary aria-label="${what}">Remove</summary>`;
  return html`<details class="ban-tag-remove">
    ${summary}
    <form method="post" action="${localUrl(banIdentityRemovePath(identity))}">
      <input type="hidden" name="_csrf" value="${csrf}" />
      <p>
        Added by ${staffLink(identity.addedBy, staffNames)} on
        ${pacificDate(identity.createdAt)}. Remove it from this ban?
      </p>
      <button type="submit" class="danger">Yes, remove it</button>
    </form>
  </details>`;
}

function kindOption(kind: BanIdentityKind, selected: boolean): SafeHtml {
  // The selected attribute is a literal: two templates, never an interpolation.
  // prettier-ignore
  return selected
    ? html`<option value="${kind}" selected>${KIND_CHOICES[kind]}</option>`
    : html`<option value="${kind}">${KIND_CHOICES[kind]}</option>`;
}

function addForm(options: {
  banId: number;
  csrf: string;
  page: number;
  typed?: BanIdentityTyped;
}): SafeHtml {
  const { banId, csrf, page, typed } = options;
  // The page number travels in the form: a refused add answers at this
  // form's own address, so its Referer no longer names the list's page.
  return html`<form
    class="ban-add"
    method="post"
    action="${localUrl(banIdentitiesPath(banId))}"
  >
    <input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="page" value="${page}" />
    <label class="field"
      >What it is
      <select name="kind">
        ${KINDS.map((kind) => kindOption(kind, typed?.kind === kind))}
      </select></label
    >
    <label class="field"
      >Value
      <input
        name="value"
        maxlength="${BAN_NAME_MAX}"
        autocomplete="off"
        value="${typed?.value ?? ''}"
        required
    /></label>
    ${
      typed?.confirm === undefined
        ? ''
        : html`<label class="check"
            ><input type="checkbox" name="confirm" value="${typed.confirm}" /> I
            have checked this. Add it to this ban anyway.</label
          >`
    }
    <button type="submit">Add</button>
  </form>`;
}

/**
 * The "Other accounts and names" part of a ban's pop-up. `edit` (Leadership
 * on an active ban) brings the forms; without it there is nothing to send.
 */
export function otherAccountsSection(options: {
  banId: number;
  identities: readonly BanIdentity[];
  staffNames: Readonly<Record<string, string>>;
  edit?: {
    csrf: string;
    page: number;
    /** Unfolds the add form (a refused add). */
    open: boolean;
    typed?: BanIdentityTyped;
  };
}): SafeHtml {
  const { banId, identities, staffNames, edit } = options;
  const tags =
    identities.length === 0
      ? html`<p class="muted">No other accounts or names.</p>`
      : html`<ul class="ban-tags" aria-label="Other accounts and names">
          ${identities.map(
            (i) =>
              html`<li class="ban-tag">
                ${tagText(i)}${edit ? removeForm(i, edit.csrf, staffNames) : ''}
              </li>`,
          )}
        </ul>`;
  return html`<section class="ban-sec">
    <h3>Other accounts and names</h3>
    ${tags}
    ${
      edit
        ? collapsible({
            summary: 'Add another account or name',
            open: edit.open,
            body: addForm({ banId, ...edit }),
          })
        : ''
    }
  </section>`;
}

function warningText(warning: BanIdentityWarning): SafeHtml {
  switch (warning.kind) {
    case 'staff':
      return html`This account belongs to someone on the staff (Leadership Team,
      moderator or organizer).`;
    case 'staff-unknown':
      return html`We could not check whether this account belongs to someone on
      the staff. Check by hand first.`;
    default: {
      const { ban } = warning;
      return html`This account is
      ${ban.active ? 'already on the active ban of' : 'on a lifted ban of'}
      ${memberText(ban.memberName || ban.memberId)} (ban #${ban.banId}). Adding
      it here does not change or join that ban.`;
    }
  }
}

/** The notice for an account to look at before it is added. */
export function identityCheckNotice(check: BanIdentityCheck): SafeHtml {
  return html`<div class="note attn">
    <p>
      Nothing was added yet. If this is right, tick the box under "Add another
      account or name" and add it again.
    </p>
    <ul>
      ${check.warnings.map((w) => html`<li>${warningText(w)}</li>`)}
    </ul>
  </div>`;
}
