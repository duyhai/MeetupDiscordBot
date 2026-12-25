import dayjs from 'dayjs';
import { Logger } from 'tslog';
import { dumpling } from '../ui/dumpling.js';
import { pacificToday } from '../../lib/helpers/suspensionList.js';
import {
  CANDIDATE_WINDOW_MONTHS,
  PROMOTION_MIN_EVENTS,
} from '../../lib/hosts/promotionCandidates.js';
import { headlines, percent } from '../../lib/retention/retention.js';
import { tz } from '../../util/timezone.js';

import {
  DASHBOARD_PATHS,
  dashboardPath,
  linkableMonthPath,
  monthPath,
} from '../../lib/reports/dashboardPaths.js';
import {
  Period,
  monthLabel,
  periodKey,
  periodOf,
  previousPeriod,
} from '../../lib/reports/period.js';
import { SnapshotMeta } from '../../lib/repositories/postgresReportSnapshotRepository.js';
import { isWorkspaceMonth } from '../../lib/workspace/months.js';
import {
  DONE_STATUSES,
  OPEN_STATUSES,
  PARKED_STATUSES,
  WorkspaceStatus,
} from '../../lib/workspace/types.js';
import type { HomeReportsView } from '../dashboardRouter.js';
import {
  MANY,
  MenuCount,
  MenuCounts,
  SharedCounts,
  countText,
  createMenuCounts,
  workspaceCount,
  COUNT_READ_LIMIT,
} from '../menuCounts.js';
import type { HomeReports } from '../pages.js';
import type { EventRequest } from '../../lib/repositories/postgresEventRequestRepository.js';
import { SafeHtml, SafeUrl, html, localUrl, memberText } from '../html.js';
import { pacificDateTime, zeroNoShowNote } from '../pageKit.js';
import type { StaffRole } from '../../lib/hosts/eligibility.js';
import {
  type ViewerMeetupIds,
  isOwnRequest,
} from '../../lib/hosts/ownRequest.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { collapsible } from '../ui/index.js';
import { whenLabel } from './hostRequests.js';
import { NEW_HOST_BADGE, canBeMarked } from './newHostBox.js';
import { LinkViewer, linkMeetupRow } from './linkMeetup.js';
import { requestsFromNewHosts } from './newHosts.js';
import { viewerMeetupIds } from './viewerMeetupIds.js';
import { leadershipOf } from './workspaceActions.js';
import { queueRequestTarget } from '../requestLink.js';
import { identityChangesTable, isListRow } from './identity.js';
import { wrappedBackfillCard } from './wrappedBackfill.js';

const logger = new Logger({ name: 'dashboard' });

/** The one line a failed card shows. Fixed text: nothing from the error reaches the page. */
const UNAVAILABLE = html`<p class="muted">Unavailable right now.</p>`;

/** A stored summary field as a number: anything else (including text) is 0. */
const num = (summary: unknown, key: string): number => {
  const n = Number(
    (summary as Record<string, unknown> | null | undefined)?.[key],
  );
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** How long the report cards may take together; a card still pending then shows the fixed line. */
export const HOME_REPORTS_DEADLINE_MS = 5000;

const TIMED_OUT = Symbol('timed out');

/**
 * Runs one card; a failure or the shared deadline renders the fixed line for
 * that card only. A failure logs the class name only.
 */
async function card(
  name: string,
  deadline: Promise<typeof TIMED_OUT>,
  render: () => Promise<SafeHtml>,
): Promise<SafeHtml> {
  const unavailable = html`<div class="card">${UNAVAILABLE}</div>`;
  try {
    const result = await Promise.race([render(), deadline]);
    if (result === TIMED_OUT) {
      logger.warn(`Dashboard ${name} card timed out`);
      return unavailable;
    }
    return result;
  } catch (error) {
    logger.warn(
      `Dashboard ${name} card failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return unavailable;
  }
}

/** The month's no-show and Hall of Fame summaries, each linking to its page. */
function reportsBody(
  period: Period,
  noShow: SnapshotMeta | undefined,
  hallOfFame: SnapshotMeta | undefined,
  now: Date,
): SafeHtml {
  if (!noShow || !hallOfFame) {
    return html`<p class="muted">
      The ${monthLabel(period)} reports have not been built yet.
    </p>`;
  }
  const historyPath = linkableMonthPath(
    DASHBOARD_PATHS.noShowHistoryMonth,
    period,
  );
  const history =
    historyPath === undefined
      ? ''
      : html` (<a href="${localUrl(historyPath)}">no-show history</a>)`;
  const famePath = linkableMonthPath(DASHBOARD_PATHS.hallOfFameMonth, period);
  const fame =
    famePath === undefined
      ? html`Hall of Fame`
      : html`<a href="${localUrl(famePath)}">Hall of Fame</a>`;
  return html`<p>
      No-shows: ${num(noShow.summary, 'noShows')} no-show RSVPs,
      ${num(noShow.summary, 'warnings')} warnings,
      ${num(noShow.summary, 'suspensionCandidates')} suspension
      candidates${history}
    </p>
    <p>
      ${fame}: ${num(hallOfFame.summary, 'events')} events,
      ${num(hallOfFame.summary, 'hosts')} hosts
      (${num(hallOfFame.summary, 'newHosts')} new)
    </p>
    ${zeroNoShowNote(period, noShow.attendance, now)}
    <p class="muted">Built ${pacificDateTime(noShow.builtAt)} Pacific</p>`;
}

/** The workspace months' counts and states: one aggregate, never row lists. */
interface WorkspaceRead {
  counts: Map<string, Partial<Record<WorkspaceStatus, number>>>;
  states: Map<string, boolean>;
}

async function readWorkspace(
  deps: Pick<DashboardPageDeps, 'workspace'>,
  months: Period[],
): Promise<WorkspaceRead> {
  if (months.length === 0) {
    return { counts: new Map(), states: new Map() };
  }
  const ws = await deps.workspace();
  const [counts, states] = await Promise.all([
    ws.statusCounts(months, COUNT_READ_LIMIT),
    Promise.all(months.map((p) => ws.monthState(p, COUNT_READ_LIMIT))),
  ]);
  return {
    counts,
    states: new Map(months.map((p, i) => [periodKey(p), Boolean(states[i])])),
  };
}

/** A month's workspace tiles; To do is undefined when there is nothing to count. */
function workspaceSection(
  period: Period,
  read: WorkspaceRead | undefined,
): { body: SafeHtml; todo?: number; held?: number } {
  // The collapsible's title already names the month.
  const path = linkableMonthPath(DASHBOARD_PATHS.workspaceMonth, period);
  // prettier-ignore
  const heading = path === undefined
    ? html`<h3>No-show workspace</h3>`
    : html`<h3><a href="${localUrl(path)}">No-show workspace</a></h3>`;
  if (read === undefined) {
    return { body: html`${heading}${UNAVAILABLE}` };
  }
  if (!read.states.get(periodKey(period))) {
    return {
      body: html`${heading}
        <p class="muted">Not set up yet</p>`,
    };
  }
  const c = read.counts.get(periodKey(period)) ?? {};
  const sum = (list: readonly WorkspaceStatus[]) =>
    list.reduce((n, s) => n + num(c, s), 0);
  const todo = sum(OPEN_STATUSES);
  const held = sum(PARKED_STATUSES);
  // Three tiles. Classes are literals; only the counts are data.
  return {
    todo,
    held,
    body: html`${heading}
      <dl class="stats">
        <div class="stat todo">
          <dt>To do</dt>
          <dd>${todo}</dd>
        </div>
        <div class="stat">
          <dt>On hold</dt>
          <dd>${held}</dd>
        </div>
        <div class="stat done">
          <dt>Done</dt>
          <dd>${sum(DONE_STATUSES)}</dd>
        </div>
      </dl>`,
  };
}

/** How many waiting requests the home page reads; as many shows as "50+". */
const PENDING_READ = MANY;
/** How many of them it lists. */
const PENDING_SHOWN = 5;

/** Waiting host requests, oldest first (as the queue is worked): a count, the first few, and the queue link. */
function hostRequestsSection(pending: EventRequest[] | undefined): {
  body: SafeHtml;
  meta: string;
} {
  // prettier-ignore
  const queue = html`<p><a href="${localUrl(dashboardPath(DASHBOARD_PATHS.hostRequests))}">Open the host requests queue</a></p>`;
  if (pending === undefined) {
    return { body: html`${UNAVAILABLE}${queue}`, meta: 'unavailable' };
  }
  if (pending.length === 0) {
    return {
      body: html`<div class="with-dumpling tight">
          ${dumpling('rest', 36)}
          <p class="muted">No requests are waiting.</p>
        </div>
        ${queue}`,
      meta: 'None waiting',
    };
  }
  const items = pending
    .slice(0, PENDING_SHOWN)
    .map(
      (r) =>
        html`<li>
          <strong>${memberText(r.title)}</strong> · ${memberText(r.hostName)} ·
          ${whenLabel(r.startLocal)}
        </li>`,
    );
  const more =
    pending.length > PENDING_SHOWN
      ? html`<p class="muted">
          ${
            pending.length >= PENDING_READ
              ? 'And more in the queue.'
              : `And ${pending.length - PENDING_SHOWN} more in the queue.`
          }
        </p>`
      : '';
  return {
    body: html`<ul>
        ${items}
      </ul>
      ${more}${queue}`,
    meta: `${countText(pending.length)} waiting`,
  };
}

/** An answer about a co-host is "new" on Home for this long. Nothing tracks who has read what. */
export const NEW_ANSWER_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What Home is told about who is looking. */
export interface HomeViewer extends LinkViewer {
  userId: string;
  /**
   * The roles kept in their session: only a reason not to ask Discord. The
   * live check below still decides.
   */
  staffRoles?: readonly StaffRole[];
}

/** One thing that waits on the viewer. */
interface NeedRow {
  /** The dot: 'now' red, 'soon' the accent, 'calm' nothing to do as a rule. */
  tone: 'now' | 'soon' | 'calm';
  title: string;
  about: SafeHtml | string;
  href: SafeUrl;
  label: string;
  /** It names every waiting request, so the plain count would only repeat it. */
  allRequests?: boolean;
}
/** A row, or what to say when it could not be read (never a 0). */
interface Unread {
  unread: SafeHtml;
  /** What the viewer can press so that it can be read: a row like the rest. */
  fix?: (filled: boolean) => { button: SafeHtml; under: SafeHtml };
}
type Need = NeedRow | Unread;

const isUnread = (need: Need): need is Unread => 'unread' in need;

const DOTS = {
  now: html`<span class="needs-dot now" aria-hidden="true"></span>`,
  soon: html`<span class="needs-dot soon" aria-hidden="true"></span>`,
  calm: html`<span class="needs-dot calm" aria-hidden="true"></span>`,
};

/** The first thing to do has the filled button; the rest are quieter. */
function needRow(need: Need, first: boolean): SafeHtml {
  if (isUnread(need) && need.fix) {
    const { button, under } = need.fix(first);
    return html`<li class="needs-row">
      ${DOTS.soon}
      <div class="needs-what">${need.unread}</div>
      ${button}
      <div class="needs-under">${under}</div>
    </li>`;
  }
  if (isUnread(need)) {
    return html`<li class="needs-row">
      <span class="muted">${need.unread}</span>
    </li>`;
  }
  const button = first
    ? html`<a class="button" href="${need.href}">${need.label}</a>`
    : html`<a class="button ghost" href="${need.href}">${need.label}</a>`;
  return html`<li class="needs-row">
    ${DOTS[need.tone]}
    <div class="needs-what">
      <strong>${need.title}</strong>
      <span class="muted">${need.about}</span>
    </div>
    ${button}
  </li>`;
}

/** The Needs you card, and the line beside the greeting that sums it up. */
function needsYou(
  needs: readonly Need[],
  more: SafeHtml | '',
): { card: SafeHtml; note: string } {
  const waiting = needs.filter((n) => !isUnread(n)).length;
  const failed = needs.length - waiting;
  if (needs.length === 0) {
    return {
      note: '',
      card: html`<div class="card">
        <div class="with-dumpling tight">
          ${dumpling('rest', 36)}
          <h2>Nothing needs you right now</h2>
        </div>
        ${more}
      </div>`,
    };
  }
  const firstUp = needs.findIndex((n) => !isUnread(n) || n.fix !== undefined);
  return {
    note: [
      waiting === 0
        ? ''
        : `${waiting} ${waiting === 1 ? 'thing needs' : 'things need'} you`,
      failed === 0 ? '' : `${failed} could not be checked`,
    ]
      .filter((t) => t !== '')
      .join(' · '),
    card: html`<div class="card needs-you">
      <h2>Needs you</h2>
      <ul class="needs-list">
        ${needs.map((n, i) => needRow(n, i === firstUp))}
      </ul>
      ${more}
    </div>`,
  };
}

const ANSWERS_UNREAD: Need = {
  unread: html`New answers about co-hosts can't be read right now.`,
};
const REQUESTS_UNREAD: Need = {
  unread: html`Requests from new hosts can't be read right now.`,
};
/** The same whether or not anything is waiting: nothing was read. */
const linkFirst = (viewer: LinkViewer): Need => ({
  unread: html`Link your Meetup account to see new answers about co-hosts and
  requests from new hosts.`,
  fix: (filled) => linkMeetupRow(viewer, 'home', filled),
});

type NeedsDeps = Pick<
  DashboardPageDeps,
  | 'now'
  | 'isLeadership'
  | 'hostingPathOn'
  | 'newAnswers'
  | 'memberNames'
  | 'viewerMeetupId'
  | 'eventRequests'
  | 'newHosts'
>;

/**
 * The waiting requests from New hosts: how many, their titles, the mark and
 * the way to the request. Never what a co-host said. undefined with none.
 * `pending` is the list Home already read; undefined: it could not be read.
 */
async function newHostRequestsRow(
  deps: NeedsDeps,
  viewer: { discordUserId: string; meetupIds: ReadonlySet<string> },
  pending: EventRequest[] | undefined,
): Promise<Need | undefined> {
  if (!deps.newHosts) {
    return undefined;
  }
  if (pending === undefined) {
    return REQUESTS_UNREAD;
  }
  // The queue's two rules: only a request it would mark, and never the
  // viewer's own (nothing about them is read).
  const others = pending.filter(
    (r) => canBeMarked(r) && !isOwnRequest(r, viewer),
  );
  if (others.length === 0) {
    return undefined;
  }
  const found = await deps.newHosts([
    ...new Set(others.map((r) => r.meetupMemberId)),
  ]);
  if (found === undefined) {
    return undefined;
  }
  const marked = requestsFromNewHosts(others, found.records);
  const waiting = others.filter((r) => marked.has(r.id));
  if (waiting.length === 0) {
    return undefined;
  }
  const SHOWN = 2;
  const more = waiting.length - SHOWN;
  const titles = html`${waiting
    .slice(0, SHOWN)
    .map((r, i) => html`${i === 0 ? '' : ', '}${memberText(r.title)}`)}${
    more > 0 ? ` and ${more} more` : ''
  }`;
  // A full read may have left some out: at least this many.
  const full = pending.length >= PENDING_READ;
  const one = waiting.length === 1 && !full;
  const all = waiting.length === pending.length && !full;
  return {
    tone: all ? 'now' : 'soon',
    allRequests: all,
    title: one
      ? '1 event request waiting, from a new host'
      : `${waiting.length}${full ? '+' : ''} event requests waiting, from new hosts`,
    about: html`${NEW_HOST_BADGE} ${titles}`,
    href: localUrl(
      one
        ? queueRequestTarget(waiting[0].id)
        : `${dashboardPath(DASHBOARD_PATHS.hostRequests)}?status=pending`,
    ),
    label: one ? 'Review request' : 'Review requests',
  };
}

/**
 * How many answers about co-hosts came in this week and who they are about,
 * with the way to the New hosts page. Never what was said, never an answer
 * about the viewer or one they gave. undefined with none.
 */
async function newAnswersRow(
  deps: NeedsDeps,
  own: ReadonlySet<string>,
  now: Date,
): Promise<Need | undefined> {
  if (!deps.newAnswers) {
    return undefined;
  }
  const answers = (
    await deps.newAnswers(new Date(now.getTime() - NEW_ANSWER_DAYS * DAY_MS))
  ).filter((ask) => !own.has(ask.aboutId) && !own.has(ask.askedId));
  if (answers.length === 0) {
    return undefined;
  }
  const people = [...new Set(answers.map((ask) => ask.aboutId))];
  // The names are extra: without them the row still counts.
  let names: Map<string, string> | undefined;
  try {
    names = await deps.memberNames?.();
  } catch {
    names = undefined;
  }
  const SHOWN = 2;
  const shown = people
    .map((id) => names?.get(id))
    .filter((name): name is string => name !== undefined)
    .slice(0, SHOWN)
    .map((name) => memberText(name));
  const more = people.length - shown.length;
  let who: SafeHtml;
  if (shown.length === 0) {
    who = html`This week`;
  } else if (more === 0) {
    who = html`${shown.map((name, i) => html`${i === 0 ? '' : ' and '}${name}`)}
    · this week`;
  } else {
    who = html`${shown.map((name, i) => html`${i === 0 ? '' : ', '}${name}`)}
    and ${more} more · this week`;
  }
  return {
    tone: 'soon',
    title:
      answers.length === 1
        ? '1 new answer about a co-host'
        : `${answers.length} new answers about co-hosts`,
    about: who,
    href: localUrl(dashboardPath(DASHBOARD_PATHS.newHosts)),
    label: 'Read',
  };
}

/**
 * Leadership's hosting rows under "Needs you": a waiting request from a New
 * host, and this week's answers about co-hosts.
 *
 * None with the feature off (asked first; nothing else is read then), for
 * anyone whose session is not leadership (Discord is not asked, and no
 * hosting record is read), for a leader the live check turns down, and with
 * nothing to show. A leader with no Meetup id of their own could not be left
 * out, so nothing is read and the card says to link one. Once the viewer is
 * known to be a leader, a failed or slow read says so in its row. Never
 * rejects.
 */
async function hostingNeeds(
  deps: NeedsDeps,
  viewer: HomeViewer | undefined,
  pending: Promise<EventRequest[] | undefined>,
  deadline: Promise<typeof TIMED_OUT>,
): Promise<Need[]> {
  const { hostingPathOn } = deps;
  if (viewer === undefined || !hostingPathOn) {
    return [];
  }
  try {
    const leader = await Promise.race([
      (async () =>
        (await hostingPathOn()) &&
        viewer.staffRoles?.includes('leadership') === true &&
        // Live. A check that fails counts as not leadership.
        (await leadershipOf(deps.isLeadership, viewer.userId)) === 'leader')(),
      deadline,
    ]);
    if (leader !== true) {
      return [];
    }
  } catch {
    return [];
  }
  const now = deps.now();
  /** One row: a failure or the deadline is its "can't be read" line. */
  const row = async (
    name: string,
    unread: Need,
    run: () => Promise<Need | undefined>,
  ): Promise<Need | undefined> => {
    const read = run();
    try {
      const result = await Promise.race([read, deadline]);
      if (result === TIMED_OUT) {
        // The read may still fail later: nobody is waiting for it.
        read.catch(() => undefined);
        logger.warn(`Dashboard home ${name} timed out`);
        return unread;
      }
      return result;
    } catch (error: unknown) {
      logger.warn(
        `Dashboard home ${name} failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return unread;
    }
  };
  // Their own Meetup ids, once for both rows. With none linked, nothing.
  let own: ViewerMeetupIds | undefined;
  let ownRead = true;
  try {
    const found = await Promise.race([
      viewerMeetupIds(deps, viewer.userId),
      deadline,
    ]);
    if (found === TIMED_OUT) {
      ownRead = false;
    } else {
      own = found;
    }
  } catch (error: unknown) {
    logger.warn(
      `Dashboard home viewer id failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    ownRead = false;
  }
  if (!ownRead) {
    return [
      ...(deps.newHosts ? [REQUESTS_UNREAD] : []),
      ...(deps.newAnswers ? [ANSWERS_UNREAD] : []),
    ];
  }
  if (own?.linked === undefined) {
    return deps.viewerMeetupId ? [linkFirst(viewer)] : [];
  }
  const mine = own.all;
  const rows = await Promise.all([
    row('new host requests', REQUESTS_UNREAD, async () =>
      newHostRequestsRow(
        deps,
        { discordUserId: viewer.userId, meetupIds: mine },
        await pending,
      ),
    ),
    row('new answers', ANSWERS_UNREAD, () => newAnswersRow(deps, mine, now)),
  ]);
  return rows.filter((r): r is Need => r !== undefined);
}

/** The latest identity changes, inline: at most IDENTITY_SHOWN rows, newest first. */
const IDENTITY_SHOWN = 10;

async function identityBody(
  deps: Pick<DashboardPageDeps, 'identity'>,
): Promise<SafeHtml> {
  const reader = await deps.identity();
  const rows = await reader.listChangesPage(
    { limit: IDENTITY_SHOWN },
    COUNT_READ_LIMIT,
  );
  if (!Array.isArray(rows) || !rows.every(isListRow)) {
    throw new TypeError('identity rows');
  }
  const names =
    rows.length === 0
      ? new Map<string, string>()
      : await reader.listIdentityNames(
          rows.map((r) => ({
            platform: r.platform,
            scopeId: r.scopeId,
            subjectId: r.subjectId,
          })),
          COUNT_READ_LIMIT,
        );
  if (!(names instanceof Map)) {
    throw new TypeError('identity names');
  }
  // prettier-ignore
  const all = html`<p><a href="${localUrl(dashboardPath(DASHBOARD_PATHS.identity))}">See all identity changes</a></p>`;
  return html`${
    rows.length === 0
      ? html`<p class="muted">No identity changes recorded yet.</p>`
      : html`<p class="muted">
            The latest ${IDENTITY_SHOWN}, newest first. Dates are Pacific.
          </p>
          ${identityChangesTable(rows, names)}`
  }
  ${all}`;
}

/** Runs one part of a card; a failure or the deadline gives undefined. Logs the class name only. */
async function part<T>(
  name: string,
  deadline: Promise<typeof TIMED_OUT>,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    const result = await Promise.race([run(), deadline]);
    if (result === TIMED_OUT) {
      logger.warn(`Dashboard home ${name} timed out`);
      return undefined;
    }
    return result;
  } catch (error) {
    logger.warn(
      `Dashboard home ${name} failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

/** The shared deadline: resolves TIMED_OUT after HOME_REPORTS_DEADLINE_MS, unref'd. */
function startDeadline(): {
  deadline: Promise<typeof TIMED_OUT>;
  stop: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), HOME_REPORTS_DEADLINE_MS);
    timer.unref();
  });
  return { deadline, stop: () => clearTimeout(timer) };
}

/** 'December': the open month and the one before need no year. */
const monthName = (p: Period): string => monthLabel(p).split(' ')[0];

/** Whole days from one group day to another. */
const daysBetween = (from: string, to: string): number =>
  dayjs.utc(to).diff(dayjs.utc(from), 'day');

const daysAgo = (days: number): string => {
  if (days <= 0) {
    return 'today';
  }
  return days === 1 ? 'yesterday' : `${days} days ago`;
};

/** 'built today 8:03 AM', or with the day once it is older. Pacific. */
function builtNote(builtAt: Date, now: Date): string {
  const at = tz(dayjs(builtAt));
  return pacificToday(builtAt) === pacificToday(now)
    ? `built today ${at.format('h:mm A')}`
    : `built ${at.format('MMM D, h:mm A')}`;
}

/** Every waiting host request; undefined with none. */
function requestsNeed(
  pending: EventRequest[] | undefined,
  now: Date,
): Need | undefined {
  if (pending === undefined) {
    return { unread: html`Event requests can't be counted right now.` };
  }
  if (pending.length === 0) {
    return undefined;
  }
  const one = pending.length === 1;
  // Oldest first, as they were read.
  const [oldest] = pending;
  const asked = daysAgo(
    daysBetween(pacificToday(oldest.createdAt), pacificToday(now)),
  );
  return {
    tone: 'now',
    title: `${countText(pending.length)} event ${one ? 'request' : 'requests'} waiting`,
    about: html`${one ? 'Asked' : 'Oldest asked'} ${asked} ·
    ${memberText(oldest.title)}`,
    href: localUrl(dashboardPath(DASHBOARD_PATHS.hostRequests)),
    label: one ? 'Review request' : 'Review requests',
  };
}

function promotionNeed(ready: number): Need | undefined {
  if (ready === 0) {
    return undefined;
  }
  let who = 'All';
  if (ready <= 2) {
    who = ready === 1 ? '' : 'Both';
  }
  const hosted = `${who === '' ? 'Hosted' : `${who} hosted`} ${PROMOTION_MIN_EVENTS} or more events in ${CANDIDATE_WINDOW_MONTHS} months`;
  return {
    tone: 'soon',
    title: `${countText(ready)} ${ready === 1 ? 'host' : 'hosts'} ready for promotion`,
    about: hosted,
    href: localUrl(dashboardPath(DASHBOARD_PATHS.hostPromotion)),
    label: 'Review',
  };
}

/** A month's no-shows still to do. */
interface MonthWork {
  period: Period;
  todo: number;
  held: number;
}

const workspaceUrl = (p: Period): SafeUrl =>
  localUrl(
    linkableMonthPath(DASHBOARD_PATHS.workspaceMonth, p) ??
      dashboardPath(DASHBOARD_PATHS.workspace),
  );

/** `others`: the moderators do this, not the viewer (leadership only). */
function openMonthNeed(
  work: MonthWork,
  others: boolean,
  /** Last month's, when this one row speaks for both: the menu's number, and how much of it is older. */
  last?: MonthWork,
): Need {
  const todo = work.todo + (last?.todo ?? 0);
  const onHold = work.held + (last?.held ?? 0);
  const held = onHold > 0 ? ` · ${onHold} more on hold` : '';
  const month = monthName(work.period);
  const from =
    last === undefined
      ? `${month} so far`
      : `${countText(work.todo)} in ${month} so far, ${countText(last.todo)} left from ${monthName(last.period)}`;
  return {
    tone: others ? 'soon' : 'now',
    title: `${countText(todo)} ${todo === 1 ? 'no-show' : 'no-shows'} to review`,
    about: `${from}${others ? ' · moderators are on it' : held}`,
    href: workspaceUrl(work.period),
    label: 'Open workspace',
  };
}

function lastMonthNeed(work: MonthWork, others: boolean, now: Date): Need {
  const month = monthName(work.period);
  // The month closed on the 1st of this one.
  const closed = daysAgo(Number(pacificToday(now).slice(8)) - 1);
  return {
    tone: others ? 'soon' : 'now',
    title: `${countText(work.todo)} ${work.todo === 1 ? 'no-show' : 'no-shows'} left from ${month}`,
    about: `The month closed ${closed}`,
    href: workspaceUrl(work.period),
    label: `Finish ${month}`,
  };
}

/**
 * Marks that our site and Meetup differ on. Only while their switch is on,
 * and only for a leader the live check confirms: a session that says so, or
 * a check that fails, is not enough. Never rejects.
 */
async function marksNeed(
  deps: Pick<DashboardPageDeps, 'noShowMarks' | 'isLeadership' | 'now'>,
  viewer: HomeViewer | undefined,
  deadline: Promise<typeof TIMED_OUT>,
): Promise<Need | undefined> {
  const { noShowMarks } = deps;
  if (!noShowMarks || viewer?.staffRoles?.includes('leadership') !== true) {
    return undefined;
  }
  const allowed = await part('no-show marks switch', deadline, async () => {
    return (
      (await noShowMarks.on()) &&
      (await leadershipOf(deps.isLeadership, viewer.userId)) === 'leader'
    );
  });
  if (allowed !== true) {
    return undefined;
  }
  // `null`: turned off in between. `undefined`: it could not be read.
  const waiting = await part(
    'no-show marks',
    deadline,
    async () =>
      (await noShowMarks.waiting(deps.now(), COUNT_READ_LIMIT)) ?? null,
  );
  if (waiting === undefined) {
    return {
      unread: html`No-show marks to decide can't be counted right now.`,
    };
  }
  if (!waiting?.oldest) {
    return undefined;
  }
  const { count, oldest } = waiting;
  return {
    tone: 'soon',
    title: `${countText(count)} no-show ${count === 1 ? 'mark' : 'marks'} to decide`,
    about: 'Our site and Meetup say different things',
    href: localUrl(
      `${monthPath(DASHBOARD_PATHS.workspaceMonth, oldest)}#marks`,
    ),
    label: 'Decide',
  };
}

function suspensionsNeed(
  ending: { count: number; first: string | undefined } | 'unknown',
): Need | undefined {
  if (ending === 'unknown') {
    return {
      unread: html`Suspensions ending this week can't be counted right now.`,
    };
  }
  if (ending.count === 0) {
    return undefined;
  }
  const one = ending.count === 1;
  const day =
    ending.first === undefined
      ? ''
      : dayjs.utc(ending.first).format('ddd, MMM D');
  return {
    tone: 'soon',
    title: `${countText(ending.count)} ${one ? 'suspension ends' : 'suspensions end'} this week`,
    about: `${one ? 'Ends' : 'The first ends'} ${day}`,
    href: localUrl(dashboardPath(DASHBOARD_PATHS.suspensions)),
    label: 'View',
  };
}

function identityNeed(changes: MenuCount): Need | undefined {
  if (changes === 'unknown') {
    return { unread: html`Name and photo changes can't be counted right now.` };
  }
  if (changes === 0) {
    return undefined;
  }
  return {
    tone: 'calm',
    title: `${countText(changes)} name or photo ${changes === 1 ? 'change' : 'changes'} since yesterday`,
    about: 'Nothing to do unless one looks wrong',
    href: localUrl(dashboardPath(DASHBOARD_PATHS.identity)),
    label: 'Look',
  };
}

/** A month's two summaries; undefined when they could not be read. */
type MonthMetas =
  { noShow?: SnapshotMeta; hallOfFame?: SnapshotMeta } | undefined;

/** Leadership's three numbers. One that is not there says so, never 0. */
function groupCard(
  deps: Pick<DashboardPageDeps, 'retentionReady'>,
  open: MonthMetas,
): SafeHtml {
  const tile = (value: string, label: SafeHtml | string) =>
    html`<div class="stat">
      <dt>${label}</dt>
      <dd>${value}</dd>
    </div>`;
  const NONE = '–';
  const fame = open?.hallOfFame;
  const missing =
    open === undefined ? 'unavailable right now' : 'not built yet';
  const hosts = num(fame?.summary, 'hosts');
  const events = num(fame?.summary, 'events');
  const ready = deps.retentionReady?.();
  const back =
    ready === undefined ? undefined : percent(headlines(ready).second90.rate);
  // prettier-ignore
  const retention = html`<a href="${localUrl(dashboardPath(DASHBOARD_PATHS.retention))}">open Retention</a>`;
  return html`<div class="card home-group">
    <details class="home-info">
      <summary>
        <h2>The group this month</h2>
        <span class="i" aria-hidden="true">i</span
        ><span class="sr-only">What these numbers mean</span>
      </summary>
      <p class="muted">
        Events and hosts are this month so far, as Hall of Fame counts them. A
        new host is hosting for the first time. Came back is the share of people
        who attended a second event within 90 days of their first, over the
        latest 12 months old enough to tell.
      </p>
    </details>
    <dl class="stats">
      ${
        fame === undefined
          ? html`${tile(NONE, `events, ${missing}`)}${tile(NONE, `hosts, ${missing}`)}`
          : html`${tile(`${events}`, events === 1 ? 'event' : 'events')}${tile(
              `${hosts}`,
              `${hosts === 1 ? 'host' : 'hosts'}, ${num(fame.summary, 'newHosts')} new`,
            )}`
      }${
        back === undefined
          ? tile(NONE, html`came back, ${retention}`)
          : tile(`${back}%`, 'came back')
      }
    </dl>
  </div>`;
}

/**
 * The Home page: what needs this person, then the group's numbers
 * (leadership), then the months' reports and the lists, folded. Which
 * version is shown follows the session's roles, as the header's badges do;
 * it only picks the order of links every staff member has. The two hosting
 * rows keep their own live check. Reads summaries, counts and meta only,
 * never a full report payload. Never rejects: each part degrades on its
 * own, and a count that failed says so and is never a 0.
 */
export async function renderHomeReports(
  deps: Pick<
    DashboardPageDeps,
    | 'now'
    | 'snapshots'
    | 'identity'
    | 'workspace'
    | 'suspensions'
    | 'eventRequests'
    | 'promotionReady'
    | 'promotedHosts'
    | 'retentionReady'
    | 'isLeadership'
    | 'hostingPathOn'
    | 'newAnswers'
    | 'memberNames'
    | 'viewerMeetupId'
    | 'newHosts'
    | 'noShowMarks'
  >,
  /** The signed-in staff member; left out, nothing for leadership is shown. */
  viewer?: HomeViewer,
  /** The counts every page shares; made here only when Home stands alone. */
  shared: SharedCounts = createMenuCounts(deps),
): Promise<HomeReports | undefined> {
  const { deadline, stop } = startDeadline();
  try {
    const now = deps.now();
    const leader = viewer?.staffRoles?.includes('leadership') === true;
    const others = leader && viewer?.staffRoles?.includes('moderator') !== true;
    const open = periodOf(now);
    const finished = previousPeriod(open);
    const months = [open, finished];
    // One lookup, shared; a rejection reaches each month's own catch.
    const snapshotsOnce = Promise.resolve().then(() => deps.snapshots());
    snapshotsOnce.catch(() => undefined);
    // The aggregate reads oldest first.
    const workspaceMonths = [finished, open].filter((p) =>
      isWorkspaceMonth(p, now),
    );
    const pendingRead: Promise<EventRequest[] | undefined> = part(
      'host requests',
      deadline,
      async () =>
        (await deps.eventRequests()).listByStatus(
          ['pending'],
          PENDING_READ,
          'oldest',
          COUNT_READ_LIMIT,
        ),
    );
    const [
      workspace,
      metas,
      pending,
      identity,
      ending,
      changes,
      ready,
      hosting,
      marks,
    ] = await Promise.all([
      part('workspace', deadline, () => readWorkspace(deps, workspaceMonths)),
      Promise.all(
        months.map((p) =>
          part(`${periodKey(p)} reports`, deadline, async () => {
            const snapshots = await snapshotsOnce;
            const [noShow, hallOfFame] = await Promise.all([
              snapshots.getCurrentMeta('no_show', p),
              snapshots.getCurrentMeta('hall_of_fame', p),
            ]);
            return { noShow, hallOfFame };
          }),
        ),
      ),
      pendingRead,
      part('identity', deadline, () => identityBody(deps)),
      // Each waits MENU_COUNTS_DEADLINE_MS at most.
      shared.suspensions(),
      shared.identity(),
      // undefined: the list is not here yet, which is no failure.
      shared.hostPromotion(),
      hostingNeeds(deps, viewer, pendingRead, deadline),
      marksNeed(deps, viewer, deadline),
    ]);

    const sections = months.map((p) => {
      return workspaceMonths.some((m) => periodKey(m) === periodKey(p))
        ? workspaceSection(p, workspace)
        : undefined;
    });
    const [openWork, lastWork] = sections.map((ws, i) => {
      return ws?.todo
        ? { period: months[i], todo: ws.todo, held: ws.held ?? 0 }
        : undefined;
    });
    const workspaceUnread: Need[] =
      workspace === undefined && workspaceMonths.length > 0
        ? [{ unread: html`No-shows to review can't be counted right now.` }]
        : [];
    const openRow =
      openWork &&
      openMonthNeed(openWork, others, leader ? lastWork : undefined);
    const lastRow = lastWork && lastMonthNeed(lastWork, others, now);
    const needs = (
      leader
        ? [
            hosting.some((n) => !isUnread(n) && n.allRequests)
              ? undefined
              : requestsNeed(pending, now),
            ...hosting,
            ready === 'unknown'
              ? {
                  unread: html`Hosts ready for promotion can't be counted right
                  now.`,
                }
              : promotionNeed(ready ?? 0),
            ...workspaceUnread,
            // One line on no-shows, both months in it.
            openRow ?? lastRow,
            marks,
          ]
        : [
            ...workspaceUnread,
            openRow,
            lastRow,
            suspensionsNeed(ending),
            identityNeed(changes),
          ]
    ).filter((n): n is Need => n !== undefined);
    // Until the promotion list is there to count, a plain way to it.
    const promotionUrl = localUrl(dashboardPath(DASHBOARD_PATHS.hostPromotion));
    // prettier-ignore
    const promotionLink = leader && ready === undefined
      ? html`<p class="needs-answered-line"><a href="${promotionUrl}">See who is ready for promotion</a></p>`
      : '';
    const { card: needsCard, note } = needsYou(needs, promotionLink);

    const monthSections = months.map((p, i) => {
      const ws = sections[i];
      const read = metas[i];
      const built = read?.noShow;
      let reportsNote = 'not built yet';
      if (read === undefined) {
        reportsNote = 'unavailable';
      } else if (built && read.hallOfFame) {
        reportsNote = builtNote(built.builtAt, now);
      }
      return collapsible({
        summary: p === open ? `${monthName(p)} reports` : monthName(p),
        meta:
          p === open || ws?.todo === undefined
            ? reportsNote
            : `${ws.todo} to do`,
        body: html`${ws ? ws.body : ''}
          <h3>Reports</h3>
          ${
            read === undefined
              ? UNAVAILABLE
              : reportsBody(p, read.noShow, read.hallOfFame, now)
          }`,
      });
    });
    const requests = hostRequestsSection(pending);
    const counts: MenuCounts = {
      ...(workspaceMonths.length === 0
        ? {}
        : {
            workspace:
              workspace === undefined
                ? 'unknown'
                : workspaceCount(workspace.counts, open),
          }),
      suspensions: ending === 'unknown' ? ending : ending.count,
      identity: changes,
      hostRequests: pending?.length ?? 'unknown',
      ...(ready === undefined ? {} : { hostPromotion: ready }),
    };
    return {
      note,
      counts,
      cards: html`${needsCard}${leader ? groupCard(deps, metas[0]) : ''}
        <div class="card home-folds">
          <h2>Months</h2>
          ${monthSections}
        </div>
        <div class="card home-folds">
          <h2>Lists</h2>
          ${collapsible({
            summary: 'Host requests',
            meta: requests.meta,
            body: requests.body,
          })}
          ${collapsible({
            summary: 'Latest identity changes',
            body: identity ?? UNAVAILABLE,
          })}
        </div>`,
    };
  } catch (error) {
    logger.warn(
      `Dashboard home reports failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  } finally {
    stop();
  }
}

/**
 * The Settings page's job card: the Wrapped backfill. `view` carries the
 * CSRF token for the card's own forms and the `?backfill=` notice code its
 * POSTs redirect back with. Never rejects: the card degrades on its own.
 */
export async function renderSettingsCards(
  deps: Pick<DashboardPageDeps, 'wrappedBackfill'>,
  view: Partial<HomeReportsView> = {},
): Promise<SafeHtml> {
  const { deadline, stop } = startDeadline();
  try {
    return await card('wrapped backfill', deadline, () =>
      wrappedBackfillCard(deps, view),
    );
  } finally {
    stop();
  }
}
