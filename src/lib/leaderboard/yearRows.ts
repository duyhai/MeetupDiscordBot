/**
 * One year's rows as the "By year" view shows them, from data the loader
 * already holds. Same counting as every other view (standings.ts): counted
 * events only, one per distinct host, by Pacific day.
 */
import { Standing, byNameThenId, rank } from './standings.js';

export interface YearFilter {
  /** YYYY, Pacific. */
  year: string;
  /** Only hosts with at least this many events in the year. */
  min: number;
  /** Only hosts whose first counted event ever was in the year. */
  newOnly: boolean;
}

export interface YearRow extends Standing {
  /** YYYY-MM-DD: the host's first counted event ever. */
  firstHosted: string;
  /** That first event was in the chosen year. */
  isNew: boolean;
}

/** Events per host in a Pacific year: the sum of its months. */
export function countsInYear(
  byMonth: Map<string, Map<string, number>>,
  year: string,
): Map<string, number> {
  const counts = new Map<string, number>();
  byMonth.forEach((hosts, month) => {
    if (month.startsWith(`${year}-`)) {
      hosts.forEach((n, id) => counts.set(id, (counts.get(id) ?? 0) + n));
    }
  });
  return counts;
}

/**
 * The year's hosts by events, or with `newOnly` by first event, newest
 * first (same day: by name). Places are always among all the year's hosts,
 * so a filter never changes a host's place.
 */
export function yearRows(
  data: {
    names: Map<string, string>;
    byMonth: Map<string, Map<string, number>>;
    firstHosted: Map<string, string>;
  },
  { year, min, newOnly }: YearFilter,
): YearRow[] {
  const nameOf = (id: string) => data.names.get(id) ?? '';
  const rows = rank(countsInYear(data.byMonth, year), nameOf)
    .filter((s) => s.events >= min)
    .map((s) => {
      const firstHosted = data.firstHosted.get(s.memberId) ?? '';
      return { ...s, firstHosted, isNew: firstHosted.startsWith(`${year}-`) };
    });
  return newOnly
    ? rows
        .filter((r) => r.isNew)
        .sort(
          (a, b) =>
            b.firstHosted.localeCompare(a.firstHosted) ||
            byNameThenId(
              { name: nameOf(a.memberId), id: a.memberId },
              { name: nameOf(b.memberId), id: b.memberId },
            ),
        )
    : rows;
}
