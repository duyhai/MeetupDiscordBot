import type { BanRow, BanState } from '../../lib/bans/types.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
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
 * At most this many cards. The repository reads 50 rows a call, newest
 * first, so past the cap the view holds the most recently recorded bans
 * and says so.
 */
export const BAN_REFERENCE_MAX = 200;

/** `?q=` is cut to this many characters. */
export const BAN_REFERENCE_QUERY_MAX = 80;

/** `?q=` as typed: one plain string, spaces collapsed, cut to the cap. */
export function parseReferenceQuery(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  // By code point, so the cut never leaves half a surrogate pair.
  return [...value.replace(/\s+/g, ' ').trim()]
    .slice(0, BAN_REFERENCE_QUERY_MAX)
    .join('');
}

/**
 * A name as the filter and the sort compare it: no accents, đ as d, lower
 * case, single spaces. BAN_REFERENCE_SCRIPT folds what is typed the same way.
 */
export function foldName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** What one card shows. */
export interface BanReferenceCard {
  /** The ban number. */
  id: number;
  /** The recorded name; the Meetup member number when no name was recorded. */
  name: string;
  bannedOn: string | null;
  hasPhoto: boolean;
  /**
   * Everything the filter matches, folded. Today the name alone.
   *
   * SEAM (safety/ban-watch): when a ban carries other names and extra
   * Meetup accounts, add `otherNames: string[]` and `accountCount: number`
   * to this card in banReferenceCards, append the folded other names to
   * `filterKey`, and render them in referenceCardExtras below. Nothing else
   * in this file needs to change.
   */
  filterKey: string;
}

/** The cards for these active bans, A to Z by name (then by ban number). */
export function banReferenceCards(rows: BanRow[]): BanReferenceCard[] {
  return rows
    .map((row) => {
      const name = row.memberName.trim() || row.memberId;
      return {
        id: row.id,
        name,
        bannedOn: row.bannedOn,
        hasPhoto: row.hasPhoto,
        filterKey: foldName(name),
      };
    })
    .sort(
      (a, b) =>
        a.filterKey.localeCompare(b.filterKey, 'en') ||
        a.name.localeCompare(b.name, 'en') ||
        a.id - b.id,
    );
}

/** True when the card matches the typed text (an empty filter matches all). */
export function referenceCardMatches(
  card: BanReferenceCard,
  query: string,
): boolean {
  return card.filterKey.includes(foldName(query));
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

/**
 * SEAM (safety/ban-watch): the "Other names" block and the "n Meetup
 * accounts on this ban" line go here, between the name and the ban number.
 */
function referenceCardExtras(_card: BanReferenceCard): SafeHtml | '' {
  return '';
}

function cardHtml(card: BanReferenceCard, visible: boolean): SafeHtml {
  const body = html`${face(card)}
    <div class="banref-body">
      <span class="banref-name">${memberText(card.name)}</span>
      ${referenceCardExtras(card)}
      <span class="banref-meta"
        ><span class="badge neutral">#${card.id}</span>
        <span class="banref-date"
          >${card.bannedOn ? `Banned ${card.bannedOn}` : 'Ban date unknown'}</span
        ></span
      >
    </div>`;
  return visible
    ? html`<li data-banref-key="${card.filterKey}">${body}</li>`
    : html`<li data-banref-key="${card.filterKey}" hidden>${body}</li>`;
}

/** "12 banned accounts", or "1 of 12 banned accounts" while a filter hides some. */
export function referenceCountText(shown: number, total: number): string {
  const noun = total === 1 ? 'banned account' : 'banned accounts';
  return shown === total ? `${total} ${noun}` : `${shown} of ${total} ${noun}`;
}

export interface BanReferenceView {
  /** The active bans read (at most BAN_REFERENCE_MAX). */
  rows: BanRow[];
  counts: Record<BanState, number>;
  /** The filter text (parseReferenceQuery). */
  query: string;
}

/** The Reference view's content, under the page's h1. */
export function banReferenceBody(view: BanReferenceView): SafeHtml {
  const cards = banReferenceCards(view.rows);
  const active = Number(view.counts.active) || 0;
  const head = html`<p class="muted">
      Bans are recorded here only. Discord and Meetup access are changed by
      hand. A lifted ban keeps its photo.
    </p>
    ${showChoices(BAN_REFERENCE_SHOW, view.counts, true)}
    <div class="banref-head">
      <h2>Reference view</h2>
      <span class="badge info">Leadership only</span>
    </div>
    <p class="muted">
      Every active ban with its photo, sized to sit in a narrow window beside
      Meetup's pending requests. A person decides; the bot takes no action.
    </p>`;
  if (cards.length === 0) {
    return html`${head}
      <p class="banref-empty">
        No active bans, so there is nobody to compare against.
      </p>`;
  }
  const visible = cards.map((card) => referenceCardMatches(card, view.query));
  const shown = visible.filter(Boolean).length;
  return html`${head}
    ${
      active > cards.length
        ? html`<p class="note attn">
            Showing the ${cards.length} most recently recorded of ${active}
            active bans.
          </p>`
        : ''
    }
    <form
      class="banref-tools"
      method="get"
      action="${localUrl(dashboardPath(DASHBOARD_PATHS.bans))}"
      data-banref-filter
    >
      <input type="hidden" name="show" value="reference" />
      <label
        >Filter by name
        <input
          type="search"
          name="q"
          value="${view.query}"
          maxlength="${BAN_REFERENCE_QUERY_MAX}"
          placeholder="Part of a name"
          autocomplete="off"
      /></label>
      <button type="submit" class="secondary">Filter</button>
      <span class="banref-count" role="status" data-banref-count
        >${referenceCountText(shown, cards.length)}</span
      >
    </form>
    ${
      shown === 0
        ? html`<p class="banref-none" data-banref-none>
            No banned account matches that name.
          </p>`
        : html`<p class="banref-none" data-banref-none hidden>
            No banned account matches that name.
          </p>`
    }
    <ul class="banref-grid" data-banref-list>
      ${cards.map((card, i) => cardHtml(card, visible[i]))}
    </ul>`;
}
