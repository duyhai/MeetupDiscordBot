import Configuration from '../../configuration.js';
import type { BanRow, BanState } from '../../lib/bans/types.js';
import { banRecordPath } from '../../lib/reports/dashboardPaths.js';
import {
  SafeHtml,
  banCardTarget,
  html,
  localUrl,
  memberText,
  safeHref,
} from '../html.js';
import type { BanIdentities } from './banOtherAccounts.js';
import { banPhotoPath, showChoices } from './bannedTab.js';

/**
 * The Banned page's Reference view (`?show=reference`, 1.5 Leadership Team
 * only): every active ban as a large photo card, A to Z, for the people who
 * approve join requests on Meetup to compare against by eye. It only reads
 * what the Active list already shows; a person decides, and nothing here
 * acts on anyone.
 */
export const BAN_REFERENCE_SHOW = 'reference';

/**
 * Where "Open members on Meetup" goes: the group's members page, from the
 * group url name in the configuration. The page wanted is Meetup's
 * pending-requests screen; its address is not known yet (Meetup hides the
 * screen while nobody is pending). Once it is, it replaces this one value.
 */
export const MEETUP_MEMBERS_URL = `https://www.meetup.com/${Configuration.meetup.groupUrlName}/members/`;

/**
 * At most this many cards. The repository reads 50 rows a call, newest
 * first, so past the cap the view holds the most recently recorded bans
 * and says so.
 */
export const BAN_REFERENCE_MAX = 200;

/** The filter box takes at most this many characters. */
export const BAN_REFERENCE_QUERY_MAX = 80;

/**
 * A name as the filter and the sort compare it: no accents, đ as d, lower
 * case, NUL dropped, every Unicode space a single space.
 * BAN_REFERENCE_SCRIPT folds what is typed the same way (its space list is
 * the one `\s` matches).
 */
export function foldName(name: string): string {
  return (
    name
      .normalize('NFD')
      // NUL is dropped with the combining marks.
      .replace(/[\u0000\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** What one card shows. */
export interface BanReferenceCard {
  /** The ban number. */
  id: number;
  /** The recorded name; the Meetup member number when no name was recorded. */
  name: string;
  bannedOn: string | null;
  hasPhoto: boolean;
  /** The other names on the ban, as they were added. */
  otherNames: string[];
  /** The ban's own Meetup account plus the added ones. */
  accountCount: number;
  /**
   * Everything the filter box matches, folded (the card's data-banref-key):
   * the name, then each other name. One per line, which no typed text can
   * hold, so a match never runs from one name into the next.
   */
  filterKey: string;
}

/** The cards for these active bans, A to Z by name (then by ban number). */
export function banReferenceCards(
  rows: BanRow[],
  identities: BanIdentities,
): BanReferenceCard[] {
  return rows
    .map((row) => {
      const name = row.memberName.trim() || row.memberId;
      const others = identities.get(row.id) ?? [];
      const otherNames = others
        .filter((i) => i.kind === 'name')
        .map((i) => i.value);
      return {
        id: row.id,
        name,
        bannedOn: row.bannedOn,
        hasPhoto: row.hasPhoto,
        otherNames,
        accountCount: 1 + others.filter((i) => i.kind === 'meetup').length,
        filterKey: [name, ...otherNames].map(foldName).join('\n'),
      };
    })
    .sort(
      (a, b) =>
        foldName(a.name).localeCompare(foldName(b.name), 'en') ||
        a.name.localeCompare(b.name, 'en') ||
        a.id - b.id,
    );
}

/** First letters of the first and last words, for the no-photo tile. */
function initials(name: string): string {
  const parts = name.split(/\s+/).filter(Boolean);
  const first = [...(parts[0] ?? '')][0] ?? '';
  const last = parts.length > 1 ? ([...parts[parts.length - 1]][0] ?? '') : '';
  return (first + last).toUpperCase();
}

function face(card: BanReferenceCard): SafeHtml {
  // Lazy: one photo per request, and only the cards in view fetch theirs.
  // The alt text is the name plus "photo".
  return card.hasPhoto
    ? html`<img
        class="banref-photo"
        src="${localUrl(banPhotoPath(card.id))}"
        width="512"
        height="512"
        alt="${`${card.name} photo`}"
        loading="lazy"
      />`
    : html`<span class="banref-nophoto"
        ><b aria-hidden="true">${initials(card.name)}</b
        ><small>No photo</small></span
      >`;
}

/** The other names on the ban, under the name. */
function otherNames(card: BanReferenceCard): SafeHtml | '' {
  return card.otherNames.length === 0
    ? ''
    : html`<div class="banref-aka">
        <span>Other names</span>
        <ul>
          ${card.otherNames.map((name) => html`<li>${memberText(name)}</li>`)}
        </ul>
      </div>`;
}

/** How many Meetup accounts the ban holds, when more than its own. */
function accountCount(card: BanReferenceCard): SafeHtml | '' {
  return card.accountCount < 2
    ? ''
    : html`<span class="banref-accounts"
        >${card.accountCount} Meetup accounts on this ban</span
      >`;
}

/** To the ban's own pop-up on the ordinary list: its ids, notes and forms. */
function manageLink(card: BanReferenceCard): SafeHtml | '' {
  const path = banRecordPath(card.id);
  return path === undefined
    ? ''
    : html`<a
        href="${localUrl(path)}"
        aria-label="${`Manage ban #${card.id}, ${card.name}`}"
        >Manage</a
      >`;
}

function cardHtml(card: BanReferenceCard): SafeHtml {
  return html`<li data-banref-key="${card.filterKey}">
    ${banCardTarget(card.id)} ${face(card)}
    <div class="banref-body">
      <span class="banref-name">${memberText(card.name)}</span>
      ${otherNames(card)}
      <span class="banref-meta"
        ><span class="badge neutral">#${card.id}</span>
        <span class="banref-date"
          >${card.bannedOn ? `Banned ${card.bannedOn}` : 'Ban date unknown'}</span
        ></span
      >
      ${accountCount(card)} ${manageLink(card)}
    </div>
  </li>`;
}

/** The one link away from this site (a new tab); nothing if safeHref refuses the address. */
function meetupMembersLink(): SafeHtml | '' {
  const href = safeHref(MEETUP_MEMBERS_URL);
  return href
    ? html`<a
        class="button ghost"
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        >Open members on Meetup</a
      >`
    : '';
}

/** "12 banned accounts"; BAN_REFERENCE_SCRIPT rewrites it while a filter hides some. */
export function referenceCountText(total: number): string {
  return `${total} ${total === 1 ? 'banned account' : 'banned accounts'}`;
}

export interface BanReferenceView {
  /** The active bans read (at most BAN_REFERENCE_MAX). */
  rows: BanRow[];
  counts: Record<BanState, number>;
  /** The other accounts and names of those bans. */
  identities: BanIdentities;
}

/**
 * The Reference view's content, under the page's h1. The page is the whole
 * A to Z list; the server never filters it. The filter box is rendered
 * hidden and only BAN_REFERENCE_SCRIPT shows it: it is not in a form and
 * has no name, so what is typed is never sent and never reaches an address
 * (browser history, router logs).
 */
export function banReferenceBody(view: BanReferenceView): SafeHtml {
  const cards = banReferenceCards(view.rows, view.identities);
  const active = Number(view.counts.active) || 0;
  const head = html`<p class="muted">
      Bans are recorded here only. Discord and Meetup access are changed by
      hand. A lifted ban keeps its photo.
    </p>
    ${showChoices(BAN_REFERENCE_SHOW, view.counts, true)}
    <div class="banref-head">
      <h2>Reference view</h2>
      <span class="badge info">Leadership only</span>
      ${meetupMembersLink()}
    </div>
    <p class="muted">
      Every active ban with its photo and other names, sized to sit in a narrow
      window beside Meetup's pending requests. A person decides; the bot takes
      no action.
    </p>`;
  if (cards.length === 0) {
    return html`${head}
      <p class="banref-empty">
        No active bans, so there is nobody to compare against.
      </p>`;
  }
  // Only past the cap, and worded from the cards on the page: a ban lifted
  // between the count and the reads must not read as "119 of 120".
  const overCap = active > BAN_REFERENCE_MAX && cards.length < active;
  return html`${head}
    ${
      overCap
        ? html`<p class="note attn">
            Showing the ${cards.length} most recently recorded of ${active}
            active bans.
          </p>`
        : ''
    }
    <div class="banref-tools">
      <label data-banref-filter hidden
        >Filter by name
        <input
          type="search"
          maxlength="${BAN_REFERENCE_QUERY_MAX}"
          placeholder="Part of a name"
          autocomplete="off"
      /></label>
      <span class="banref-count" role="status" data-banref-count
        >${referenceCountText(cards.length)}</span
      >
    </div>
    <p class="banref-none" data-banref-none hidden>
      No banned account matches that name.
    </p>
    <ul class="banref-grid" data-banref-list>
      ${cards.map(cardHtml)}
    </ul>`;
}
