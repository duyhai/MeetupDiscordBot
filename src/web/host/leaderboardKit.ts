/**
 * Pieces shared by the Leaderboard and host profile pages: medal and streak
 * badges (each emoji with its words for screen readers), host names, the
 * view switch, the "updated" line and paths.
 */
import dayjs from 'dayjs';

import type { LeaderboardView } from '../../lib/leaderboard/leaderboard.js';
import {
  HostStreaks,
  Medal,
  MedalPlace,
} from '../../lib/leaderboard/standings.js';
import { tz } from '../../util/timezone.js';
import {
  SafeHtml,
  SafeUrl,
  html,
  localUrl,
  memberText,
  pageLink,
} from '../html.js';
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

/** A YYYY-MM-DD Pacific day, as the award boards write dates. */
export const firstHostedDate = (day: string) =>
  dayjs(day).format('MMM D, YYYY');

/** The three views; `month` is where "This month" goes. */
export function viewNav(
  view: 'month' | 'all' | 'year',
  month: string,
): SafeHtml {
  const part = (key: typeof view, label: string, href: SafeUrl) => {
    return view === key
      ? html`<strong aria-current="page">${label}</strong>`
      : html`<a href="${href}">${label}</a>`;
  };
  return html`<nav class="pager choices" aria-label="Leaderboard view">
    ${part('month', 'This month', pageLink(LEADERBOARD_PATH, { month }))}${part(
      'all',
      'Hall of fame',
      pageLink(LEADERBOARD_PATH, { view: 'all' }),
    )}${part('year', 'By year', pageLink(LEADERBOARD_PATH, { view: 'year' }))}
  </nav>`;
}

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

/**
 * Current streaks with their counts, weekly first (the more prestigious);
 * a broken streak is left out.
 */
export function streakBadges(streaks: HostStreaks): SafeHtml {
  const { daily, weekly } = streaks;
  const parts: SafeHtml[] = [];
  if (weekly.current > 0) {
    const label = `Weekly hosting streak: ${plural(weekly.current, 'week')}`;
    parts.push(
      html`<span class="streak"
        >${emoji(WEEKLY_STREAK_ICON, label)} ${weekly.current}</span
      >`,
    );
  }
  if (daily.current > 0) {
    const label = `Daily hosting streak: ${plural(daily.current, 'day')}`;
    parts.push(
      html`<span class="streak"
        >${emoji(DAILY_STREAK_ICON, label)} ${daily.current}</span
      >`,
    );
  }
  return parts.length === 0
    ? html`<span class="muted">None</span>`
    : html`${parts}`;
}

export function bestStreaks(streaks: HostStreaks): string {
  return `Best: ${plural(streaks.weekly.best, 'week')} in a row, ${plural(
    streaks.daily.best,
    'day',
  )} in a row`;
}

export function streakNote(): SafeHtml {
  return html`<p class="muted">
    ${emoji(WEEKLY_STREAK_ICON, 'Weekly streak')} counts weeks in a row (Monday
    to Sunday) with a hosted event; ${emoji(DAILY_STREAK_ICON, 'Daily streak')}
    counts days in a row. A streak keeps going until a whole week or day passes
    without one.
  </p>`;
}

export function medalTally(medals: Medal[]): SafeHtml {
  if (medals.length === 0) {
    return html`<span class="muted">None yet</span>`;
  }
  const parts = ([1, 2, 3] as const).flatMap((place) => {
    const n = medals.filter((m) => m.place === place).length;
    return n === 0
      ? []
      : [
          html`<span class="streak"
            >${emoji(MEDAL_ICON[place], `${plural(n, `${MEDAL_NAME[place].toLowerCase()} medal`)}`)}
            ×${n}</span
          >`,
        ];
  });
  return html`${parts}`;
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

/** A host's name, linked to their profile, with the viewer marked. */
export function nameCell(
  data: LeaderboardView,
  memberId: string,
  selfId: string,
): SafeHtml {
  const name = data.names.get(memberId);
  const text = name
    ? memberText(name)
    : html`<span class="muted">Unnamed host</span>`;
  // Only a host with counted events has a profile page; a medalist whose
  // events were all cancelled since would link to a 404.
  const href = data.byHost.has(memberId) ? profileUrl(memberId) : undefined;
  const shown = href ? html`<a href="${href}">${text}</a>` : text;
  return memberId === selfId
    ? html`<strong>${shown}</strong> <span class="badge info">You</span>`
    : shown;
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
