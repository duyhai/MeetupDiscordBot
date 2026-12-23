/**
 * Pieces shared by the Leaderboard and host profile pages: medal and streak
 * badges (each emoji with its words for screen readers), the "updated" line
 * and paths.
 */
import dayjs from 'dayjs';

import {
  HostStreaks,
  Medal,
  MedalPlace,
} from '../../lib/leaderboard/standings.js';
import { tz } from '../../util/timezone.js';
import { SafeHtml, SafeUrl, html, localUrl } from '../html.js';
import { FLAME_ICON, GEM_ICON } from '../ui/icons.js';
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

const MEDAL_LETTER: Record<MedalPlace, string> = { 1: 'G', 2: 'S', 3: 'B' };
const MEDAL_CLASS: Record<MedalPlace, string> = { 1: 'g', 2: 's', 3: 'b' };

/**
 * A medal as a small disc with its letter, so colour is never the only
 * clue, then how many when `count` is given. The words are for screen
 * readers and on hover.
 */
export function medalDisc(
  place: MedalPlace,
  label: string,
  count?: number,
): SafeHtml {
  return html`<span
    class="${`md ${MEDAL_CLASS[place]}`}"
    role="img"
    aria-label="${label}"
    title="${label}"
    ><i aria-hidden="true">${MEDAL_LETTER[place]}</i>${count ?? ''}</span
  >`;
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
    .map((place) =>
      medalDisc(
        place,
        plural(counts[place], `${MEDAL_NAME[place].toLowerCase()} medal`),
        counts[place],
      ),
    );
}

/** "2 gold, 0 silver, 1 bronze", for the opened row. */
export function medalWords(medals: Medal[]): string {
  const counts = medalCounts(medals);
  return medals.length === 0
    ? 'None yet'
    : `${counts[1]} gold, ${counts[2]} silver, ${counts[3]} bronze`;
}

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
  const mark = (icon: SafeHtml, n: number, one: string, label: string) => {
    const said = `${label}: ${plural(n, one)} in a row`;
    return html`<span class="sk" role="img" aria-label="${said}" title="${said}"
      >${icon}${unit ? plural(n, one) : n}${after}</span
    >`;
  };
  return [
    ...(streaks.daily.best > 0
      ? [mark(FLAME_ICON, streaks.daily.best, 'day', 'Best daily streak')]
      : []),
    ...(streaks.weekly.best > 0
      ? [mark(GEM_ICON, streaks.weekly.best, 'week', 'Best weekly streak')]
      : []),
  ];
}

/** "5 days in a row, 6 weeks in a row", for the opened row. */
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

/** A disc in the legend: the word beside it says what it is. */
const legendDisc = (place: MedalPlace): SafeHtml =>
  html`<span class="${`md ${MEDAL_CLASS[place]}`}" aria-hidden="true"
    ><i>${MEDAL_LETTER[place]}</i></span
  >`;

/** What the marks mean, and how a streak is counted. */
export function marksLegend(): SafeHtml {
  return html`<p class="marks-legend">
      <span>${legendDisc(1)} gold</span>
      <span>${legendDisc(2)} silver</span>
      <span>${legendDisc(3)} bronze</span>
      <span><span class="sk">${FLAME_ICON}</span> best days in a row</span>
      <span><span class="sk">${GEM_ICON}</span> best weeks in a row</span>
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
