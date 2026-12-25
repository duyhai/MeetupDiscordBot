/**
 * /dashboard/retention: whether first-timers come back and how long members
 * stay, from the group snapshot (src/lib/retention/retention.ts has the
 * definitions). Staff only, like Trends. Counts and percentages only: no
 * member name or id is read or shown.
 */
import express, { RequestHandler } from 'express';

import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { monthLabel, parsePeriodKey } from '../../lib/reports/period.js';
import {
  CalendarYear,
  DORMANT_DAYS,
  FOLLOW_UP_MIN_GROUP,
  HOST_MEDIAN_MIN,
  HeadlineTile,
  NINETY_DAYS,
  WINDOW_MONTHS,
  Rate,
  RetentionData,
  RetentionView,
  addMonths,
  dormancyMonths,
  headlines,
  hostRows,
  isMatured,
  ladder,
  lastMatured,
  monthsBetween,
  percent,
  sumCohorts,
  thirdEventFollowUp,
  yearRows,
} from '../../lib/retention/retention.js';
import { chart } from '../charts.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import { dashboardPage, load, pacificDateTime } from '../pageKit.js';
import { collapsible } from '../ui/collapsible.js';

const WHAT = 'Retention';
const THIRD = 'Third event within 90 days';
const SECOND = 'Second event within 90 days';
const YEAR_ON = 'Still coming a year on';
const RANGE_CHOICES = ['12', '24', '60', 'all'] as const;
type RangeChoice = (typeof RANGE_CHOICES)[number];
/** Months of first events, ending with the snapshot's month; all of them when undefined. */
const RANGES: Record<RangeChoice, number | undefined> = {
  '12': 12,
  '24': 24,
  '60': 60,
  all: undefined,
};
const DEFAULT_RANGE: RangeChoice = '24';
const RANGE_LABELS: Record<RangeChoice, string> = {
  '12': '12 months',
  '24': '24 months',
  '60': '5 years',
  all: 'All',
};

/** `?months=` when it is exactly one of the fixed choices (a plain string), else 24. */
function parseRange(value: unknown): RangeChoice {
  return RANGE_CHOICES.find((r) => r === value) ?? DEFAULT_RANGE;
}

/**
 * Which members the calendar-year table counts: those who attended that
 * many events in the year. 'none' and '1' together are the whole cohort;
 * '5' and '20' are part of '1'.
 */
const BAND_CHOICES = ['none', '1', '5', '20'] as const;
type BandChoice = (typeof BAND_CHOICES)[number];
const DEFAULT_BAND: BandChoice = '1';
const BAND_LABELS: Record<BandChoice, string> = {
  none: 'None',
  '1': '1 or more',
  '5': '5 or more',
  '20': '20 or more',
};
const BAND_WORDS: Record<BandChoice, string> = {
  none: 'no event',
  '1': 'at least one event',
  '5': '5 or more events',
  '20': '20 or more events',
};
const BAND_COUNT: Record<BandChoice, (y: CalendarYear) => number> = {
  none: (y) => y.none,
  '1': (y) => y.active,
  '5': (y) => y.five,
  '20': (y) => y.twenty,
};

/** `?band=` when it is exactly one of the fixed choices, else 1 or more. */
function parseBand(value: unknown): BandChoice {
  return BAND_CHOICES.find((b) => b === value) ?? DEFAULT_BAND;
}

/** The page's address with both choices; the default band is left out. */
function retentionLink(range: RangeChoice, band: BandChoice): SafeUrl {
  return pageLink(dashboardPath(DASHBOARD_PATHS.retention), {
    months: range,
    band: band === DEFAULT_BAND ? undefined : band,
  });
}

function rangeNav(current: RangeChoice, band: BandChoice): SafeHtml {
  return html`<nav class="pager choices" aria-label="First events in">
    ${RANGE_CHOICES.map((months) => {
      const label = RANGE_LABELS[months];
      if (months === current) {
        return html`<strong>${label}</strong>`;
      }
      return html`<a href="${retentionLink(months, band)}">${label}</a>`;
    })}
  </nav>`;
}

function bandNav(range: RangeChoice, current: BandChoice): SafeHtml {
  return html`<nav class="pager choices" aria-label="Events attended that year">
    ${BAND_CHOICES.map((band) => {
      const label = BAND_LABELS[band];
      if (band === current) {
        return html`<strong>${label}</strong>`;
      }
      // Back to the table, not the top of the page.
      const link = localUrl(`${retentionLink(range, band).href}#by-year`);
      return html`<a href="${link}">${label}</a>`;
    })}
  </nav>`;
}

/** 'August 2025' for '2025-08'; the key itself if it is not a month. */
function monthName(key: string): string {
  const period = parsePeriodKey(key);
  return period ? monthLabel(period) : key;
}

const whole = (n: number): string => n.toLocaleString('en-US');

/** '42%', or a dash with nobody to count. */
function share(rate: Rate): string {
  const value = percent(rate);
  return value === undefined ? '–' : `${value}%`;
}

/** '42% (181 of 431)'. */
function shareOf(rate: Rate): string {
  return rate.of > 0
    ? `${share(rate)} (${whole(rate.count)} of ${whole(rate.of)})`
    : '–';
}

/** '181 (42%)': a count with its share of `of`; the count alone with nobody to count. */
function countShare(n: number, of: number): string {
  return of > 0 ? `${whole(n)} (${share({ count: n, of })})` : whole(n);
}

/** 'July 2025 to June 2026', or the one month. */
function span(first: string, last: string): string {
  return first === last
    ? monthName(first)
    : `${monthName(first)} to ${monthName(last)}`;
}

function monthCount(n: number): string {
  return n === 1 ? '1 month' : `${n} months`;
}

const onlyMonths = (n: number): string => {
  return n < WINDOW_MONTHS ? ` (${monthCount(n)} only)` : '';
};

/**
 * A headline tile: the number, who it counts and the same share for the
 * months before. It names its months when there are fewer than the usual 12
 * (the data starts inside the window), and always for the tile whose months
 * are `earlier` than the others'. The fold under the tiles names them for
 * every tile (tileDetail).
 */
function tile(label: string, t: HeadlineTile, earlier = false): SafeHtml {
  if (t.months === 0) {
    return html`<div class="stat">
      <dt>${label}</dt>
      <dd>–</dd>
      <dd class="stat-note">No first-timers have had the full time yet.</dd>
    </div>`;
  }
  const counted = `${span(t.first, t.last)}${onlyMonths(t.months)}`;
  let months: SafeHtml | string = '';
  if (earlier) {
    months = html`<strong
      >Earlier months than the other two: ${counted}.</strong
    >`;
  } else if (t.months < WINDOW_MONTHS) {
    months = `First events ${counted}.`;
  }
  const before =
    t.previousMonths === 0
      ? 'No earlier months to compare.'
      : `The ${monthCount(t.previousMonths)} before: ${share(t.previous)}.`;
  return html`<div class="stat">
    <dt>${label}</dt>
    <dd>${share(t.rate)}</dd>
    <dd class="stat-note">
      ${whole(t.rate.count)} of ${whole(t.rate.of)} first-timers. ${months}
      ${before}
    </dd>
  </div>`;
}

/** One tile in full, for the fold: the months counted, and the months before with their numbers. */
function tileDetail(label: string, t: HeadlineTile): SafeHtml | '' {
  if (t.months === 0) {
    return '';
  }
  const before =
    t.previousMonths === 0
      ? 'No earlier months to compare.'
      : `Before that, ${span(t.previousFirst, t.previousLast)}${onlyMonths(t.previousMonths)}: ${shareOf(t.previous)}.`;
  return html`<p>
    <b>${label}</b>: ${whole(t.rate.count)} of ${whole(t.rate.of)} members whose
    first event was ${span(t.first, t.last)}${onlyMonths(t.months)}. ${before}
  </p>`;
}

/** A chart or table under its heading, with its explanation folded away. */
const section = (title: string, body: SafeHtml, note: SafeHtml): SafeHtml =>
  html`<section class="ret-part">
    <h2 class="chart-title">${title}</h2>
    ${body} ${collapsible({ summary: 'How to read this', body: note })}
  </section>`;

const soFar = html` <span class="badge neutral">so far</span>`;

/**
 * The comparison under the ladder; nothing when no month in the range has
 * had its 270 days or either group has under FOLLOW_UP_MIN_GROUP members
 * (a percentage of a handful says nothing).
 */
function followUpNote(f: ReturnType<typeof thirdEventFollowUp>): SafeHtml | '' {
  if (
    f.last === undefined ||
    f.early.of < FOLLOW_UP_MIN_GROUP ||
    f.stopped.of < FOLLOW_UP_MIN_GROUP
  ) {
    return '';
  }
  return html`<p>
    Among members who came back within 90 days of their first event (first
    events ${span(f.first, f.last)}): ${shareOf(f.early)} of those who reached a
    third event in that time also attended on days 91 to 270 after their first,
    against ${shareOf(f.stopped)} of those who stopped at two in that time. The
    two go together; this does not show that one causes the other.
  </p>`;
}

/** 'Same year', '1 year later', '2 years later'. */
function offsetLabel(offset: number): string {
  if (offset === 0) {
    return 'Same year';
  }
  return `${offset} ${offset === 1 ? 'year' : 'years'} later`;
}

function body(
  view: RetentionView,
  range: RangeChoice,
  band: BandChoice,
): SafeHtml {
  const asOfMonth = view.asOf.slice(0, 7);
  const earliest = view.cohorts[0]?.month ?? asOfMonth;
  const months = RANGES[range];
  const first =
    months === undefined ? earliest : addMonths(asOfMonth, 1 - months);
  const matured = lastMatured(view.asOf, NINETY_DAYS);
  const tiles = headlines(view);

  // The ladder: first events in the range, matured months only.
  const steps = ladder(sumCohorts(view.cohorts, first, matured));
  const followUp = thirdEventFollowUp(view, first);
  // The months the ladder note names: from the first month that has data,
  // and never after the cut-off.
  const dataFirst = earliest > first ? earliest : first;
  const ladderFirst = dataFirst <= matured ? dataFirst : matured;
  const years = yearRows(view);

  // 90-day rates by month: matured months that had first-timers.
  const rateMonths = view.cohorts.filter(
    (c) =>
      c.month >= first &&
      c.members > 0 &&
      isMatured(c.month, view.asOf, NINETY_DAYS),
  );

  // Activity: every month of the range, zero where nobody attended.
  const activity = new Map(view.months.map((m) => [m.month, m]));
  const activityFirst =
    months === undefined ? (view.months[0]?.month ?? asOfMonth) : first;
  const activityMonths = monthsBetween(activityFirst, asOfMonth);

  // Dormancy: the same months, without the as-of month (not complete).
  const dormancy = dormancyMonths(view, activityFirst);
  const dormancyLast = addMonths(asOfMonth, -1);

  // The calendar-year table. In the first-event year everyone attended at
  // least once by definition, so that column is only for 5+ and 20+.
  const firstOffset = band === '5' || band === '20' ? 0 : 1;
  const longest = Math.max(0, ...years.map((y) => y.calendar.length));
  const offsets = Array.from(
    { length: Math.max(0, longest - firstOffset) },
    (_unused, i) => i + firstOffset,
  );
  const hosts = hostRows(view);

  return html`<div class="card paper-open">
    <h1>Retention</h1>
    ${
      view.updatedAt
        ? html`<p class="muted">
            Updated ${pacificDateTime(view.updatedAt)} Pacific.
          </p>`
        : ''
    }
    <dl class="stats retention">
      ${tile(THIRD, tiles.third90)} ${tile(SECOND, tiles.second90)}
      ${
        // A first-timer needs a whole year behind them: its months end earlier.
        tile(YEAR_ON, tiles.yearOn, true)
      }
    </dl>
    ${collapsible({
      summary: 'How these are counted',
      body: html`<p>
          The numbers come from the daily copy of the group’s events. A member
          attended an event when they said yes to it and it has
          happened${
            view.withoutNoShows
              ? '. People marked as a no-show, on Meetup or at check-in, are left out.'
              : ': Meetup’s no-show marks are not in this data.'
          }
          Cancelled events do not count. People who joined the group and never
          attended are not on this page.
        </p>
        <p>
          Each number is for the latest 12 months of first-timers who have all
          had the full time (fewer months when the data does not go back that
          far): 90 days after their first event for the first two, 365 days for
          the third. “Still coming a year on” is the share who attended an event
          roughly 9 to 12 months after their first (days 271 to 365).
        </p>
        ${tileDetail(THIRD, tiles.third90)}
        ${tileDetail(SECOND, tiles.second90)}
        ${tileDetail(YEAR_ON, tiles.yearOn)}`,
    })}
    <p class="muted ret-period">First event in this period:</p>
    ${rangeNav(range, band)}
    ${section(
      'Share who came to another event, by events attended',
      chart({
        title: 'Share who came to another event, by events attended',
        kind: 'bar',
        unit: 'percent',
        categoryLabel: 'Events attended',
        categories: steps.map((s) => s.events),
        series: [
          {
            label: 'Came to another',
            // Nobody reached that many events: no bar, not a 0% one.
            values: steps.map((s) => percent(s.rate) ?? null),
          },
        ],
      }),
      html`<p>
          Of members who attended that many events, the share who went on to
          attend one more, at any time since. Counts members whose first event
          was ${span(ladderFirst, matured)}. First-timers after
          ${monthName(matured)} are left out: not all of them have had 90 days
          to come back.
        </p>
        ${followUpNote(followUp)}`,
    )}
    ${section(
      'The first steps, by first-event year',
      html`<div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>First event in</th>
              <th>Members</th>
              <th>Came to a second</th>
              <th>Second to third</th>
              <th>Third to fourth</th>
            </tr>
          </thead>
          <tbody>
            ${years.map(
              (y) =>
                html`<tr>
                  <td>${y.year}</td>
                  <td>${whole(y.members)}${y.filling ? soFar : ''}</td>
                  ${y.steps.map(
                    (s) => html`<td>${share(s)}${y.filling ? soFar : ''}</td>`,
                  )}
                </tr>`,
            )}
          </tbody>
        </table>
      </div>`,
      html`<p>
        For members whose first event was in each year: the share who attended a
        second event, then of those the share who attended a third, then a
        fourth. Numbers marked “so far” are for a year that still has
        first-timers with less than 90 days behind them: they will change.
      </p>`,
    )}
    ${section(
      'Second and third event within 90 days, by first-event month',
      chart({
        title: 'Second and third event within 90 days, by first-event month',
        kind: 'line',
        unit: 'percent',
        categoryLabel: 'First event in',
        categories: rateMonths.map((c) => c.month),
        series: [
          {
            label: 'Second event',
            values: rateMonths.map(
              (c) => percent({ count: c.second90, of: c.members }) ?? 0,
            ),
          },
          {
            label: 'Third event',
            values: rateMonths.map(
              (c) => percent({ count: c.third90, of: c.members }) ?? 0,
            ),
          },
        ],
      }),
      html`<p>
        Of members whose first event was in each month, the share who attended a
        second event, and a third, within 90 days of the first. A month appears
        once all its first-timers have had the full 90 days; a month with no
        first-timers is left out.
      </p>`,
    )}
    ${section(
      'Members attending each month, new and returning',
      chart({
        title: 'Members attending each month, new and returning',
        kind: 'bar',
        categories: activityMonths,
        series: [
          {
            label: 'New',
            values: activityMonths.map(
              (m) => activity.get(m)?.firstTimers ?? 0,
            ),
          },
          {
            label: 'Returning',
            values: activityMonths.map((m) => {
              const row = activity.get(m);
              return row ? Math.max(0, row.active - row.firstTimers) : 0;
            }),
          },
        ],
      }),
      html`<p>
        Members who attended at least one event that month. New: it was their
        first event with the group. Returning: they had attended before. The
        latest month is still filling in.
      </p>`,
    )}
    ${section(
      'Members going dormant and coming back, by month',
      chart({
        title: 'Members going dormant and coming back, by month',
        kind: 'bar',
        categories: dormancy.months,
        series: [
          { label: 'Went dormant', values: dormancy.dormant },
          { label: 'Came back', values: dormancy.returned },
        ],
      }),
      html`<p>
        Went dormant: the member attended an event and then nothing for
        ${DORMANT_DAYS} days. They are counted in the month the
        ${DORMANT_DAYS}th day fell in. Came back: the member attended an event
        after more than ${DORMANT_DAYS} days without one, counted in the month
        of that event. Dormant means ${DORMANT_DAYS} days with no attended
        event, not that they left the group. Someone who attended once and never
        again went dormant once; a member can go dormant and come back more than
        once, and each time counts. The chart stops at
        ${monthName(dormancyLast)}: the current month is left out because
        members whose ${DORMANT_DAYS}th day is still ahead are not in it yet.
      </p>`,
    )}
    ${section(
      'Events attended so far, by first-event year',
      html`<div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>First event in</th>
              <th>Members</th>
              <th>1 event</th>
              <th>2 to 4</th>
              <th>5 to 19</th>
              <th>20 or more</th>
            </tr>
          </thead>
          <tbody>
            ${years.map(
              (y) =>
                html`<tr>
                  <td>${y.year}</td>
                  <td>${whole(y.members)}${y.filling ? soFar : ''}</td>
                  ${[
                    y.lifetime.one,
                    y.lifetime.twoToFour,
                    y.lifetime.fiveToNineteen,
                    y.lifetime.twentyPlus,
                  ].map(
                    (n) =>
                      html`<td>
                        ${countShare(n, y.members)}${y.filling ? soFar : ''}
                      </td>`,
                  )}
                </tr>`,
            )}
          </tbody>
        </table>
      </div>`,
      html`<p>
        Each row is the members whose first event was in that year, split by how
        many events they have attended in total, up to now. The four columns add
        up to the row’s members. Earlier years have had more time to attend
        more, so an early year and a recent one are not like for like. The
        numbers of a year whose first-timers have not all had 90 days are marked
        “so far”.
      </p>`,
    )}
    ${section(
      'Activity in each calendar year, by first-event year',
      html`<span id="by-year"></span>${bandNav(range, band)}
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>First event in</th>
                <th>Members</th>
                ${offsets.map((o) => html`<th>${offsetLabel(o)}</th>`)}
              </tr>
            </thead>
            <tbody>
              ${years.map(
                (y) =>
                  html`<tr>
                    <td>${y.year}</td>
                    <td>${whole(y.members)}${y.filling ? soFar : ''}</td>
                    ${offsets.map((o) => {
                      const cell = y.calendar[o];
                      if (cell === undefined) {
                        return html`<td></td>`;
                      }
                      return html`<td>
                        ${countShare(BAND_COUNT[band](cell), y.members)}${
                          cell.state === 'so-far' ? soFar : ''
                        }
                      </td>`;
                    })}
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>`,
      html`<p>
        Each row is the members whose first event was in that year. Each cell is
        how many of them attended ${BAND_WORDS[band]} in the calendar year that
        many years after, and the share of the row’s members. Pick how many
        events above: “None” and “1 or more” add up to the row’s members; “5 or
        more” and “20 or more” are part of “1 or more”. Everyone attended at
        least once in their first-event year, so the “Same year” column is shown
        only for “5 or more” and “20 or more”; that year is short for members
        who started late in it. A year that is not over is marked “so far”.
      </p>`,
    )}
    ${section(
      'Hosts, by first-event year',
      html`<div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>First event in</th>
              <th>Members</th>
              <th>Ever hosted</th>
              <th>Hosted 1</th>
              <th>2 to 4</th>
              <th>5 to 19</th>
              <th>20 or more</th>
              <th>Months to first hosted event</th>
            </tr>
          </thead>
          <tbody>
            ${hosts.map(
              (h) =>
                html`<tr>
                  <td>${h.year}</td>
                  <td>${whole(h.members)}${h.filling ? soFar : ''}</td>
                  <td>${countShare(h.hosts.count, h.hosts.of)}</td>
                  <td>${whole(h.hosted.one)}</td>
                  <td>${whole(h.hosted.twoToFour)}</td>
                  <td>${whole(h.hosted.fiveToNineteen)}</td>
                  <td>${whole(h.hosted.twentyPlus)}</td>
                  <td>
                    ${
                      h.medianMonths === undefined
                        ? '–'
                        : h.medianMonths.toFixed(1)
                    }
                  </td>
                </tr>`,
            )}
          </tbody>
        </table>
      </div>`,
      html`<p>
        Each row is the members whose first event was in that year. “Ever
        hosted” is how many of them have hosted or co-hosted at least one event,
        and the share of the row’s members. Hosted events are counted as on the
        host leaderboard: cancelled events and Open Houses do not count. The
        next four columns split those hosts by how many events they have hosted,
        and add up to “Ever hosted”. “Months to first hosted event” is the
        median time from a member’s first attended event to the first one they
        hosted (0 for someone who hosted before they attended), shown for
        ${HOST_MEDIAN_MIN} hosts or more. Recent years have had less time: fewer
        of their members have hosted yet, and those who have are the quick ones,
        so both numbers will rise. Organizers and leadership are included: this
        data does not know
        roles.${
          view.hostsOutside > 0
            ? ` ${whole(view.hostsOutside)} ${
                view.hostsOutside === 1
                  ? 'member has hosted an event without ever attending one and is'
                  : 'members have hosted an event without ever attending one and are'
              } in no row.`
            : ''
        }
      </p>`,
    )}
  </div>`;
}

export function registerRetentionRoutes(
  router: express.Router,
  deps: { retention: () => Promise<RetentionData> },
): void {
  router.get(DASHBOARD_PATHS.retention, (async (req, res) => {
    const range = parseRange(req.query.months);
    const band = parseBand(req.query.band);
    const loaded = await load(res, WHAT, () => deps.retention());
    if (!loaded.ok) {
      return;
    }
    const data = loaded.value;
    if (!data.ready) {
      dashboardPage(res, {
        title: 'Retention',
        body: html`<div class="card">
          <h1>Retention</h1>
          <p>
            Nothing to show yet. This page fills in once the first full copy of
            the group’s events has finished.
          </p>
        </div>`,
      });
      return;
    }
    dashboardPage(res, { title: 'Retention', body: body(data, range, band) });
  }) as RequestHandler);
}
