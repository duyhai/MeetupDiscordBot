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
import { MarkName, marksSprite, namedMark, smallMark } from '../ui/marks.js';
import { HOST_BASE } from './hostSession.js';

export const LEADERBOARD_PATH = `${HOST_BASE}/leaderboard`;

const MEDAL_MARK: Record<MedalPlace, MarkName> = {
  1: 'gold',
  2: 'silver',
  3: 'bronze',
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

export function medalBadge(place: MedalPlace, month?: string): SafeHtml {
  const label = month
    ? `${MEDAL_NAME[place]} medal, ${monthName(month)}`
    : `${MEDAL_NAME[place]} medal`;
  return namedMark(MEDAL_MARK[place], label);
}

/*
 * The marks are small on purpose, in bytes too: a board of 64 hosts draws
 * some 500 of them and the app sends its pages uncompressed. So a mark is
 * one short element, its picture comes from the one sprite on the page
 * (ui/marks.ts, placed by marksLegend), and what it means is said once, in
 * words, beside each group (never on each mark). Per Hai: weekly is the
 * prestige streak (gem), daily is being on fire (flame). Every group of marks is
 * hidden from screen readers by whoever places it, with those words next
 * to it.
 */

/**
 * A medal, then how many when `count` is given. The drawing carries its
 * place (1, 2, 3), so colour is never the only clue.
 * Styled only inside a `.marks` group, like the streak marks.
 */
export function medalDisc(place: MedalPlace, count?: number): SafeHtml {
  // prettier-ignore
  return html`<b>${smallMark(MEDAL_MARK[place])}${count ?? ''}</b>`;
}

/** How many of each medal: gold, silver, bronze. */
export function medalCounts(medals: Medal[]): Record<MedalPlace, number> {
  const counts: Record<MedalPlace, number> = { 1: 0, 2: 0, 3: 0 };
  medals.forEach((m) => {
    counts[m.place] += 1;
  });
  return counts;
}

/** A medal and a count per kind of medal held; nothing for a kind at zero. */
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

// prettier-ignore
const flame = (text: string | number): SafeHtml =>
  html`<i>${smallMark('flame')}${text}</i>`;
// prettier-ignore
const gem = (text: string | number): SafeHtml =>
  html`<i>${smallMark('gem')}${text}</i>`;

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

/**
 * What the marks mean, and how a streak is counted. It also holds the
 * page's one sprite, so every page with these marks must show it.
 * `trophy`: the page has award boards.
 */
export function marksLegend({ trophy = false } = {}): SafeHtml {
  return html`${marksSprite({ trophy })}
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
