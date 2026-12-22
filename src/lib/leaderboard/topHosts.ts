/**
 * The staff Top hosts page's rows, for one year or all time, from data the
 * leaderboard loader already holds. Same counting as the host leaderboard
 * (standings.ts): counted events only, one per distinct host, by Pacific day.
 */
import type { LeaderboardView } from './leaderboard.js';
import { Standing, byNameThenId, rank } from './standings.js';

export const ALL_TIME = 'all';

export interface TopHostsFilter {
  /** YYYY, Pacific, or ALL_TIME. */
  year: string;
  /** Only hosts with at least this many events in that time. */
  min: number;
  /** Only hosts whose first counted event ever was in the year; ignored for all time. */
  newOnly: boolean;
}

export interface TopHost extends Standing {
  /** YYYY-MM-DD: the host's first counted event ever. */
  firstHosted: string;
  /** That first event was in the chosen year (never for all time). */
  isNew: boolean;
}

type Source = Pick<
  LeaderboardView,
  'names' | 'byHost' | 'byMonth' | 'firstHosted'
>;

/** Events per host in the year (the sum of its months), or ever. */
function countsFor(data: Source, year: string): Map<string, number> {
  if (year === ALL_TIME) {
    return new Map([...data.byHost].map(([id, events]) => [id, events.length]));
  }
  const counts = new Map<string, number>();
  data.byMonth.forEach((hosts, month) => {
    if (month.startsWith(`${year}-`)) {
      hosts.forEach((n, id) => counts.set(id, (counts.get(id) ?? 0) + n));
    }
  });
  return counts;
}

/**
 * The hosts by events, or with `newOnly` by first event, newest first (same
 * day: by name). Places are always among all the year's hosts, so a filter
 * never changes a host's place.
 */
export function topHosts(
  data: Source,
  { year, min, newOnly }: TopHostsFilter,
): TopHost[] {
  const nameOf = (id: string) => data.names.get(id) ?? '';
  const rows = rank(countsFor(data, year), nameOf)
    .filter((s) => s.events >= min)
    .map((s) => {
      const firstHosted = data.firstHosted.get(s.memberId) ?? '';
      return { ...s, firstHosted, isNew: firstHosted.startsWith(`${year}-`) };
    });
  if (!newOnly || year === ALL_TIME) {
    return rows;
  }
  return rows
    .filter((r) => r.isNew)
    .sort(
      (a, b) =>
        b.firstHosted.localeCompare(a.firstHosted) ||
        byNameThenId(
          { name: nameOf(a.memberId), id: a.memberId },
          { name: nameOf(b.memberId), id: b.memberId },
        ),
    );
}
