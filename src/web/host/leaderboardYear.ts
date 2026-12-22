/**
 * The Leaderboard's "By year" view: every host with at least N events in a
 * year, when each first hosted, and who hosted for the first time that year.
 * Rules: src/lib/leaderboard/yearRows.ts.
 */
import { LeaderboardView } from '../../lib/leaderboard/leaderboard.js';
import { YearFilter, yearRows } from '../../lib/leaderboard/yearRows.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import {
  LEADERBOARD_PATH,
  firstHostedDate,
  nameCell,
  namesNote,
  plural,
  updatedLine,
  viewNav,
} from './leaderboardKit.js';

export const MIN_EVENTS_MAX = 999;
const MIN_CHOICES = [1, 5, 10, 20, 50, 100];

/** `?year=YYYY` within the first hosted year and this year; else this year. */
export function leaderboardYear(
  query: unknown,
  first: string,
  current: string,
): string {
  return typeof query === 'string' &&
    /^\d{4}$/.test(query) &&
    query >= first &&
    query <= current
    ? query
    : current;
}

/** `?min=N`, a whole number from 1 to MIN_EVENTS_MAX; else 1. */
export function leaderboardMin(query: unknown): number {
  const n =
    typeof query === 'string' && /^\d{1,3}$/.test(query) ? Number(query) : 1;
  return n >= 1 ? n : 1;
}

/** The view with these choices; the defaults (1, everyone) are left out. */
const linkTo = ({ year, min, newOnly }: YearFilter): SafeUrl =>
  pageLink(LEADERBOARD_PATH, {
    view: 'year',
    year,
    min: min === 1 ? undefined : String(min),
    new: newOnly ? '1' : undefined,
  });

function yearNav(filter: YearFilter, first: string, current: string): SafeHtml {
  const { year } = filter;
  const prev = String(Number(year) - 1);
  const next = String(Number(year) + 1);
  const link = (y: string) => linkTo({ ...filter, year: y });
  const prevPart =
    year > first
      ? html`<a class="button ghost" href="${link(prev)}">← ${prev}</a>`
      : html`<span class="button ghost disabled"
          >← ${prev}<span class="sr-only"> (no earlier events)</span></span
        >`;
  const nextPart =
    year < current
      ? html`<a class="button ghost" href="${link(next)}">${next} →</a>`
      : html`<span class="button ghost disabled"
          >${next} →<span class="sr-only"> (not yet)</span></span
        >`;
  return html`<nav class="year-nav" aria-label="Year">
    ${prevPart}<strong>${year}</strong>${nextPart}
  </nav>`;
}

/** One of a row of choices: a link, or plain text for the one in use. */
function choice(on: boolean, label: string, to: YearFilter): SafeHtml {
  return on
    ? html`<strong aria-current="true">${label}</strong>`
    : html`<a href="${linkTo(to)}">${label}</a>`;
}

function hostsNav(filter: YearFilter): SafeHtml {
  const option = (newOnly: boolean, label: string) =>
    choice(filter.newOnly === newOnly, label, { ...filter, newOnly });
  return html`<nav class="pager choices" aria-label="Which hosts">
    ${option(false, 'All hosts')}${option(true, 'First-time hosts')}
  </nav>`;
}

function minimumPart(filter: YearFilter): SafeHtml {
  const choices = MIN_CHOICES.map((n) =>
    choice(n === filter.min, `${n}+`, { ...filter, min: n }),
  );
  return html`<nav class="pager choices" aria-label="Minimum events">
      <span>Minimum events</span>${choices}
    </nav>
    <form method="get" action="${localUrl(LEADERBOARD_PATH)}" class="filters">
      <input type="hidden" name="view" value="year" />
      <input type="hidden" name="year" value="${filter.year}" />
      ${filter.newOnly ? html`<input type="hidden" name="new" value="1" />` : ''}
      <label
        >Another minimum (1 to ${MIN_EVENTS_MAX})
        <input
          type="number"
          inputmode="numeric"
          name="min"
          min="1"
          max="${MIN_EVENTS_MAX}"
          step="1"
          value="${filter.min}"
          required
      /></label>
      <button type="submit" class="ghost">Show</button>
    </form>`;
}

function summary(
  { year, min, newOnly }: YearFilter,
  shown: number,
  hosted: boolean,
  current: string,
): string {
  if (!hosted) {
    return `No hosted events in ${year}${year === current ? ' yet' : ''}.`;
  }
  const who = newOnly ? 'first-time host' : 'host';
  const count = shown === 0 ? `No ${who}s` : plural(shown, who);
  return `${count} with at least ${plural(min, 'event')} in ${year}.`;
}

export function yearBody(
  data: LeaderboardView,
  filter: YearFilter,
  first: string,
  selfId: string,
): SafeHtml {
  const { year, newOnly } = filter;
  const current = data.today.slice(0, 4);
  const hosted = [...data.byMonth.keys()].some((m) => m.startsWith(`${year}-`));
  const rows = yearRows(data, filter);
  const cells = rows.map((row) => {
    // The first-time list goes by date: a place there would look out of order.
    const inner = html`${newOnly ? '' : html`<td data-label="Place">${row.place}</td>`}
      <td class="event" data-label="Host">
        ${nameCell(data, row.memberId, selfId)}
        ${row.isNew ? html`<span class="badge ok">New host</span>` : ''}
      </td>
      <td data-label="Events">${row.events}</td>
      <td data-label="First hosted">${firstHostedDate(row.firstHosted)}</td>`;
    return row.memberId === selfId
      ? html`<tr class="you-row">
          ${inner}
        </tr>`
      : html`<tr>
          ${inner}
        </tr>`;
  });
  const table =
    rows.length === 0
      ? ''
      : html`<table class="stack leaderboard">
          <thead>
            <tr>
              ${newOnly ? '' : html`<th>Place</th>`}
              <th>Host</th>
              <th>Events that year</th>
              <th>First hosted</th>
            </tr>
          </thead>
          <tbody>
            ${cells}
          </tbody>
        </table>`;
  const newNote = rows.some((r) => r.isNew)
    ? html`<p class="muted">
        New host means their first counted event was in ${year}.
        ${newOnly ? 'The most recent first event is listed first.' : ''}
      </p>`
    : '';
  return html`<div class="card">
    <h1>Leaderboard</h1>
    ${viewNav('year', data.today.slice(0, 7))}
    ${yearNav(filter, first, current)} ${hostsNav(filter)}
    ${minimumPart(filter)}
    ${namesNote(
      data.names,
      rows.map((r) => r.memberId),
    )}
    <p><strong>${summary(filter, rows.length, hosted, current)}</strong></p>
    ${newNote} ${table} ${updatedLine(data)}
  </div>`;
}
