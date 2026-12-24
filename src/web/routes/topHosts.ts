/**
 * /dashboard/top-hosts: every host with at least N events in a year or all
 * time, when each first hosted, and who hosted for the first time that year.
 * Staff only, like Retention. Rules: src/lib/leaderboard/topHosts.ts.
 */
import dayjs from 'dayjs';
import express, { RequestHandler } from 'express';

import type {
  LeaderboardData,
  LeaderboardView,
} from '../../lib/leaderboard/leaderboard.js';
import {
  ALL_TIME,
  TopHostsFilter,
  topHosts,
} from '../../lib/leaderboard/topHosts.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { namesNote, plural } from '../host/leaderboardKit.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import { memberLink } from '../links.js';
import { dashboardPage, load, pacificDateTime } from '../pageKit.js';
import { collapsible } from '../ui/index.js';

const WHAT = 'Top hosts';
const PATH = dashboardPath(DASHBOARD_PATHS.topHosts);
const MIN_EVENTS_MAX = 999;
const MIN_CHOICES = [1, 5, 10, 20, 50, 100];

/** `?year=`: YYYY within the first hosted year and this year, or 'all'; else this year. */
export function parseYear(
  value: unknown,
  first: string,
  current: string,
): string {
  if (value === ALL_TIME) {
    return ALL_TIME;
  }
  return typeof value === 'string' &&
    /^\d{4}$/.test(value) &&
    value >= first &&
    value <= current
    ? value
    : current;
}

/** `?min=`: a whole number from 1 to MIN_EVENTS_MAX; else 1. */
export function parseMinimum(value: unknown): number {
  const n =
    typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : 1;
  return n >= 1 ? n : 1;
}

/** The page with these choices; the defaults (1, everyone) are left out. */
const linkTo = (
  { year, min, newOnly }: TopHostsFilter,
  other = false,
): SafeUrl =>
  pageLink(PATH, {
    year,
    min: min === 1 ? undefined : String(min),
    new: newOnly && year !== ALL_TIME ? '1' : undefined,
    other: other ? '1' : undefined,
  });

/** One of a row of box tabs: a link, or plain text for the one in use. */
function tab(on: boolean, label: string, to: SafeUrl): SafeHtml {
  return on
    ? html`<strong aria-current="true">${label}</strong>`
    : html`<a href="${to}">${label}</a>`;
}

/** A row of box tabs with its name in front; `spoken` when the name needs more words. */
function tabRow(name: string, tabs: SafeHtml[], spoken = name): SafeHtml {
  return html`<div class="tab-row">
    <span aria-hidden="true">${name}</span>
    <nav class="pager choices" aria-label="${spoken}">${tabs}</nav>
  </div>`;
}

/** Every year from the first hosted one to this one, oldest first, then All time. */
function yearRow(
  filter: TopHostsFilter,
  first: string,
  current: string,
): SafeHtml {
  const years = Array.from(
    { length: Number(current) - Number(first) + 1 },
    (_, i) => String(Number(first) + i),
  );
  const option = (year: string, label: string) =>
    tab(filter.year === year, label, linkTo({ ...filter, year }));
  return tabRow('Year', [
    ...years.map((year) => option(year, year)),
    option(ALL_TIME, 'All time'),
  ]);
}

function hostsRow(filter: TopHostsFilter): SafeHtml {
  const option = (newOnly: boolean, label: string) =>
    tab(filter.newOnly === newOnly, label, linkTo({ ...filter, newOnly }));
  return tabRow('Hosts', [
    option(false, 'All hosts'),
    option(true, 'First-time hosts'),
  ]);
}

/**
 * The usual minimums, then Other: a link like the rest (it works with
 * scripts off) to the same list with the number box open under the rows. A
 * minimum that has no tab of its own is Other too.
 */
function minimumRow(filter: TopHostsFilter, other: boolean): SafeHtml {
  return tabRow(
    'At least',
    [
      ...MIN_CHOICES.map((n) =>
        tab(
          !other && n === filter.min,
          String(n),
          linkTo({ ...filter, min: n }),
        ),
      ),
      tab(other, 'Other', linkTo(filter, true)),
    ],
    'At least this many events',
  );
}

function minimumForm(filter: TopHostsFilter): SafeHtml {
  return html`<form
    method="get"
    action="${localUrl(PATH)}"
    class="filters pick"
  >
    <input type="hidden" name="year" value="${filter.year}" />
    ${filter.newOnly ? html`<input type="hidden" name="new" value="1" />` : ''}
    <label
      >${`At least this many events (1\u00a0to\u00a0${MIN_EVENTS_MAX})`}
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
  data: LeaderboardView,
  { year, min, newOnly }: TopHostsFilter,
  shown: number,
): string {
  const all = year === ALL_TIME;
  const hosted = all
    ? data.byHost.size > 0
    : [...data.byMonth.keys()].some((m) => m.startsWith(`${year}-`));
  if (!hosted) {
    const yet = all || year === data.today.slice(0, 4) ? ' yet' : '';
    return `No hosted events${all ? '' : ` in ${year}`}${yet}.`;
  }
  const who = newOnly ? 'first-time host' : 'host';
  const count = shown === 0 ? `No ${who}s` : plural(shown, who);
  const when = all ? ', all time' : ` in ${year}`;
  return `${count} with at least ${plural(min, 'event')}${when}.`;
}

function body(
  data: LeaderboardView,
  filter: TopHostsFilter,
  first: string,
  otherAsked: boolean,
): SafeHtml {
  const { year, newOnly } = filter;
  const other = otherAsked || !MIN_CHOICES.includes(filter.min);
  const rows = topHosts(data, filter);
  const table =
    rows.length === 0
      ? ''
      : html`<table class="stack">
          <thead>
            <tr>
              ${newOnly ? '' : html`<th>Place</th>`}
              <th>Host</th>
              <th>${year === ALL_TIME ? 'Events' : 'Events that year'}</th>
              <th>First hosted</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(
              // The first-time list goes by date: places would look out of order.
              (row) =>
                html`<tr>
                  ${newOnly ? '' : html`<td data-label="Place">${row.place}</td>`}
                  <td data-label="Host">
                    ${memberLink({
                      id: row.memberId,
                      name: data.names.get(row.memberId),
                    })}
                    ${row.isNew ? html`<span class="badge ok">New host</span>` : ''}
                  </td>
                  <td data-label="Events">${row.events}</td>
                  <td data-label="First hosted">
                    ${dayjs(row.firstHosted).format('MMM D, YYYY')}
                  </td>
                </tr>`,
            )}
          </tbody>
        </table>`;
  const newNote = rows.some((r) => r.isNew)
    ? html`<p class="muted">
        New host means their first counted event was in ${year}.
        ${newOnly ? 'The most recent first event is listed first.' : ''}
      </p>`
    : '';
  const updated = data.updatedAt
    ? `, last on ${pacificDateTime(data.updatedAt)} Pacific`
    : '';
  return html`<div class="card">
    <h1>Top hosts</h1>
    <p class="muted">
      Past events, co-hosts included. Updated about once a day.
    </p>
    <div class="tab-rows">
      ${yearRow(filter, first, data.today.slice(0, 4))}
      ${year === ALL_TIME ? '' : hostsRow(filter)} ${minimumRow(filter, other)}
    </div>
    ${other ? minimumForm(filter) : ''}
    ${namesNote(
      data.names,
      rows.map((r) => r.memberId),
    )}
    <p><strong>${summary(data, filter, rows.length)}</strong></p>
    ${newNote} ${table}
    <div class="how-it-works">
      ${collapsible({
        summary: 'How this works',
        body: html`<p>
          Counts past events, co-hosts included. Cancelled events and Open
          Houses are left out. Updated from Meetup about once a day${updated}.
        </p>`,
      })}
    </div>
  </div>`;
}

export function registerTopHostsRoutes(
  router: express.Router,
  deps: { leaderboard: () => Promise<LeaderboardData> },
): void {
  router.get(DASHBOARD_PATHS.topHosts, (async (req, res) => {
    const loaded = await load(res, WHAT, () => deps.leaderboard());
    if (!loaded.ok) {
      return;
    }
    const data = loaded.value;
    if (!data.ready) {
      dashboardPage(res, {
        title: WHAT,
        body: html`<div class="card">
          <h1>Top hosts</h1>
          <p>
            Nothing to show yet. This page fills in once the first full copy of
            the group’s events has finished.
          </p>
        </div>`,
      });
      return;
    }
    const current = data.today.slice(0, 4);
    const first = data.firstMonth?.slice(0, 4) ?? current;
    const year = parseYear(req.query.year, first, current);
    const filter = {
      year,
      min: parseMinimum(req.query.min),
      newOnly: req.query.new === '1' && year !== ALL_TIME,
    };
    dashboardPage(res, {
      title: WHAT,
      body: body(data, filter, first, req.query.other === '1'),
    });
  }) as RequestHandler);
}
