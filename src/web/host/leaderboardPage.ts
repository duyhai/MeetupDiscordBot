/**
 * /host/leaderboard: this month's hosting standings with medals, and the
 * all-time Hall of fame, both from the group snapshot (no Meetup call).
 * Hosts only. Rules: src/lib/leaderboard/standings.ts.
 */
import dayjs from 'dayjs';
import express, { RequestHandler } from 'express';
import { Logger } from 'tslog';
import { dumpling } from '../ui/dumpling.js';

import {
  LeaderboardData,
  LeaderboardDeps,
  LeaderboardView,
  createLeaderboardLoader,
  streaksFor,
} from '../../lib/leaderboard/leaderboard.js';
import {
  HostStreaks,
  Medal,
  Standing,
  rank,
} from '../../lib/leaderboard/standings.js';
import { SafeHtml, html, memberText, pageLink, staticRaw } from '../html.js';
import { hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HostProfileDeps, registerHostProfile } from './hostProfilePage.js';
import {
  HALL_OF_FAME_PLACE_RULE,
  MAP_PAGE,
  hostMap,
  registerMapAssets,
} from './hostMap.js';
import { eventPlaces } from '../../lib/leaderboard/places.js';
import { archiveSection, awardsSection, ordinal } from './hallOfFameAwards.js';
import { monthRows } from '../../lib/leaderboard/monthRows.js';
import { AWARD_MAX_ROWS } from '../../lib/leaderboard/awards.js';
import {
  LEADERBOARD_PATH,
  MEDAL_NAME,
  bestStreakWords,
  runningStreakMarks,
  runningStreakWords,
  marksLegend,
  medalDisc,
  medalDiscs,
  medalWords,
  monthName,
  namesNote,
  plural,
  profileUrl,
  updatedLine,
} from './leaderboardKit.js';

const logger = new Logger({ name: 'hostDashboard' });

type Ready = LeaderboardView;

/** `?month=YYYY-MM` within the first hosted month and this month; else this month. */
export function leaderboardMonth(
  query: unknown,
  first: string,
  current: string,
): string {
  return typeof query === 'string' &&
    /^\d{4}-(0[1-9]|1[0-2])$/.test(query) &&
    query >= first &&
    query <= current
    ? query
    : current;
}

function viewNav(view: 'month' | 'all', month: string): SafeHtml {
  const monthPart =
    view === 'month'
      ? html`<strong aria-current="page">This month</strong>`
      : html`<a href="${pageLink(LEADERBOARD_PATH, { month })}">This month</a>`;
  const allPart =
    view === 'all'
      ? html`<strong aria-current="page">Hall of fame</strong>`
      : html`<a href="${pageLink(LEADERBOARD_PATH, { view: 'all' })}"
          >Hall of fame</a
        >`;
  return html`<nav class="pager choices" aria-label="Leaderboard view">
    ${monthPart}${allPart}
  </nav>`;
}

function monthNav(month: string, first: string, current: string): SafeHtml {
  const at = dayjs(`${month}-01`);
  const prev = at.subtract(1, 'month').format('YYYY-MM');
  const next = at.add(1, 'month').format('YYYY-MM');
  const link = (m: string) => pageLink(LEADERBOARD_PATH, { month: m });
  const label = (m: string) => dayjs(`${m}-01`).format('MMM');
  const prevPart =
    month > first
      ? html`<a class="button ghost" href="${link(prev)}">← ${label(prev)}</a>`
      : html`<span class="button ghost disabled"
          >← ${label(prev)}<span class="sr-only">
            (no earlier events)</span
          ></span
        >`;
  const nextPart =
    month < current
      ? html`<a class="button ghost" href="${link(next)}">${label(next)} →</a>`
      : html`<span class="button ghost disabled"
          >${label(next)} →<span class="sr-only"> (not yet)</span></span
        >`;
  return html`<nav class="year-nav" aria-label="Month">
    ${prevPart}<strong>${monthName(month)}</strong>${nextPart}
  </nav>`;
}

/** The page's heading, with the dumpling wearing a medal. */
const HEADING = html`<div class="with-dumpling tight">
  ${dumpling('medal', 44)}
  <h1>Leaderboard</h1>
</div>`;

function medalsNote(data: Ready): SafeHtml | '' {
  return data.medalsUnavailable
    ? html`<p class="note attn">
        Medals cannot be loaded right now; the standings are complete.
      </p>`
    : '';
}

function nameCell(data: Ready, memberId: string, selfId: string): SafeHtml {
  const name = data.names.get(memberId);
  const text = name
    ? memberText(name)
    : html`<span class="muted">Unnamed host</span>`;
  // Only a host with counted events has a profile page; a medalist whose
  // events were all cancelled since would link to a 404.
  const href = data.byHost.has(memberId) ? profileUrl(memberId) : undefined;
  const shown = href ? html`<a href="${href}">${text}</a>` : text;
  // .who holds the name a phone row cuts short (the name's own <bdi> is
  // what is cut, so a right-to-left name keeps its start); the badge sits
  // outside it.
  return memberId === selfId
    ? html`<strong class="who">${shown}</strong>
        <span class="badge info">You</span>`
    : html`<span class="who">${shown}</span>`;
}

/**
 * A cell only a phone shows, in a row opened there: its label and the words.
 * The label is fixed text in each: a data- attribute takes no data.
 */
const DETAIL_CELL = {
  Medals: (words: string) =>
    html`<td class="c-detail" data-label="Medals">${words}</td>`,
  Medal: (words: string) =>
    html`<td class="c-detail" data-label="Medal">${words}</td>`,
  'Running now': (words: string) =>
    html`<td class="c-detail" data-label="Running now">${words}</td>`,
  'Best ever': (words: string) =>
    html`<td class="c-detail" data-label="Best ever">${words}</td>`,
} as const;

/**
 * The Host cell: the name, and under it a line of marks for the eye. A
 * computer shows the medals there; a phone adds the streaks running now as
 * numbers. `medalsSaid` is the medals in words, for a screen reader on a
 * computer, where no other cell says them.
 */
function hostCell(
  data: Ready,
  memberId: string,
  selfId: string,
  medals: SafeHtml[],
  medalsSaid: string,
  streaks: HostStreaks,
): SafeHtml {
  const marks = [...medals, ...runningStreakMarks(streaks)];
  // prettier-ignore
  const line = marks.length === 0 ? '' : html`<span class="marks l2" aria-hidden="true">${marks}</span>`;
  // prettier-ignore
  const said = medals.length === 0 ? '' : html`<span class="sr-only hw">, ${medalsSaid}</span>`;
  // prettier-ignore
  return html`<td class="event c-host" data-label="Host"><span class="l1">${nameCell(data, memberId, selfId)}</span>${said}${line}</td>`;
}

/**
 * A row's streaks. On a computer one cell: the streaks running now as marks
 * (Hai's call, D48 C: the marks mean running now, so a streak is worth
 * keeping), and under them the best ever in words. Then the cells only a
 * phone's opened row shows: running now, best ever, and the way to the
 * host's page.
 */
function streakCells(
  data: Ready,
  memberId: string,
  streaks: HostStreaks,
): { wide: SafeHtml; opened: SafeHtml } {
  const name = data.names.get(memberId);
  const href = data.byHost.has(memberId) ? profileUrl(memberId) : undefined;
  // No possessive: a name may end in s.
  // prettier-ignore
  const who = name ? memberText(name) : 'this host';
  // prettier-ignore
  const link = href ? html`<td class="c-detail c-link"><a href="${href}">Hosting page of ${who}</a></td>` : '';
  const running = runningStreakWords(streaks);
  const best = bestStreakWords(streaks);
  const marks = runningStreakMarks(streaks, { unit: true });
  // prettier-ignore
  const now = running === undefined
    ? html`<span class="none">No streak running</span>`
    : html`<span class="marks" aria-hidden="true">${marks}</span><span class="sr-only">${running}, running now. </span>`;
  // prettier-ignore
  const wide = html`<td class="c-st">${now}<span class="best">Best: ${best}</span></td>`;
  // prettier-ignore
  const opened = html`${DETAIL_CELL['Running now'](running ?? 'No streak running')}${DETAIL_CELL['Best ever'](best)}${link}`;
  return { wide, opened };
}

/**
 * "You are 23rd of 64 hosts": the viewer's own place, with their events
 * and medals, a flame or gem for a streak running now, the best streaks in
 * words, and (`live`: the standings can still change) how
 * many more events pass the next host up. '' for a viewer not on the board.
 * `standings` are in order, most events first. `monthOnly`: the standings
 * are one month's, so the medals and streaks beside them (which are for
 * all time) say so.
 */
export function standingCard(
  data: Ready,
  standings: Standing[],
  selfId: string,
  {
    among,
    live,
    monthOnly = false,
  }: { among: string; live: boolean; monthOnly?: boolean },
): SafeHtml | '' {
  const at = standings.findIndex((s) => s.memberId === selfId);
  if (at < 0) {
    return '';
  }
  const me = standings[at];
  const streaks = streaksFor(data, selfId);
  const medals = data.medals.filter((m) => m.memberId === selfId);
  const discs = medalDiscs(medals);
  // The nearest host with more events: the one to pass. This walks up and
  // down from the viewer's row, so it counts on `standings` being in order,
  // most events first (as rank() gives them).
  const ahead = standings
    .slice(0, at)
    .reverse()
    .find((s) => s.events > me.events);
  // And the nearest with fewer: where the bar starts.
  const behind = standings.slice(at + 1).find((s) => s.events < me.events);
  const tied = standings.filter((s) => s.place === me.place).length - 1;
  const need = ahead ? ahead.events - me.events + 1 : 0;
  const aheadName = ahead ? data.names.get(ahead.memberId) : undefined;
  const lines: (SafeHtml | string)[] = [];
  if (live && ahead) {
    lines.push(
      html`${plural(need, 'more event')} to pass
      ${aheadName ? memberText(aheadName) : 'the host'} in
      ${ordinal(ahead.place)}`,
    );
  } else if (live && tied === 0) {
    lines.push('You are in the lead');
  }
  if (tied > 0) {
    lines.push(
      ahead
        ? `Tied with ${plural(tied, 'other')}`
        : `Tied for the lead with ${plural(tied, 'other host')}`,
    );
  }
  // Medals that could not be read are not "no medals yet": say nothing.
  let medalPart: SafeHtml | '' = '';
  if (!data.medalsUnavailable) {
    medalPart =
      discs.length === 0
        ? html`<span>no medals yet</span>`
        : html`<span class="marks" aria-hidden="true">${discs}</span
            ><span class="sr-only">${medalWords(medals)}</span>`;
  }
  // As in the rows (Hai's call, D58 A): a mark only for a streak running
  // now, the best in words, and grey words when none is running.
  const runWords = runningStreakWords(streaks);
  const bestWords = bestStreakWords(streaks);
  const runPart =
    runWords === undefined
      ? html`<span class="muted">No streak running</span>`
      : html`<span class="marks" aria-hidden="true"
            >${runningStreakMarks(streaks, { unit: true })}</span
          ><span class="sr-only">${runWords}, running now. </span>`;
  // Never hosted two days or weeks in a row: nothing to say at all.
  const never = streaks.daily.best === 0 && streaks.weekly.best === 0;
  const streakPart = never
    ? ''
    : html`${runPart}<span class="muted">Best: ${bestWords}</span>`;
  const floor = behind ? behind.events : 0;
  return html`<section class="standing" aria-label="Your standing">
    <p class="standing-top">
      <strong>You ${live ? 'are' : 'were'} ${ordinal(me.place)}</strong>
      <span class="muted">of ${plural(standings.length, 'host')}${among}</span>
    </p>
    <p class="standing-stats">
      <span><b>${me.events}</b> ${me.events === 1 ? 'event' : 'events'}</span>
      ${
        monthOnly && (medalPart !== '' || streakPart !== '')
          ? html`<span class="muted">All-time:</span>`
          : ''
      }
      ${medalPart}${streakPart}
    </p>
    ${
      // Decoration on purpose (hidden from screen readers): the sentence
      // under it carries the meaning. It runs from the host below's count
      // to the count that passes the host above, so it shows how far along
      // this one step they are, not their share of all events.
      live && ahead
        ? html`<progress
            class="standing-bar"
            max="${me.events + need - floor}"
            value="${me.events - floor}"
            aria-hidden="true"
          ></progress>`
        : ''
    }
    ${
      lines.length === 0
        ? ''
        : html`<p class="standing-next muted">
            ${lines.map((line, n) => html`${n === 0 ? '' : ' · '}${line}`)}
          </p>`
    }
  </section>`;
}

/**
 * A phone row's last cell: the button that opens its details (medals and
 * streaks). Hidden on a computer and without scripting, where every cell
 * shows anyway.
 */
function moreCell(data: Ready, memberId: string): SafeHtml {
  const name = data.names.get(memberId);
  // The button's name, as a label and not hidden text: shorter in the page.
  const said = `Medals and streaks for ${name ?? 'this host'}`;
  // prettier-ignore
  return html`<td class="c-more"><button type="button" class="row-more" aria-expanded="false" aria-label="${said}"></button></td>`;
}

export { monthRows } from '../../lib/leaderboard/monthRows.js';

function monthStatus(data: Ready, month: string, current: string): SafeHtml {
  if (data.awarded.has(month)) {
    return html`<p>
      Final standings. Medals went to the top three places when the month
      closed, and are kept.
    </p>`;
  }
  if (data.medalsUnavailable) {
    return html`<p>Standings for ${monthName(month)}.</p>`;
  }
  if (month === current) {
    return html`<p>
      Standings so far. Medals go to the top three places once the month is
      over.
    </p>`;
  }
  return data.awardFailed
    ? html`<p>
        The month is over, but its medals could not be awarded just now. The
        leaderboard tries again in a few minutes.
      </p>`
    : html`<p>
        The month is over. Its medals are awarded once a complete update from
        Meetup at least two days after the month ended is in.
      </p>`;
}

function monthBody(
  data: Ready,
  month: string,
  first: string,
  selfId: string,
): SafeHtml {
  const current = data.today.slice(0, 7);
  const awarded = data.awarded.has(month);
  const rows = monthRows(data, month).map((row) => {
    const hostStreaks = streaksFor(data, row.memberId);
    // This month's medal, when it has been awarded.
    const medal = row.medal ? [medalDisc(row.medal)] : [];
    // Only an awarded month says the medal in a phone's opened row; a host
    // without one keeps an empty cell (no bare "Medal" line there).
    let medalTd: SafeHtml | '' = '';
    if (awarded) {
      medalTd = row.medal
        ? DETAIL_CELL.Medal(MEDAL_NAME[row.medal])
        : html`<td class="c-detail" data-label="Medal"></td>`;
    }
    // prettier-ignore
    const place = html`<td class="c-place" data-label="Place">${row.place}</td>`;
    // prettier-ignore
    const events = html`<td class="c-events" data-label="Events">${row.events}</td>`;
    const host = hostCell(
      data,
      row.memberId,
      selfId,
      medal,
      row.medal ? `${MEDAL_NAME[row.medal]} medal` : '',
      hostStreaks,
    );
    const { wide, opened } = streakCells(data, row.memberId, hostStreaks);
    const more = moreCell(data, row.memberId);
    // The streaks sit before the count on a computer; a phone's opened row
    // lists the rest in order: medal, running now, best ever.
    const cells = html`${place}${host}${wide}${events}${medalTd}${opened}${more}`;
    // prettier-ignore
    return row.memberId === selfId ? html`<tr class="you-row">${cells}</tr>
` : html`<tr>${cells}</tr>
`;
  });
  return html`<div class="card">
    ${HEADING} ${viewNav('month', month)} ${monthNav(month, first, current)}
    ${namesNote(
      data.names,
      monthRows(data, month).map((r) => r.memberId),
    )}
    ${medalsNote(data)} ${monthStatus(data, month, current)}
    ${standingCard(data, monthRows(data, month), selfId, {
      among: month === current ? ' this month' : ` in ${monthName(month)}`,
      live: month === current,
      monthOnly: true,
    })}
    ${
      rows.length === 0
        ? html`<p class="muted">
            No hosted events in ${monthName(month)} yet.
          </p>`
        : html`<table class="stack leaderboard">
            <caption class="sr-only">
              Hosts in ${monthName(month)}, most events first
            </caption>
            <thead>
              <tr>
                <th scope="col">Place</th>
                <th scope="col" class="c-host">Host</th>
                <th scope="col">Streaks running now</th>
                <th scope="col" class="c-events">Events</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>`
    }
    ${marksLegend()} ${updatedLine(data)}
  </div>`;
}

/** Hai's short list (2026-11-18): the top 10 for a viewer placed there… */
export const SHORT_LIST_TOP_PLACES = 10;
/** …otherwise the first 5 rows, a gap, and 3 rows either side of the viewer. */
export const SHORT_LIST_HEAD_ROWS = 5;
export const SHORT_LIST_NEIGHBOURS = 3;
/** On a phone (Hai): the top 5 for a viewer placed there, else 1 either side. */
export const PHONE_SHORT_LIST_TOP_PLACES = 5;
export const PHONE_SHORT_LIST_NEIGHBOURS = 1;

export interface ShortListGap {
  /** Rows skipped. */
  count: number;
  /**
   * The first place among them that no shown row above already has;
   * undefined when every skipped row is tied with the row above.
   */
  from?: number;
  /** The last skipped row's place. */
  to: number;
}

/**
 * What follows one width's last shown row: rows tied past its row cap
 * ("and N more tied at Xth"), then every other host ("and N more hosts").
 */
export interface ShortListMore {
  tied?: { count: number; place: number };
  /** Hosts after the list that are not tied into it. */
  rest: number;
}

/**
 * One rendered row of the lifetime table. A row carries which widths show
 * it; a gap or a "more tied" line carries its text for each width it
 * appears on (a gap can be phone-only, or differ between the widths).
 */
export type ShortListItem =
  | {
      kind: 'row';
      standing: Standing;
      you: boolean;
      desktop: boolean;
      phone: boolean;
    }
  | { kind: 'gap'; desktop?: ShortListGap; phone?: ShortListGap }
  | { kind: 'more'; desktop?: ShortListMore; phone?: ShortListMore };

/** At most this many rows of a top-places list (as the award boards)… */
export const SHORT_LIST_MAX_ROWS = AWARD_MAX_ROWS;
/** …and on a phone, where 25 is far too long. */
export const PHONE_SHORT_LIST_MAX_ROWS = 10;

/**
 * The row indices one width keeps, and where its top-places list ends
 * (for "and N more tied" when the cap cut it).
 */
function keptRows(
  standings: Standing[],
  youAt: number,
  topPlaces: number,
  neighbours: number,
  maxRows: number,
): { keep: Set<number>; end: number } {
  const keep = new Set<number>();
  if (youAt < 0 || standings[youAt].place <= topPlaces) {
    // Every row placed `topPlaces` or better, at most `maxRows` of them
    // (rows past the cap are all tied with the last kept one), and always
    // the viewer's own row.
    let end = -1;
    standings.forEach((s, i) => {
      if (s.place <= topPlaces) {
        end = i;
        if (i < maxRows) {
          keep.add(i);
        }
      }
    });
    if (youAt >= 0) {
      keep.add(youAt);
    }
    return { keep, end };
  }
  const head = Math.min(SHORT_LIST_HEAD_ROWS, standings.length);
  for (let i = 0; i < head; i += 1) {
    keep.add(i);
  }
  const last = Math.min(standings.length - 1, youAt + neighbours);
  for (let i = Math.max(0, youAt - neighbours); i <= last; i += 1) {
    keep.add(i);
  }
  return { keep, end: last };
}

/**
 * Which lifetime rows to show. Desktop (Hai: "the first 5, and then three
 * dots …, and then the 3 people before you and 3 people after you with your
 * current rank. If you're in the top 10, then just simply show the top
 * 10."): a viewer placed 10th or better, or not on the board, sees every
 * row placed 10th or better (at most 25, then "and N more tied", the viewer
 * always shown); anyone else rows 1 to 5 and 3 either side of them. Phone
 * (Hai: "just show one before and after, and only show top five if you are
 * in the top five"): the same with 5th, at most 10 rows, and 1 either side.
 * Windows go by row order in the ranked list; places stay the true
 * competition places; runs that touch merge, and each skipped run is one
 * gap per width. Hosts after a width's last row get a closing line. `full`
 * shows every row on both widths.
 */
export function shortList(
  standings: Standing[],
  selfId: string,
  full = false,
): ShortListItem[] {
  const youAt = standings.findIndex((s) => s.memberId === selfId);
  const all = {
    keep: new Set(standings.map((_s, i) => i)),
    end: standings.length - 1,
  };
  const desktop = full
    ? all
    : keptRows(
        standings,
        youAt,
        SHORT_LIST_TOP_PLACES,
        SHORT_LIST_NEIGHBOURS,
        SHORT_LIST_MAX_ROWS,
      );
  const phone = full
    ? all
    : keptRows(
        standings,
        youAt,
        PHONE_SHORT_LIST_TOP_PLACES,
        PHONE_SHORT_LIST_NEIGHBOURS,
        PHONE_SHORT_LIST_MAX_ROWS,
      );
  function gapBefore(
    keep: Set<number>,
    i: number,
    previous: number,
  ): ShortListGap | undefined {
    if (!keep.has(i) || previous < 0 || i <= previous + 1) {
      return undefined;
    }
    // A skipped row tied with the row above is not a new place: the range
    // starts at the first skipped place the rows above do not show.
    const shownPlace = standings[previous].place;
    let from: number | undefined;
    for (let k = previous + 1; k < i && from === undefined; k += 1) {
      if (standings[k].place > shownPlace) {
        from = standings[k].place;
      }
    }
    return {
      count: i - previous - 1,
      ...(from === undefined ? {} : { from }),
      to: standings[i - 1].place,
    };
  }
  function moreAfter(
    width: { keep: Set<number>; end: number },
    last: number,
  ): ShortListMore | undefined {
    // `end` is never before the last kept row: the viewer, when kept past
    // the cap, is placed within the list.
    const end = Math.max(width.end, last);
    const rest = standings.length - 1 - end;
    if (end === last && rest === 0) {
      return undefined;
    }
    return {
      ...(end > last
        ? { tied: { count: end - last, place: standings[end].place } }
        : {}),
      rest,
    };
  }
  const items: ShortListItem[] = [];
  let lastDesktop = -1;
  let lastPhone = -1;
  [...new Set([...desktop.keep, ...phone.keep])]
    .sort((a, b) => a - b)
    .forEach((i) => {
      const desktopGap = gapBefore(desktop.keep, i, lastDesktop);
      const phoneGap = gapBefore(phone.keep, i, lastPhone);
      if (desktopGap || phoneGap) {
        items.push({
          kind: 'gap',
          ...(desktopGap ? { desktop: desktopGap } : {}),
          ...(phoneGap ? { phone: phoneGap } : {}),
        });
      }
      items.push({
        kind: 'row',
        standing: standings[i],
        you: i === youAt,
        desktop: desktop.keep.has(i),
        phone: phone.keep.has(i),
      });
      if (desktop.keep.has(i)) {
        lastDesktop = i;
      }
      if (phone.keep.has(i)) {
        lastPhone = i;
      }
    });
  const desktopMore = moreAfter(desktop, lastDesktop);
  const phoneMore = moreAfter(phone, lastPhone);
  if (desktopMore || phoneMore) {
    items.push({
      kind: 'more',
      ...(desktopMore ? { desktop: desktopMore } : {}),
      ...(phoneMore ? { phone: phoneMore } : {}),
    });
  }
  return items;
}

function gapText(gap: ShortListGap): string {
  const hosts = `${plural(gap.count, 'host')} not shown`;
  if (gap.from === undefined) {
    return hosts;
  }
  return gap.from === gap.to
    ? `${hosts} (place ${gap.from})`
    : `${hosts} (places ${gap.from} to ${gap.to})`;
}

function moreText(more: ShortListMore): string {
  const others = `${plural(more.rest, 'more host')}`;
  if (!more.tied) {
    return `and ${others}`;
  }
  const tied = `and ${more.tied.count} more tied at ${ordinal(more.tied.place)}`;
  return more.rest > 0 ? `${tied}, then ${others}` : tied;
}

/** Which widths show a row: a class only when one width hides it. */
function widthClass(desktop: boolean, phone: boolean): string {
  if (desktop && !phone) {
    return 'desktop-only';
  }
  return phone && !desktop ? 'phone-only' : '';
}

function gapRow(text: string, cls: string): SafeHtml {
  return html`<tr class="${`gap-row ${cls}`.trim()}">
    <td colspan="4" class="gap-cell">
      <span aria-hidden="true">⋯</span> ${text}
    </td>
  </tr>`;
}

/**
 * A gap or "more" line: one row when both widths read the same, otherwise
 * one per width, the other hidden (display:none, so it is not read out).
 */
function widthRows(desktop?: string, phone?: string): SafeHtml {
  if (desktop !== undefined && desktop === phone) {
    return gapRow(desktop, '');
  }
  return html`${desktop === undefined ? '' : gapRow(desktop, 'desktop-only')}${
    phone === undefined ? '' : gapRow(phone, 'phone-only')
  }`;
}

/** The lifetime table's three parts: the intro line, the table, the link. */
function lifetimeParts(
  data: Ready,
  selfId: string,
  full: boolean,
  from?: number,
): {
  intro: SafeHtml;
  standing: SafeHtml | '';
  table: SafeHtml;
  toggle: SafeHtml | '';
} {
  const nameOf = (id: string) => data.names.get(id) ?? '';
  const counts = new Map(
    [...data.byHost].map(([id, events]) => [id, events.length]),
  );
  const standings = rank(counts, nameOf);
  // One batch for the fold: these hosts, in order, on every width.
  const items: ShortListItem[] =
    from === undefined
      ? shortList(standings, selfId, full)
      : standings.slice(from, from + HOSTS_BATCH).map((standing) => ({
          kind: 'row',
          standing,
          you: standing.memberId === selfId,
          desktop: true,
          phone: true,
        }));
  const medalsByHost = new Map<string, Medal[]>();
  data.medals.forEach((m) => {
    medalsByHost.set(m.memberId, [...(medalsByHost.get(m.memberId) ?? []), m]);
  });
  const rows = items.map((item) => {
    if (item.kind === 'gap') {
      return widthRows(
        item.desktop && gapText(item.desktop),
        item.phone && gapText(item.phone),
      );
    }
    if (item.kind === 'more') {
      return widthRows(
        item.desktop && moreText(item.desktop),
        item.phone && moreText(item.phone),
      );
    }
    const s = item.standing;
    const hostStreaks = streaksFor(data, s.memberId);
    const medals = medalsByHost.get(s.memberId) ?? [];
    const discs = medalDiscs(medals);
    // prettier-ignore
    const place = html`<td class="c-place" data-label="Place">${s.place}</td>`;
    // prettier-ignore
    const events = html`<td class="c-events" data-label="Events">${s.events}</td>`;
    const host = hostCell(
      data,
      s.memberId,
      selfId,
      discs,
      medalWords(medals),
      hostStreaks,
    );
    const medalCell = DETAIL_CELL.Medals(medalWords(medals));
    const { wide, opened } = streakCells(data, s.memberId, hostStreaks);
    const more = moreCell(data, s.memberId);
    const cells = html`${place}${host}${wide}${events}${medalCell}${opened}${more}`;
    const cls = [
      item.you ? 'you-row' : '',
      widthClass(item.desktop, item.phone),
    ]
      .filter(Boolean)
      .join(' ');
    // prettier-ignore
    // A batch row says whose it is: the script never shows a host twice.
    if (from !== undefined) {
      // prettier-ignore
      return cls === '' ? html`<tr data-host="${s.memberId}">${cells}</tr>
` : html`<tr class="${cls}" data-host="${s.memberId}">${cells}</tr>
`;
    }
    // prettier-ignore
    return cls === '' ? html`<tr>${cells}</tr>
` : html`<tr class="${cls}">${cells}</tr>
`;
  });
  // Whether the short list leaves anyone out on either width: only then are
  // the links between the two views worth showing.
  const shortItems = full ? shortList(standings, selfId) : items;
  const shortRows = shortItems.filter(
    (i): i is Extract<ShortListItem, { kind: 'row' }> => i.kind === 'row',
  );
  const desktopHides =
    shortRows.filter((i) => i.desktop).length < standings.length;
  const phoneHides = shortRows.filter((i) => i.phone).length < standings.length;
  let toggle: SafeHtml | '' = '';
  if (desktopHides || phoneHides) {
    // Only on the widths whose short list leaves someone out.
    const cls = `table-toggle ${widthClass(desktopHides, phoneHides)}`.trim();
    toggle = full
      ? html`<p class="${cls}">
          <a href="${pageLink(LEADERBOARD_PATH, { view: 'all' })}"
            >Show the short list</a
          >
        </p>`
      : html`<p class="${cls}">
          <a href="${pageLink(LEADERBOARD_PATH, { view: 'all', hosts: 'all' })}"
            >${`Show all ${plural(standings.length, 'host')}`}</a
          >
        </p>`;
  }
  // "All" only when every host is in the table (or on its way, a batch at a
  // time): the short list is the top of it, and an empty board has no one.
  const everyone = from !== undefined || full || !(desktopHides || phoneHides);
  const captionWho =
    standings.length === 0 ? 'Hosts' : everyone ? 'All hosts' : 'Top hosts';
  const head = html`<caption class="sr-only">
      ${captionWho}, most events first
    </caption>
    <thead>
      <tr>
        <th scope="col">Place</th>
        <th scope="col" class="c-host">Host</th>
        <th scope="col">Streaks running now</th>
        <th scope="col" class="c-events">Events</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>`;
  // A batch says how many hosts there are, and how many are out once it
  // is added: the fold's script counts on both.
  const shown = Math.min(standings.length, (from ?? 0) + HOSTS_BATCH);
  // One line: the script knows a batch by this very start.
  // prettier-ignore
  const open = from === undefined
    ? html`<table class="stack leaderboard">`
    : html`<table class="stack leaderboard" data-total="${standings.length}" data-shown="${shown}">`;
  const table = html`${open}${head}</table>`;
  return {
    intro: html`<p>
      Every host, by events hosted since the group began.
      ${`${plural(standings.length, 'host')}, ${plural(data.events.length, 'event')}.`}
    </p>`,
    standing: standingCard(data, standings, selfId, { among: '', live: true }),
    table,
    toggle,
  };
}

/**
 * The lifetime table: the short list, or every host with `full`, with a
 * link to switch between them. With scripting the link becomes a fold that
 * fetches ALL_HOSTS_PATH when opened (LEADERBOARD_SCRIPT).
 */
export function lifetimeTable(
  data: Ready,
  selfId: string,
  full = false,
): SafeHtml {
  const { intro, standing, table, toggle } = lifetimeParts(data, selfId, full);
  return html`${intro}${standing}${table}${toggle}`;
}

/** How many hosts the "All N hosts" fold gets at a time. */
export const HOSTS_BATCH = 20;

/**
 * Where a batch starts, from the address: nothing is the first batch; else
 * only a whole number of batches, written in digits. undefined for
 * anything else.
 */
export function batchStart(from: unknown): number | undefined {
  if (from === undefined) {
    return 0;
  }
  if (typeof from !== 'string' || !/^(0|[1-9]\d{0,5})$/.test(from)) {
    return undefined;
  }
  const n = Number(from);
  return n % HOSTS_BATCH === 0 ? n : undefined;
}

/**
 * One batch of hosts' rows, alone: what the "All N hosts" fold fetches,
 * first and with each "Show 20 more". undefined past the end of the board.
 */
export function allHostsTable(
  data: Ready,
  selfId: string,
  from = 0,
): SafeHtml | undefined {
  if (from > 0 && from >= data.byHost.size) {
    return undefined;
  }
  return lifetimeParts(data, selfId, true, from).table;
}

/** Where the fold's rows come from; LEADERBOARD_SCRIPT names it too. */
export const ALL_HOSTS_PATH = '/leaderboard/hosts';

/**
 * Runs in the head, before anything is drawn and before the map library
 * loads: a phone lays the rows out as one line each from the first paint,
 * not as cards that jump once the scripts at the end of the page have run.
 * It also makes those rows open, with one listener on the document: the
 * arrow works as soon as it shows, however late the end of the page (and
 * LEADERBOARD_SCRIPT with it) arrives. LEADERBOARD_SCRIPT does both again
 * only where this one has not run.
 */
// prettier-ignore
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const LEADERBOARD_READY_SCRIPT = staticRaw`(function(){document.documentElement.classList.add('lb-js');if(window.__lbRows){return;}window.__lbRows=1;document.addEventListener('click',function(e){var t=e.target;if(!t||!t.closest){return;}var tr=t.closest('table.leaderboard tbody tr');if(!tr){return;}var b=tr.querySelector('button.row-more');if(!b||getComputedStyle(b.parentNode).display==='none'){return;}var hit=t.closest('a,button');if(hit&&hit!==b){return;}var open=!tr.classList.contains('open');tr.classList.toggle('open',open);b.setAttribute('aria-expanded',open?'true':'false');});})();`;

/**
 * Two enhancements. A phone row's button (or a tap on the row, links
 * aside) opens its medals and streaks. The "Show all N hosts" link becomes
 * a fold, "All N hosts", that fetches the first HOSTS_BATCH rows the first
 * time it opens and the next batch with each "Show 20 more" (Hai's call,
 * D49 A). While a batch is on its way its rows are grey bars in a row's
 * shape, so nothing jumps. If the first batch fails the fold offers the
 * link it replaced, and opening again retries; if a later one fails the
 * rows stay and the button says "Try again". A reply that is not the table
 * (a sign-in page after the session ended) counts as a failure; where the
 * reply says the host is signed out or not let in, the message says so and
 * has the link to the full list, which leads to signing in. A 400 (the
 * board got shorter than what is out) starts the list over, once a press.
 *
 * The count is of the rows on the page; where the next batch starts is the
 * reply's `data-shown`. The two differ when hosts changed places between
 * batches and a repeat was skipped. The end says "All" only if every row is
 * there and the number of hosts is what it was at the first batch.
 *
 * After a batch, focus is on the "Show 20 more" button, or on the count
 * once the button is gone, and a polite status line says how many are
 * shown. While the list starts over, focus waits on the count; if that
 * fails too, it goes to the link. Focus is always put down without
 * scrolling (Safari gives a pressed button no focus, so a plain focus()
 * would carry the page past the new rows), and never taken from a control
 * outside the fold's footer. Only a list that starts over scrolls: far
 * fewer rows can leave the page below it, so where focus goes is brought
 * into view if it is off screen (or under a phone's bottom bars). What holds the whole fold is not a control:
 * Safari focuses the page's <main> when the button is pressed.
 */
// prettier-ignore
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const LEADERBOARD_SCRIPT = staticRaw`(function(){if(window.__hostLeaderboard){return;}window.__hostLeaderboard=1;document.documentElement.classList.add('lb-js');if(!window.__lbRows){window.__lbRows=1;document.addEventListener('click',function(e){var t=e.target;if(!t||!t.closest){return;}var tr=t.closest('table.leaderboard tbody tr');if(!tr){return;}var b=tr.querySelector('button.row-more');if(!b||getComputedStyle(b.parentNode).display==='none'){return;}var hit=t.closest('a,button');if(hit&&hit!==b){return;}var open=!tr.classList.contains('open');tr.classList.toggle('open',open);b.setAttribute('aria-expanded',open?'true':'false');});}Array.prototype.slice.call(document.querySelectorAll('p.table-toggle a[href$="hosts=all"]')).forEach(function(a){var p=a.parentNode;var B=20;function el(tag,cls,text){var n=document.createElement(tag);if(cls){n.className=cls;}if(text){n.textContent=text;}return n;}var d=el('details',p.className.replace('table-toggle','ui-collapsible all-hosts'));var s=el('summary');s.appendChild(el('span','ui-collapsible-title',a.textContent.replace(/^\\s*Show a/,'A').trim()));var live=el('p','sr-only');live.setAttribute('role','status');live.setAttribute('aria-live','polite');var body=el('div','ui-collapsible-body');d.appendChild(s);d.appendChild(live);d.appendChild(body);var total=parseInt((a.textContent.match(/[0-9]+/)||['0'])[0],10)||0;var state=0;var shown=0;var next=0;var began=0;var busy=false;var table;var tbody;var box;var count;var btn;var err;var W=['a','b','c','d'];function ph(i){var tr=el('tr','ph');tr.setAttribute('aria-hidden','true');var c1=el('td','c-place');c1.appendChild(el('span','ph-bar n'));var c2=el('td','event c-host');var l1=el('span','l1');l1.appendChild(el('span','ph-bar '+W[i%4]));var l2=el('span','marks l2');l2.appendChild(el('span','ph-bar sm '+W[(i+1)%4]));c2.appendChild(l1);c2.appendChild(l2);var c3=el('td','c-st');c3.appendChild(el('span','ph-bar '+W[(i+2)%4]));var best=el('span','best');best.appendChild(el('span','ph-bar sm c'));c3.appendChild(best);var c4=el('td','c-events');c4.appendChild(el('span','ph-bar n'));[c1,c2,c3,c4,el('td','c-more')].forEach(function(c){tr.appendChild(c);});return tr;}function addPh(n){for(var i=0;i<n;i+=1){tbody.appendChild(ph(i));}}function dropPh(){Array.prototype.slice.call(tbody.querySelectorAll('tr.ph')).forEach(function(r){tbody.removeChild(r);});}function num(t,name,or){var n=parseInt(t.getAttribute(name),10);return n>0?n:or;}function put(n,see){var x=document.activeElement;if(x&&!x.contains(d)&&!box.contains(x)){return;}if(n===count){n.setAttribute('tabindex','-1');}n.focus({preventScroll:true});if(see&&d.open){var r=n.getBoundingClientRect();if(r.top<0||r.bottom>window.innerHeight-130){n.scrollIntoView({block:'center',behavior:'instant'});}}}function land(see){put(btn.hidden?count:btn,see);}function toFull(n){var l=el('a','','Open the full list');l.href=a.href;n.appendChild(l);return l;}function foot(){var left=total-next;shown=tbody.querySelectorAll('tr').length;count.textContent=left>0?'Showing '+shown+' of '+total+' hosts':total!==began?'End of the list: '+shown+' hosts shown':shown<total?'End of the list: '+shown+' of '+total+' hosts shown':'All '+shown+' hosts shown';btn.hidden=left<=0;btn.removeAttribute('aria-disabled');btn.textContent='Show '+Math.min(B,left)+' more';live.textContent=count.textContent;}function get(from,ok,bad){var ctl=window.AbortController?new AbortController():null;var timer=setTimeout(function(){if(ctl){ctl.abort();}},10000);fetch('/host/leaderboard/hosts'+(from?'?from='+from:''),{credentials:'same-origin',headers:{Accept:'text/html'},signal:ctl?ctl.signal:undefined}).then(function(r){var type=(r.headers&&r.headers.get('content-type'))||'';if(r.status===400){throw new Error('gone');}if(r.redirected||r.status===401||r.status===403){throw new Error('out');}if(!r.ok||type.toLowerCase().indexOf('text/html')!==0){throw new Error('unavailable');}return r.text();}).then(function(h){if(h.trim().indexOf('\u003ctable class="stack leaderboard"')!==0){throw new Error('unexpected');}var t=document.createElement('template');t.innerHTML=h;var got=t.content.querySelector('table');if(!got||!got.querySelector('tbody tr')){throw new Error('unexpected');}ok(got);}).catch(bad).then(function(){clearTimeout(timer);});}function why(e){return e&&e.message==='out'?' You may be signed out, or your access may have changed.':'';}function fail(e){state=0;live.textContent='The list could not be loaded.'+why(e);body.textContent='';var n=el('p','note attn',live.textContent+' ');body.appendChild(n);return toFull(n);}function first(got){state=2;busy=false;body.replaceChild(got,table);table=got;tbody=got.querySelector('tbody');var n=tbody.querySelectorAll('tr').length;total=num(got,'data-total',n);began=total;next=num(got,'data-shown',n);foot();}function more(){if(busy){return;}busy=true;var n=Math.min(B,total-next);err.hidden=true;addPh(n);btn.setAttribute('aria-disabled','true');btn.textContent='Getting '+n+' more\u2026';live.textContent='Getting '+n+' more hosts\u2026';get(next,function(got){busy=false;dropPh();var have={};Array.prototype.slice.call(tbody.querySelectorAll('tr[data-host]')).forEach(function(r){have[r.getAttribute('data-host')]=1;});var sent=Array.prototype.slice.call(got.querySelectorAll('tbody tr'));var rows=sent.filter(function(r){var id=r.getAttribute('data-host');if(id&&have[id]){return false;}if(id){have[id]=1;}return true;});rows.forEach(function(r){tbody.appendChild(r);});total=num(got,'data-total',total);next=num(got,'data-shown',next+sent.length);foot();live.textContent=rows.length+' more '+(rows.length===1?'host':'hosts')+' shown'+(next<total?', '+shown+' of '+total:count.textContent.indexOf('All ')?'. '+count.textContent:', all '+shown+' hosts shown');land();},function(e){if(e&&e.message==='gone'){dropPh();btn.hidden=true;tbody.textContent='';addPh(B);count.textContent='Getting the list again\u2026';live.textContent='The list changed. Getting it again\u2026';put(count,true);get(0,function(got){first(got);land(true);},function(e){put(fail(e),true);});return;}busy=false;dropPh();err.textContent='Could not get more hosts.'+why(e);live.textContent=err.textContent;if(why(e)){err.appendChild(document.createTextNode(' '));toFull(err);}err.hidden=false;btn.removeAttribute('aria-disabled');btn.textContent='Try again';});}d.addEventListener('toggle',function(){if(!d.open||state){return;}state=1;body.textContent='';table=el('table','stack leaderboard');var head=el('thead');var hr=el('tr');[['','Place'],['c-host','Host'],['','Streaks running now'],['c-events','Events']].forEach(function(h){var th=el('th',h[0],h[1]);th.setAttribute('scope','col');hr.appendChild(th);});head.appendChild(hr);tbody=el('tbody');table.appendChild(head);table.appendChild(tbody);body.appendChild(table);addPh(total>0?Math.min(B,total):B);box=el('div','more-hosts');err=el('p','more-err','Could not get more hosts.');err.hidden=true;count=el('p','more-count',total>B?'Getting the first '+B+' of '+total+' hosts\u2026':'Getting the list\u2026');btn=el('button','','');btn.type='button';btn.hidden=true;btn.addEventListener('click',more);box.appendChild(err);box.appendChild(count);box.appendChild(btn);body.appendChild(box);live.textContent=count.textContent;get(0,first,fail);});p.parentNode.replaceChild(d,p);});})();`;

function hallOfFameBody(
  data: Ready,
  selfId: string,
  allHosts: boolean,
): SafeHtml {
  const nameOfHost = (id: string) => nameCell(data, id, selfId);
  return html`<div class="card">
      ${HEADING} ${viewNav('all', data.today.slice(0, 7))}
      ${namesNote(data.names, [
        ...data.byHost.keys(),
        ...data.medals.map((m) => m.memberId),
      ])}
      ${medalsNote(data)} ${lifetimeTable(data, selfId, allHosts)}
      ${marksLegend({ trophy: true })} ${updatedLine(data)}
    </div>
    ${awardsSection(data, nameOfHost)}
    <div class="card">
      <h2>Where we've hosted</h2>
      ${hostMap(
        eventPlaces(data.events, HALL_OF_FAME_PLACE_RULE),
        'the group has',
      )}
    </div>
    ${archiveSection(data, nameOfHost)}`;
}

const notReadyBody = html`<div class="card">
  ${HEADING}
  <p>
    The leaderboard is still being built from the group's event history. Please
    check back in a few hours.
  </p>
</div>`;

const unavailableBody = html`<div class="card">
  <h1>Unavailable</h1>
  <p>
    The leaderboard cannot be loaded right now. Please try again in a minute.
  </p>
</div>`;

export function registerLeaderboardPage(
  router: express.Router,
  deps: LeaderboardDeps & { profiles?: HostProfileDeps },
): void {
  // One loader: its cache and award back-off are shared by every request,
  // the profiles' included.
  const loader = createLeaderboardLoader(deps);
  registerMapAssets(router);
  if (deps.profiles) {
    registerHostProfile(router, () => loader.load(), deps.profiles);
  }
  router.get('/leaderboard', (async (req, res) => {
    const { session } = hostLocals(res);
    // Members never reach here: the router keeps them to MEMBER_PATHS.
    let data: LeaderboardData;
    try {
      data = await loader.load();
    } catch (error: unknown) {
      logger.warn(
        `Leaderboard read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      hostPage(res, {
        title: 'Unavailable',
        current: 'leaderboard',
        status: 503,
        body: unavailableBody,
      });
      return;
    }
    if (!data.ready) {
      hostPage(res, {
        title: 'Leaderboard',
        current: 'leaderboard',
        body: notReadyBody,
      });
      return;
    }
    const current = data.today.slice(0, 7);
    const first = data.firstMonth ?? current;
    if (req.query.view === 'all') {
      hostPage(res, {
        title: 'Hall of fame',
        current: 'leaderboard',
        body: hallOfFameBody(data, session.userId, req.query.hosts === 'all'),
        headScript: LEADERBOARD_READY_SCRIPT,
        ...MAP_PAGE,
        script: [MAP_PAGE.script, LEADERBOARD_SCRIPT],
      });
      return;
    }
    hostPage(res, {
      title: 'Leaderboard',
      current: 'leaderboard',
      body: monthBody(
        data,
        leaderboardMonth(req.query.month, first, current),
        first,
        session.userId,
      ),
      headScript: LEADERBOARD_READY_SCRIPT,
      script: LEADERBOARD_SCRIPT,
    });
  }) as RequestHandler);
  // The rows alone, for the fold. Any failure is a plain 503: the script
  // then offers the full page's link.
  router.get(ALL_HOSTS_PATH, (async (req, res) => {
    const { session } = hostLocals(res);
    // Checked before anything is read: an address the script never sends.
    const from = batchStart(req.query.from);
    if (from === undefined) {
      res.status(400).type('text/plain').send('Bad request');
      return;
    }
    let data: LeaderboardData;
    try {
      data = await loader.load();
    } catch (error: unknown) {
      logger.warn(
        `Leaderboard read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      res.status(503).type('text/plain').send('Unavailable');
      return;
    }
    if (!data.ready) {
      res.status(503).type('text/plain').send('Unavailable');
      return;
    }
    const table = allHostsTable(data, session.userId, from);
    if (table === undefined) {
      res.status(400).type('text/plain').send('Bad request');
      return;
    }
    res.type('html').send(table.value);
  }) as RequestHandler);
}
