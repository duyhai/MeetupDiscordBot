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
import { withDeadline } from '../util/deadline.js';
import type { NavKey } from './pages.js';
import type { DashboardPageDeps } from './routes/dashboardPages.js';
import type { SideCount } from './ui/sideNav.js';

const logger = new Logger({ name: 'dashboard' });

/** A count beside a page's name; 'unknown' when it could not be read. Never a 0 for a failure. */
export type MenuCount = number | 'unknown';
export type MenuCounts = Partial<Record<NavKey, MenuCount>>;

/** How long a page waits for its menu's counts, all together. */
export const MENU_COUNTS_DEADLINE_MS = 800;
/** How long a count is shown before it is read again. */
export const COUNT_KEEP_MS = 30_000;
/** How long a count that failed stays unknown before it is tried again. */
export const COUNT_FAILED_KEEP_MS = 15_000;
/** The database ends a count's query after this long, so it frees its connection. */
export const COUNT_QUERY_TIMEOUT_MS = 1_000;
/**
 * A read with no answer at all by now (its connection went silent, say) is
 * given up on: a failure, so the next one can start.
 */
export const COUNT_GIVE_UP_MS = 2_500;
/** For a read that is nice to have: the menu's counts, and Home's own reads. */
export const COUNT_READ_LIMIT = { timeoutMs: COUNT_QUERY_TIMEOUT_MS };
/** A late or failed count is logged at most once in this long, by its key. */
const COUNT_LOG_EVERY_MS = 60_000;

/** The menu when nothing could be counted: it says so, and is never just empty. */
export const UNKNOWN_COUNTS: MenuCounts = {
  workspace: 'unknown',
  suspensions: 'unknown',
  identity: 'unknown',
  hostRequests: 'unknown',
};

/** From here up a count reads "50+": in the menu and on Home, which reads at most this many requests. */
export const MANY = 50;
export function countText(n: number): string {
  return n >= MANY ? `${MANY}+` : `${n}`;
}

/** What each count counts, said after the page's name. */
const SAY: Partial<Record<NavKey, { due: boolean; what: string }>> = {
  workspace: { due: true, what: 'to review, this month and last' },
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

/** The menu's no-show number: everything still to do from this month and the last. */
export function workspaceCount(
  counts: Map<string, Statuses>,
  open: Period,
): number {
  return (
    toDo(counts.get(periodKey(open))) +
    toDo(counts.get(periodKey(previousPeriod(open))))
  );
}

type MenuCountDeps = Pick<
  DashboardPageDeps,
  | 'now'
  | 'workspace'
  | 'suspensions'
  | 'identity'
  | 'eventRequests'
  | 'promotionReady'
  | 'promotedHosts'
>;

type Answer<T> = { value: T } | 'unknown';

/**
 * One count's read, shared by every request: kept for COUNT_KEEP_MS, and
 * never two at once, so a slow table holds one connection and not one per
 * page. One with no answer after COUNT_GIVE_UP_MS is a failure. A failure is
 * kept too, for less long. After `changed()` nothing read
 * before it is given out: a read still running then is waited for, dropped,
 * and followed by a new one.
 */
function sharedRead<T>(
  read: () => Promise<T>,
  failed: (error: unknown) => void,
): { get: () => Promise<Answer<T>>; changed: () => void } {
  let kept: { until: number; answer: Answer<T> } | undefined;
  let running: Promise<Answer<T>> | undefined;
  let edition = 0;
  const get = async (): Promise<Answer<T>> => {
    if (kept !== undefined && Date.now() < kept.until) {
      return kept.answer;
    }
    if (running === undefined) {
      const mine = edition;
      running = (async () => {
        let answer: Answer<T>;
        try {
          answer = { value: await withDeadline(COUNT_GIVE_UP_MS, read) };
        } catch (error: unknown) {
          failed(error);
          answer = 'unknown';
        }
        running = undefined;
        if (mine !== edition) {
          return get();
        }
        const keep =
          answer === 'unknown' ? COUNT_FAILED_KEEP_MS : COUNT_KEEP_MS;
        kept = { until: Date.now() + keep, answer };
        return answer;
      })();
    }
    return running;
  };
  return {
    get,
    changed: () => {
      edition += 1;
      kept = undefined;
    },
  };
}

/**
 * The counts beside the menu's pages, and the ones Home's rows use. Make one
 * and share it: it holds the reads every request shares. Nothing here
 * rejects: a count that failed, or is later than MENU_COUNTS_DEADLINE_MS, is
 * 'unknown'.
 */
export interface SharedCounts {
  /** For the menu. One there is nothing to count for is absent. */
  all(): Promise<MenuCounts>;
  suspensions(): Promise<
    { count: number; first: string | undefined } | 'unknown'
  >;
  identity(): Promise<MenuCount>;
  /**
   * Hosts ready for promotion, from the Promotion page's list when this
   * process already has it, less those promoted since. undefined without
   * the list: it takes up to two minutes to read, so a menu never starts it.
   */
  hostPromotion(): Promise<MenuCount | undefined>;
  /** Someone changed something: whoever asks next gets a new read. */
  changed(): void;
}

export function createMenuCounts(deps: MenuCountDeps): SharedCounts {
  const limit = COUNT_READ_LIMIT;
  const logged = new Map<string, number>();
  const log = (line: string) => {
    const last = logged.get(line);
    if (last === undefined || Date.now() - last >= COUNT_LOG_EVERY_MS) {
      logged.set(line, Date.now());
      logger.warn(line);
    }
  };
  const shared = <T>(key: NavKey, read: () => Promise<T>) => {
    const one = sharedRead(read, (error) => {
      // The name only: a database message can carry connection details.
      log(
        `Dashboard menu count ${key} failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    });
    /** The answer, or 'unknown' once a page has waited long enough. */
    const get = async (): Promise<T | 'unknown'> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => {
          resolve('late');
        }, MENU_COUNTS_DEADLINE_MS);
        timer.unref();
      });
      try {
        const answer = await Promise.race([one.get(), late]);
        if (answer === 'late') {
          log(`Dashboard menu count ${key} is late`);
          return 'unknown';
        }
        return answer === 'unknown' ? answer : answer.value;
      } finally {
        clearTimeout(timer);
      }
    };
    return { get, changed: one.changed };
  };

  const workspace = shared('workspace', async () => {
    const now = deps.now();
    const open = periodOf(now);
    const months = [previousPeriod(open), open].filter((p) =>
      isWorkspaceMonth(p, now),
    );
    if (months.length === 0) {
      return undefined;
    }
    const store = await deps.workspace();
    return workspaceCount(await store.statusCounts(months, limit), open);
  });
  const suspensions = shared('suspensions', async () => {
    const { today, until } = thisWeek(deps.now());
    return (await deps.suspensions()).countEndingBy(today, until, limit);
  });
  const identity = shared('identity', async () =>
    (await deps.identity()).countChangesSince(
      startOfYesterday(deps.now()),
      limit,
    ),
  );
  const hostRequests = shared('hostRequests', async () => {
    const store = await deps.eventRequests();
    return store.countByStatus === undefined
      ? undefined
      : ((await store.countByStatus(limit)).get('pending') ?? 0);
  });
  const communityHosts = shared(
    'hostPromotion',
    async () =>
      new Set(
        (await (await deps.promotedHosts()).list(limit))
          .filter((h) => h.active)
          .map((h) => h.meetupMemberId),
      ),
  );
  const hostPromotion = async (): Promise<MenuCount | undefined> => {
    const list = deps.promotionReady?.();
    if (list === undefined) {
      return undefined;
    }
    if (list.candidates.length === 0) {
      return 0;
    }
    const active = await communityHosts.get();
    return active === 'unknown'
      ? active
      : list.candidates.filter((c) => !active.has(c.meetupMemberId)).length;
  };

  return {
    all: async () => {
      const [toReview, ending, changes, waiting, ready] = await Promise.all([
        workspace.get(),
        suspensions.get(),
        identity.get(),
        hostRequests.get(),
        hostPromotion(),
      ]);
      const found: MenuCounts = {
        workspace: toReview,
        suspensions: ending === 'unknown' ? ending : ending.count,
        identity: changes,
        hostRequests: waiting,
        hostPromotion: ready,
      };
      return Object.fromEntries(
        Object.entries(found).filter(([, n]) => n !== undefined),
      );
    },
    suspensions: suspensions.get,
    identity: identity.get,
    hostPromotion,
    changed: () => {
      [workspace, suspensions, identity, hostRequests, communityHosts].forEach(
        (one) => {
          one.changed();
        },
      );
    },
  };
}
