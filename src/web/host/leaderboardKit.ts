/**
 * Pieces shared by the Leaderboard and host profile pages: the drawn medal,
 * flame and gem marks (decoration: the words beside or behind them carry the
 * meaning), streaks in words, the "updated" line and paths.
 */
import dayjs from 'dayjs';

import {
  HostStreaks,
  Medal,
  MedalPlace,
} from '../../lib/leaderboard/standings.js';
import { tz } from '../../util/timezone.js';
import { SafeHtml, SafeUrl, html, localUrl } from '../html.js';
import { HOST_BASE } from './hostSession.js';

export const LEADERBOARD_PATH = `${HOST_BASE}/leaderboard`;

export const MEDAL_ICON: Record<MedalPlace, string> = {
  1: '🥇',
  2: '🥈',
  3: '🥉',
};
export const MEDAL_NAME: Record<MedalPlace, string> = {
  1: 'Gold',
  2: 'Silver',
  3: 'Bronze',
};

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export const monthName = (month: string) =>
  dayjs(`${month}-01`).format('MMMM YYYY');

/** An emoji with its words for screen readers and on hover. */
export function emoji(icon: string, label: string): SafeHtml {
  return html`<span role="img" aria-label="${label}" title="${label}"
    >${icon}</span
  >`;
}

export function medalBadge(place: MedalPlace, month?: string): SafeHtml {
  const label = month
    ? `${MEDAL_NAME[place]} medal, ${monthName(month)}`
    : `${MEDAL_NAME[place]} medal`;
  return emoji(MEDAL_ICON[place], label);
}

/** Icons per Hai: weekly is the prestige streak (💎), daily is being on fire (🔥). */
export const WEEKLY_STREAK_ICON = '💎';
export const DAILY_STREAK_ICON = '🔥';

const MEDAL_CLASS: Record<MedalPlace, string> = { 1: 'g', 2: 's', 3: 'b' };

/*
 * The marks are small on purpose, in bytes too: a board of 64 hosts draws
 * some 500 of them and the app sends its pages uncompressed. So a mark is
 * one short element, its letter or picture comes from the stylesheet or the
 * one sprite on the page (marksLegend), and what it means is said once, in
 * words, beside each group (never on each mark). Every group of marks is
 * hidden from screen readers by whoever places it, with those words next
 * to it.
 */

/**
 * A medal as a small disc, then how many when `count` is given. The
 * stylesheet draws its letter (G, S, B), so colour is never the only clue.
 * Styled only inside a `.marks` group, like the streak marks.
 */
export function medalDisc(place: MedalPlace, count?: number): SafeHtml {
  // prettier-ignore
  return html`<b class="${MEDAL_CLASS[place]}">${count ?? ''}</b>`;
}

/** How many of each medal: gold, silver, bronze. */
export function medalCounts(medals: Medal[]): Record<MedalPlace, number> {
  const counts: Record<MedalPlace, number> = { 1: 0, 2: 0, 3: 0 };
  medals.forEach((m) => {
    counts[m.place] += 1;
  });
  return counts;
}

/** A disc and a count per kind of medal held; nothing for a kind at zero. */
export function medalDiscs(medals: Medal[]): SafeHtml[] {
  const counts = medalCounts(medals);
  return ([1, 2, 3] as const)
    .filter((place) => counts[place] > 0)
    .map((place) => medalDisc(place, counts[place]));
}

/** "2 gold, 0 silver, 1 bronze": the medals in words. */
export function medalWords(medals: Medal[]): string {
  const counts = medalCounts(medals);
  return medals.length === 0
    ? 'None yet'
    : `${counts[1]} gold, ${counts[2]} silver, ${counts[3]} bronze`;
}

// Each carries its size: without the stylesheet an svg is 300 by 150.
// prettier-ignore
const flame = (text: string | number): SafeHtml =>
  html`<i><svg width="14" height="14"><use href="#fl"/></svg>${text}</i>`;
// prettier-ignore
const gem = (text: string | number): SafeHtml =>
  html`<i><svg width="14" height="14"><use href="#gm"/></svg>${text}</i>`;

/**
 * The best streaks as small marks: a flame and the most days in a row, a
 * gem and the most weeks in a row. A streak never had is left out. `unit`
 * follows the number with its word ("12 days"), and `after` with one more
 * ("12 days best").
 */
export function bestStreakMarks(
  streaks: HostStreaks,
  { unit = false, after = '' }: { unit?: boolean; after?: string } = {},
): SafeHtml[] {
  const text = (n: number, one: string) =>
    `${unit ? plural(n, one) : String(n)}${after}`;
  return [
    ...(streaks.daily.best > 0 ? [flame(text(streaks.daily.best, 'day'))] : []),
    ...(streaks.weekly.best > 0
      ? [gem(text(streaks.weekly.best, 'week'))]
      : []),
  ];
}

/**
 * The streaks running now as small marks: a flame and the days in a row, a
 * gem and the weeks in a row. One not running is left out. `unit` follows
 * the number with its word ("12 days").
 */
export function runningStreakMarks(
  streaks: HostStreaks,
  { unit = false }: { unit?: boolean } = {},
): SafeHtml[] {
  const text = (n: number, one: string): string => {
    return unit ? plural(n, one) : String(n);
  };
  const { daily, weekly } = streaks;
  return [
    ...(daily.current > 0 ? [flame(text(daily.current, 'day'))] : []),
    ...(weekly.current > 0 ? [gem(text(weekly.current, 'week'))] : []),
  ];
}

/** "2 days, 32 weeks in a row": the streaks running now; undefined with none. */
export function runningStreakWords(streaks: HostStreaks): string | undefined {
  const parts = [
    ...(streaks.daily.current > 0
      ? [plural(streaks.daily.current, 'day')]
      : []),
    ...(streaks.weekly.current > 0
      ? [plural(streaks.weekly.current, 'week')]
      : []),
  ];
  return parts.length === 0 ? undefined : `${parts.join(', ')} in a row`;
}

/** "5 days in a row, 6 weeks in a row": the best streaks in words. */
export function bestStreakWords(streaks: HostStreaks): string {
  const parts = [
    ...(streaks.daily.best > 0
      ? [`${plural(streaks.daily.best, 'day')} in a row`]
      : []),
    ...(streaks.weekly.best > 0
      ? [`${plural(streaks.weekly.best, 'week')} in a row`]
      : []),
  ];
  return parts.length === 0 ? 'None yet' : parts.join(', ');
}

/** The streak a host is on now, weeks first; undefined with none running. */
export function runningStreak(streaks: HostStreaks): string | undefined {
  const parts = [
    ...(streaks.weekly.current > 0
      ? [plural(streaks.weekly.current, 'week')]
      : []),
    ...(streaks.daily.current > 0
      ? [plural(streaks.daily.current, 'day')]
      : []),
  ];
  return parts.length === 0 ? undefined : `${parts.join(', ')} running`;
}

/**
 * The two streak pictures, once per page: every flame and gem on the page
 * is a reference to these. The line and fill are on the drawings, so they
 * are still line drawings without the stylesheet.
 */
const MARKS_SPRITE = html`<svg
  class="marks-sprite"
  width="0"
  height="0"
  aria-hidden="true"
  focusable="false"
>
  <symbol id="fl" viewBox="0 0 24 24">
    <path
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      d="M12 3.5c.5 3.5 4.5 5 4.5 9.5a4.5 4.5 0 0 1-9 0c0-1.8.8-3 1.8-4 .2 1.5 1 2.3 1.7 2.5-.3-3 .2-5.5 1-8z"
    />
  </symbol>
  <symbol id="gm" viewBox="0 0 24 24">
    <path
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      d="M6.5 4.5h11l3.5 5-9 10.5-9-10.5zM3 9.5h18M9.5 4.5 8 9.5l4 10.5 4-10.5-1.5-5"
    />
  </symbol>
</svg>`;

/**
 * What the marks mean, and how a streak is counted. It also holds the
 * page's one sprite, so every page with marks must show it.
 */
export function marksLegend(): SafeHtml {
  return html`${MARKS_SPRITE}
    <p class="marks-legend">
      <span
        ><span class="marks" aria-hidden="true">${medalDisc(1)}</span>
        gold</span
      >
      <span
        ><span class="marks" aria-hidden="true">${medalDisc(2)}</span>
        silver</span
      >
      <span
        ><span class="marks" aria-hidden="true">${medalDisc(3)}</span>
        bronze</span
      >
      <span
        ><span class="marks" aria-hidden="true">${flame('')}</span> days in a
        row, running now</span
      >
      <span
        ><span class="marks" aria-hidden="true">${gem('')}</span> weeks in a
        row, running now</span
      >
    </p>
    <p class="muted">
      A medal goes to each of a month's top three places. A streak counts days
      or weeks (Monday to Sunday) in a row with a hosted event, and keeps going
      until a whole day or week passes without one.
    </p>`;
}

export function updatedLine(data: { updatedAt: Date | undefined }): SafeHtml {
  return data.updatedAt
    ? html`<p class="muted">
        From Meetup as of ${tz(dayjs(data.updatedAt)).format('MMM D, h:mm A')}
        (updated about once a day). Cancelled events and Open Houses do not
        count, and every co-host of an event gets the event.
      </p>`
    : html``;
}

/** A host's profile page; only for an all-digit Meetup id. */
export function profileUrl(memberId: string): SafeUrl | undefined {
  return /^[0-9]{1,20}$/.test(memberId)
    ? localUrl(`${HOST_BASE}/hosts/${memberId}`)
    : undefined;
}

/**
 * Host names come from the snapshot's listing (meetup_host_names), written
 * by every run's listing; before the first one after deploy there are
 * none, and a new host's arrives with the next. Shown whenever any host the
 * page names has none yet; true whether some or all are missing.
 */
export function namesNote(
  names: Map<string, string>,
  memberIds: Iterable<string>,
): SafeHtml | '' {
  for (const id of memberIds) {
    if (!names.has(id)) {
      return html`<p class="note info">
        Missing host names appear after the next daily update from Meetup.
      </p>`;
    }
  }
  return '';
}
