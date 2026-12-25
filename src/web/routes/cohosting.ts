/**
 * Co-hosting, for leadership: every co-host request and where it stands,
 * the most urgent first, and how many people are at each step of the
 * hosting path. Leadership only, checked live before anything is read.
 * Behind `hosting-path`.
 *
 * Reading only: no form, no write, no Discord message, no Meetup call.
 * Leadership comments on the request's own page. The messages are the same
 * conversation as there. The forms for the volunteer's note and for comments
 * say that the 1.5 Leadership Team can read them.
 */
import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';

import { isStuck } from '../../lib/hostingPath/changeHosts.js';
import {
  OverviewRow,
  REQUEST_LISTS,
  RequestList,
  URGENCY_RULE,
  isComing,
  lapsedHere,
  listsOf,
  peopleAtSteps,
} from '../../lib/hostingPath/cohostOverview.js';
import { EVENTS_NEEDED, PathStep } from '../../lib/hostingPath/progress.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import {
  CohostDetails,
  MAX_REQUESTS_READ,
  PostgresCohostOverviewRepository,
  STEPS_MONTHS,
  StepCounts,
} from '../../lib/repositories/postgresCohostOverviewRepository.js';
import { notThereOrNone } from '../../lib/noShows/attendance.js';
import { tz } from '../../util/timezone.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { askedAgo, plural, requestLink } from '../host/cohostKit.js';
import { statusOf } from '../host/cohostRequest.js';
import { conversation } from '../host/cohostThread.js';
import { SafeHtml, html, localUrl, memberText, pageLink } from '../html.js';
import {
  dashboardPage,
  loadOptional,
  notFound,
  pacificDate,
  pacificDateTime,
} from '../pageKit.js';
import { pageNav, parsePage } from '../paging.js';
import { collapsible } from '../ui/index.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { leadershipOf } from './workspaceActions.js';

export const COHOSTING_PAGE_SIZE = 25;
/** The audit reads Meetup hourly: older than this, the page says so. */
export const EVENTS_STALE_MS = 3 * 60 * 60 * 1000;

export interface CohostingDeps {
  /** Absent in tests without it. Rejects when Postgres cannot answer. */
  cohostOverview?: () => Promise<
    Pick<
      PostgresCohostOverviewRepository,
      'requests' | 'details' | 'lookingForCohost' | 'steps'
    >
  >;
}

const TITLE = 'Co-hosting';
const PAGE_PATH = dashboardPath(DASHBOARD_PATHS.cohosting);

const LIST_LABELS: Record<RequestList, string> = {
  open: 'Open',
  accepted: 'Accepted',
  closed: 'Closed',
};
const LIST_ORDER: Record<RequestList, string> = {
  open: URGENCY_RULE,
  accepted: 'The next event comes first, past events last.',
  closed: 'The last one to close comes first.',
};
const NOTHING: Record<RequestList, string> = {
  open: 'No request is open right now.',
  accepted: 'Nobody has been accepted yet.',
  closed: 'No request has closed yet.',
};

const STEP_TEXT: Record<PathStep, [name: string, about: string]> = {
  attend: [`Attend ${EVENTS_NEEDED} events`, '1 or 2 so far'],
  quiz: ['Guide and quiz', 'not passed yet'],
  cohost: ['Co-host an event', 'ready to co-host'],
  feedback: ['Co-host feedback', 'waiting for an answer'],
  request: ['Their own event', 'can ask for one'],
};

function card(res: Response, status: number, body: SafeHtml): void {
  dashboardPage(res, {
    title: TITLE,
    status,
    body: html`<div class="card">
      <h1>${TITLE}</h1>
      ${body}
    </div>`,
  });
}

/** 'Sat, Oct 10', with the year when it is not this one. */
function dayOf(value: string, now: Date): string {
  const day = tz(dayjs(value));
  return day.format(
    day.year() === tz(dayjs(now)).year() ? 'ddd, MMM D' : 'ddd, MMM D, YYYY',
  );
}

/** "Sample Raj", "Sample Raj or Sample Lin", "A, B or C". */
function whoAnswers({ hosts, request }: CohostDetails): SafeHtml {
  const names = hosts
    .filter((h) => h.id !== request.meetupMemberId && h.name !== '')
    .map((h) => memberText(h.name));
  if (names.length === 0) {
    return html`a host of the event`;
  }
  return html`${names.map((name, i) => {
    if (i === 0) {
      return html`${name}`;
    }
    return i === names.length - 1 ? html` or ${name}` : html`, ${name}`;
  })}`;
}

/** The pill, and one sentence on where the request stands. */
function standing(
  row: OverviewRow,
  details: CohostDetails,
  now: Date,
): { badge: SafeHtml; text: SafeHtml } {
  const coming = isComing(row, now);
  const unfinished =
    row.status === 'needs_hand' ||
    row.status === 'accepting' ||
    row.status === 'removing';
  if (unfinished && !coming) {
    return {
      badge: html`<span class="badge neutral">Closed</span>`,
      text: row.missing
        ? html`The change on Meetup did not finish.`
        : html`The change on Meetup did not finish before the event started or
          was cancelled.`,
    };
  }
  const { badge, text } = statusOf(
    row,
    lapsedHere(row, now),
    isStuck(row, now),
  );
  if (row.status === 'pending' && !lapsedHere(row, now)) {
    return { badge, text: html`Waiting for ${whoAnswers(details)}.` };
  }
  if (row.status === 'needs_hand' && row.leaving === null) {
    return {
      badge,
      text: html`A host said yes, but the change on Meetup did not finish. A
      host has to check it.`,
    };
  }
  if (row.status === 'accepted' && row.missing) {
    return { badge, text: html`A host said yes.` };
  }
  if (row.status === 'accepted' && !coming) {
    return {
      badge,
      text: row.event?.gone
        ? html`The event was cancelled.`
        : html`The event has started.`,
    };
  }
  return { badge, text: html`${text}` };
}

/** The request page's conversation, closed; '' when nobody wrote anything. */
function messagesFold(
  row: OverviewRow,
  details: CohostDetails,
  now: Date,
): SafeHtml | '' {
  const { request, comments, olderComments, answer, hosts } = details;
  const count =
    (request.note ? 1 : 0) +
    (request.decisionNote ? 1 : 0) +
    comments.length +
    olderComments;
  if (count === 0) {
    return '';
  }
  // That page knows the hosts of a coming event only.
  const event = isComing(row, now) ? { hosts } : undefined;
  return collapsible({
    summary: html`Messages (${count})<span class="sr-only">
        with ${memberText(request.memberName)}</span
      >`,
    body: html`${
        olderComments === 0
          ? ''
          : html`<p class="muted">
              ${plural(olderComments, 'older comment is', 'older comments are')}
              not shown here. Read everything on the request's page.
            </p>`
      }
      ${conversation({ request, event }, comments, answer)}
      <p>
        <a href="${requestLink(row.id)}">Comment on the request's page</a>
      </p>`,
  });
}

function requestRow(
  row: OverviewRow,
  details: CohostDetails,
  now: Date,
): SafeHtml {
  const { badge, text } = standing(row, details, now);
  const { event } = row;
  const asked = askedAgo(row.createdAt, now);
  return html`<div class="rq">
    <div class="rq-head">
      <h2>
        <a href="${requestLink(row.id)}"
          >${memberText(details.request.memberName)}</a
        >
      </h2>
      ${badge}
    </div>
    <p>
      ${
        event === undefined
          ? html`<span class="muted"
              >${
                row.missing
                  ? html`The bot can't find this event`
                  : html`An event the bot has not read yet`
              },
              ${asked}</span
            >`
          : html`${memberText(event.title)} ·
              <span class="muted"
                >${dayOf(event.dateTime, now)}${event.gone ? ' (cancelled)' : ''},
                ${asked}</span
              >`
      }
    </p>
    <p>${text}</p>
    ${messagesFold(row, details, now)}
  </div>`;
}

function listTabs(
  lists: Record<RequestList, OverviewRow[]>,
  selected: RequestList,
): SafeHtml {
  return html`<nav class="pager choices" aria-label="Requests">
    ${REQUEST_LISTS.map((list) => {
      const text = `${LIST_LABELS[list]} (${lists[list].length})`;
      return list === selected
        ? html`<strong aria-current="page">${text}</strong>`
        : html`<a
            href="${pageLink(PAGE_PATH, {
              show: list === 'open' ? undefined : list,
            })}"
            >${text}</a
          >`;
    })}
  </nav>`;
}

function stepsCard(read: { ok: true; value: StepCounts } | { ok: false }) {
  const said = html`<p class="muted">
    What co-hosts said is on
    <a href="${localUrl(dashboardPath(DASHBOARD_PATHS.newHosts))}">New hosts</a
    >.
  </p>`;
  if (!read.ok) {
    return html`<div class="card">
      <h2>People at each step</h2>
      <p class="note attn">
        How many people are at each step can't be read right now. Try again in a
        few minutes.
      </p>
      ${said}
    </div>`;
  }
  const counts = peopleAtSteps(read.value.groups);
  return html`<div class="card">
    <h2>People at each step</h2>
    <ol class="step-counts">
      ${(Object.keys(STEP_TEXT) as PathStep[]).map(
        (step) =>
          html`<li>
            <b>${counts[step]}</b><strong>${STEP_TEXT[step][0]}</strong
            ><span>${STEP_TEXT[step][1]}</span>
          </li>`,
      )}
    </ol>
    <p class="muted">
      People who came to an event in the last ${STEPS_MONTHS} months, as of
      ${pacificDate(read.value.asOf)}. Experienced hosts are not counted.
    </p>
    ${said}
  </div>`;
}

/** GET /dashboard/hosts/cohosting (Leadership only, checked live). */
export function registerCohostingRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'isLeadership' | 'hostingPathOn' | 'cohostOverview'
  >,
): void {
  router.get(DASHBOARD_PATHS.cohosting, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // The flag before the role, as on New hosts: switched off, the page is
    // not found for everyone, and nothing else is asked.
    const { cohostOverview } = deps;
    if (
      !deps.hostingPathOn ||
      !cohostOverview ||
      !(await deps.hostingPathOn())
    ) {
      notFound(res);
      return;
    }
    // Live, and before any read. A check that fails counts as not leadership.
    if ((await leadershipOf(deps.isLeadership, session.userId)) !== 'leader') {
      card(
        res,
        403,
        html`<p>Only the 1.5 Leadership Team can see this page.</p>`,
      );
      return;
    }
    const query = req.query as Record<string, unknown>;
    const selected =
      REQUEST_LISTS.find((list) => list === query.show) ?? 'open';
    const page = parsePage(query.page);

    const [read, steps] = await Promise.all([
      loadOptional('co-host requests', async () => {
        const store = await cohostOverview();
        const found = await store.requests();
        const lists = listsOf(found.rows, found.now);
        const from = (page - 1) * COHOSTING_PAGE_SIZE;
        const shown = lists[selected].slice(from, from + COHOSTING_PAGE_SIZE);
        return {
          ...found,
          lists,
          shown,
          hasNext: lists[selected].length > from + COHOSTING_PAGE_SIZE,
          details: await store.details(shown.map((row) => row.id)),
        };
      }),
      loadOptional('hosting path steps', async () =>
        (await cohostOverview()).steps((await notThereOrNone())?.pairs()),
      ),
    ]);
    if (!read.ok) {
      card(
        res,
        503,
        html`<p class="note attn">
          The co-host requests can't be read right now. This does not mean that
          nobody is waiting. Try again in a few minutes.
        </p>`,
      );
      return;
    }
    const { now, eventsReadAt, lists, shown, details, more, hasNext } =
      read.value;

    let list: SafeHtml;
    if (lists[selected].length === 0) {
      // Only said when it could be read; the request part stands without it.
      const looking =
        selected === 'open'
          ? await loadOptional('events open to co-hosts', async () =>
              (await cohostOverview()).lookingForCohost(now),
            )
          : undefined;
      let events = '';
      if (looking?.ok) {
        events =
          looking.value === 1
            ? ' 1 coming event is looking for a co-host.'
            : ` ${looking.value} coming events are looking for a co-host.`;
      }
      list = html`<p>${NOTHING[selected]}${events}</p>`;
    } else if (shown.length === 0) {
      list = html`<p>Nothing on this page of the list.</p>`;
    } else {
      list = html`<p class="muted">${LIST_ORDER[selected]}</p>
        ${shown.map((row) => {
          const found = details.get(row.id);
          return found === undefined ? '' : requestRow(row, found, now);
        })}`;
    }
    const stale =
      eventsReadAt === undefined ||
      now.getTime() - eventsReadAt.getTime() > EVENTS_STALE_MS;
    dashboardPage(res, {
      title: TITLE,
      body: html`<div class="card">
          <h1>${TITLE}</h1>
          <p class="muted">
            People asking to co-host, and where each request is. The event's
            hosts answer. Leadership can read the messages here, and comment on
            the request's own page.
          </p>
          ${
            stale
              ? html`<p class="note attn">
                  ${
                    eventsReadAt === undefined
                      ? 'The events have not been read from Meetup yet'
                      : `The events were last read from Meetup on ${pacificDateTime(eventsReadAt)}`
                  },
                  so a date, a host or a cancelled event may be missing here.
                </p>`
              : ''
          }
          ${listTabs(lists, selected)} ${list}
          ${
            page > 1 || hasNext
              ? pageNav(PAGE_PATH, page, hasNext, {
                  show: selected === 'open' ? undefined : selected,
                })
              : ''
          }
          ${
            more
              ? html`<p class="muted">
                  Only the newest ${MAX_REQUESTS_READ} requests are listed and
                  counted.
                </p>`
              : ''
          }
        </div>
        ${stepsCard(steps)}`,
    });
  }) as RequestHandler);
}
