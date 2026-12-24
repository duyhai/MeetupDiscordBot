import dayjs from 'dayjs';
import { Logger } from 'tslog';

import {
  GROUP_TIMEZONE,
  Period,
  periodKey,
  periodOf,
  previousPeriod,
} from '../lib/reports/period.js';
import { isWorkspaceMonth } from '../lib/workspace/months.js';
import { OPEN_STATUSES, WorkspaceStatus } from '../lib/workspace/types.js';
import { pacificToday } from '../lib/helpers/suspensionList.js';
import type { NavKey } from './pages.js';
import type { DashboardPageDeps } from './routes/dashboardPages.js';
import type { SideCount } from './ui/sideNav.js';

const logger = new Logger({ name: 'dashboard' });

/** A count beside a page's name; 'unknown' when it could not be read. Never a 0 for a failure. */
export type MenuCount = number | 'unknown';
export type MenuCounts = Partial<Record<NavKey, MenuCount>>;

/** How long a page waits for its menu's counts, all together. */
export const MENU_COUNTS_DEADLINE_MS = 800;

/** From here up a count reads "50+", as the host requests list on Home. */
const MANY = 50;
export function countText(n: number): string {
  return n >= MANY ? `${MANY}+` : `${n}`;
}

/** What each count counts, said after the page's name. */
const SAY: Partial<Record<NavKey, { due: boolean; what: string }>> = {
  workspace: { due: true, what: 'to review' },
  hostRequests: { due: true, what: 'waiting' },
  suspensions: { due: false, what: 'ending this week' },
  identity: { due: false, what: 'since yesterday' },
  hostPromotion: { due: false, what: 'ready' },
};

/** The counts as the side list draws them: none for 0. */
export function sideCounts(
  counts: MenuCounts | undefined,
): Partial<Record<NavKey, SideCount>> {
  const out: Partial<Record<NavKey, SideCount>> = {};
  (Object.entries(counts ?? {}) as [NavKey, MenuCount][]).forEach(
    ([key, count]) => {
      const say = SAY[key];
      if (say === undefined) {
        return;
      }
      if (count === 'unknown') {
        out[key] = { text: '?', say: 'count unavailable', due: false };
      } else if (count > 0) {
        const text = countText(count);
        out[key] = { text, say: `${text} ${say.what}`, due: say.due };
      }
    },
  );
  return out;
}

/** A YYYY-MM-DD day, `days` later. */
const dayAfter = (day: string, days: number): string =>
  dayjs.utc(`${day}T00:00:00Z`).add(days, 'day').format('YYYY-MM-DD');

/** Midnight, the group's time, at the start of yesterday. */
export function startOfYesterday(now: Date): Date {
  const day = dayAfter(pacificToday(now), -1);
  return dayjs.tz(`${day}T00:00:00`, GROUP_TIMEZONE).toDate();
}

/** The suspensions that end "this week": today and the six days after it. */
export function thisWeek(now: Date): { today: string; until: string } {
  const today = pacificToday(now);
  return { today, until: dayAfter(today, 6) };
}

type Statuses = Partial<Record<WorkspaceStatus, number>>;

/** How many of a month's no-shows are still to do. */
const toDo = (counts: Statuses | undefined): number =>
  OPEN_STATUSES.reduce((n, s) => n + (counts?.[s] ?? 0), 0);

/** The menu's no-show number: this month's to do, or with none, what last month left. */
export function workspaceCount(
  counts: Map<string, Statuses>,
  open: Period,
): number {
  return (
    toDo(counts.get(periodKey(open))) ||
    toDo(counts.get(periodKey(previousPeriod(open))))
  );
}

/**
 * Hosts ready for promotion, from the Promotion page's list when this
 * process already has it, less those promoted since. undefined without the
 * list: it takes up to two minutes to read, so a menu never starts it.
 */
export async function readyForPromotion(
  deps: Pick<DashboardPageDeps, 'promotionReady' | 'promotedHosts'>,
): Promise<number | undefined> {
  const list = deps.promotionReady?.();
  if (list === undefined) {
    return undefined;
  }
  if (list.candidates.length === 0) {
    return 0;
  }
  const active = new Set(
    (await (await deps.promotedHosts()).list())
      .filter((h) => h.active)
      .map((h) => h.meetupMemberId),
  );
  return list.candidates.filter((c) => !active.has(c.meetupMemberId)).length;
}

export type MenuCountDeps = Pick<
  DashboardPageDeps,
  | 'now'
  | 'workspace'
  | 'suspensions'
  | 'identity'
  | 'eventRequests'
  | 'promotionReady'
  | 'promotedHosts'
>;

/**
 * The side list's counts for a page other than Home: at most five small
 * queries, together, under one deadline. Never rejects: a read that fails
 * or is late is 'unknown', and one there is nothing to count for is absent.
 */
export async function readMenuCounts(deps: MenuCountDeps): Promise<MenuCounts> {
  const now = deps.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), MENU_COUNTS_DEADLINE_MS);
    timer.unref();
  });
  const count = async (
    key: NavKey,
    read: () => Promise<number | undefined>,
  ): Promise<[NavKey, MenuCount | undefined]> => {
    const n = await Promise.race([
      read().catch((error: unknown) => {
        // The name only: a database message can carry connection details.
        logger.warn(
          `Dashboard menu count ${key} failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        return 'unknown' as const;
      }),
      late,
    ]);
    return [key, n];
  };
  try {
    const open = periodOf(now);
    const months = [previousPeriod(open), open].filter((p) =>
      isWorkspaceMonth(p, now),
    );
    const { today, until } = thisWeek(now);
    const found = await Promise.all([
      count('workspace', async () => {
        if (months.length === 0) {
          return undefined;
        }
        const ws = await deps.workspace();
        return workspaceCount(await ws.statusCounts(months), open);
      }),
      count(
        'suspensions',
        async () =>
          (await (await deps.suspensions()).countEndingBy(today, until)).count,
      ),
      count('identity', async () =>
        (await deps.identity()).countChangesSince(startOfYesterday(now)),
      ),
      count('hostRequests', async () => {
        const store = await deps.eventRequests();
        return store.countByStatus === undefined
          ? undefined
          : ((await store.countByStatus()).get('pending') ?? 0);
      }),
      count('hostPromotion', () => readyForPromotion(deps)),
    ]);
    return Object.fromEntries(found.filter(([, n]) => n !== undefined));
  } finally {
    clearTimeout(timer);
  }
}
