/**
 * New hosts, for leadership: everyone who has co-hosted lately but never
 * hosted on their own, with what their co-hosts said about each event.
 * Leadership only, checked live before anything is read; for anyone else
 * nothing about these people is read at all. Behind `hosting-path`.
 */
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { countsAsHosted } from '../../lib/helpers/countedEvents.js';
import {
  NEW_HOST_UNTIL_HOSTED,
  type HostRecord,
  type HostedWith,
  type NewHosts,
} from '../../lib/hostingPath/newHost.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import type { EventRequest } from '../../lib/repositories/postgresEventRequestRepository.js';
import type {
  FeedbackAsk,
  RecentAnswer,
} from '../../lib/repositories/postgresFeedbackRepository.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import { HOST_BASE } from '../host/hostSession.js';
import { memberLink } from '../links.js';
import { dashboardPage, notFound, pacificDate } from '../pageKit.js';
import { queueRequestTarget } from '../requestLink.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { resultNotice } from './hostRequests.js';
import { newHostBox } from './newHostBox.js';
import { leadershipOf } from './workspaceActions.js';

const logger = new Logger({ name: 'dashboard' });

/** How far back a co-hosted event puts someone on the page. */
export const NEW_HOSTS_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the page and staff Home read, on DashboardPageDeps. */
export interface NewHostsDeps {
  /**
   * The live past events from a date on, with their hosts (the snapshot).
   * Rejects when it cannot be read. Absent in tests without it.
   */
  recentEvents?: (since: Date) => Promise<HostedWith[]>;
  /**
   * Who answered about whom after a date, without what was said: staff
   * Home's count, and who this page lists as answered this week. Rejects when
   * Postgres cannot answer. Absent in tests without it.
   */
  newAnswers?: (since: Date) => Promise<RecentAnswer[]>;
  /** Names by Meetup id, for staff Home's row. Rejects when unreadable. */
  memberNames?: () => Promise<Map<string, string>>;
}

export interface NewHostRow {
  memberId: string;
  /** Everything asked about them, newest event first. */
  asks: FeedbackAsk[];
  /** The latest event they co-hosted. */
  latest: HostedWith;
}

/**
 * New hosts who co-hosted one of `events`, latest event first. Counted
 * events with more than one host only. Someone without a record is left
 * out: never a New host from a read that is missing.
 */
export function newHostRows(
  events: HostedWith[],
  records: Map<string, HostRecord>,
  asks: FeedbackAsk[],
): NewHostRow[] {
  const latest = new Map<string, HostedWith>();
  events
    .filter((event) => countsAsHosted(event) && event.hostIds.length > 1)
    .forEach((event) => {
      event.hostIds.forEach((id) => {
        const known = latest.get(id);
        if (known === undefined || event.dateTime > known.dateTime) {
          latest.set(id, event);
        }
      });
    });
  return [...latest.entries()]
    .filter(([id]) => records.get(id)?.newHost === true)
    .map(([memberId, event]) => ({
      memberId,
      asks: asks.filter((ask) => ask.aboutId === memberId),
      latest: event,
    }))
    .sort(
      (a, b) =>
        b.latest.dateTime.localeCompare(a.latest.dateTime) ||
        a.memberId.localeCompare(b.memberId),
    );
}

/**
 * The waiting requests whose host is a New host, by request id. Staff Home
 * does not draw this yet (it has no approved picture); the logic is here
 * for when it does. No record: not marked.
 */
export function requestsFromNewHosts(
  pending: EventRequest[],
  records: Map<string, HostRecord>,
): Set<string> {
  return new Set(
    pending
      .filter((r) => records.get(r.meetupMemberId)?.newHost === true)
      .map((r) => r.id),
  );
}

export type NewHostsRead =
  | { kind: 'off' }
  | { kind: 'unavailable' }
  | {
      kind: 'ok';
      rows: NewHostRow[];
      found: NewHosts;
      /** false: the answers could not be read; every row's asks are empty. */
      feedbackRead: boolean;
    };

/**
 * The New hosts and what was asked about them, without the viewer. Only
 * for a viewer already known to be in leadership, with the feature on, and
 * with a Meetup id of their own (without one they could not be left out).
 * Never rejects.
 */
export async function readNewHosts(
  deps: Pick<DashboardPageDeps, 'recentEvents' | 'newHosts' | 'feedback'>,
  viewerMeetupId: string,
  now: Date,
): Promise<NewHostsRead> {
  if (!deps.recentEvents || !deps.newHosts || !deps.feedback) {
    return { kind: 'off' };
  }
  let rows: NewHostRow[];
  let found: NewHosts | undefined;
  try {
    const events = (
      await deps.recentEvents(new Date(now.getTime() - NEW_HOSTS_DAYS * DAY_MS))
    ).filter((event) => countsAsHosted(event) && event.hostIds.length > 1);
    // Nothing about the viewer themselves is read.
    const ids = [...new Set(events.flatMap((event) => event.hostIds))].filter(
      (id) => id !== viewerMeetupId,
    );
    found = await deps.newHosts(ids);
    if (found === undefined) {
      return { kind: 'off' };
    }
    // And they are never listed, whatever came back.
    rows = newHostRows(events, found.records, []).filter(
      (row) => row.memberId !== viewerMeetupId,
    );
  } catch (error: unknown) {
    logger.warn(
      `New hosts read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { kind: 'unavailable' };
  }
  try {
    const asks =
      rows.length === 0
        ? []
        : await (await deps.feedback()).about(rows.map((row) => row.memberId));
    return {
      kind: 'ok',
      found,
      feedbackRead: true,
      rows: rows.map((row) => ({
        ...row,
        asks: asks.filter((ask) => ask.aboutId === row.memberId),
      })),
    };
  } catch (error: unknown) {
    logger.warn(
      `Feedback read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { kind: 'ok', found, feedbackRead: false, rows };
  }
}

/** As long as staff Home calls an answer new (home.ts NEW_ANSWER_DAYS). */
export const ANSWERED_DAYS = 7;

type AnsweredRead =
  | { kind: 'unavailable' }
  | { kind: 'ok'; people: { memberId: string; asks: FeedbackAsk[] }[] };

/**
 * People with an answer in the last ANSWERED_DAYS who are not on the list
 * (they have since hosted alone, or reached the hosted count): so every
 * answer staff Home counts can be read here. Never the viewer, as the one
 * asked about or the one who answered. Only for a leader. Never rejects.
 */
async function answeredThisWeek(
  deps: Pick<DashboardPageDeps, 'newAnswers' | 'feedback'>,
  viewerMeetupId: string,
  listed: ReadonlySet<string>,
  now: Date,
): Promise<AnsweredRead> {
  if (!deps.newAnswers || !deps.feedback) {
    return { kind: 'ok', people: [] };
  }
  const since = now.getTime() - ANSWERED_DAYS * DAY_MS;
  try {
    const ids = [
      ...new Set(
        (await deps.newAnswers(new Date(since)))
          .filter(
            (answer) =>
              answer.aboutId !== viewerMeetupId &&
              answer.askedId !== viewerMeetupId &&
              !listed.has(answer.aboutId),
          )
          .map((answer) => answer.aboutId),
      ),
    ];
    if (ids.length === 0) {
      return { kind: 'ok', people: [] };
    }
    const asks = (await (await deps.feedback()).about(ids)).filter(
      (ask) =>
        ask.answer !== null &&
        ask.answeredAt !== null &&
        ask.answeredAt.getTime() > since &&
        ask.aboutId !== viewerMeetupId &&
        ask.askedId !== viewerMeetupId,
    );
    return {
      kind: 'ok',
      people: ids
        .map((memberId) => ({
          memberId,
          asks: asks.filter((ask) => ask.aboutId === memberId),
        }))
        .filter((person) => person.asks.length > 0),
    };
  } catch (error: unknown) {
    logger.warn(
      `This week's answers read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { kind: 'unavailable' };
  }
}

/** The `?result=` codes the Ask buttons on this page can come back with. */
function pageNotice(code: unknown): SafeHtml | '' {
  return typeof code === 'string' &&
    (code.startsWith('feedback-') ||
      code === 'not-leadership' ||
      code === 'leadership-unavailable' ||
      code === 'invalid')
    ? resultNotice(code)
    : '';
}

const NO_RECORDS: NewHosts = {
  records: new Map(),
  names: new Map(),
  asOf: new Date(0),
};

const FILTERS = ['not-yet', 'no-answer'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABELS: Record<Filter, string> = {
  'not-yet': 'Not yet',
  'no-answer': 'No answer',
};

const filterOf = (value: unknown): Filter | undefined =>
  FILTERS.find((filter) => filter === value);

/** The answer given last about someone; undefined when nobody has answered. */
function latestAnswer(asks: FeedbackAsk[]): FeedbackAsk | undefined {
  return asks
    .filter((ask) => ask.answer !== null)
    .sort(
      (a, b) => (b.answeredAt?.getTime() ?? 0) - (a.answeredAt?.getTime() ?? 0),
    )[0];
}

function matches(row: NewHostRow, filter: Filter): boolean {
  const latest = latestAnswer(row.asks);
  if (filter === 'not-yet') {
    return latest?.answer === 'not-yet';
  }
  return latest === undefined;
}

const pagePath = () => dashboardPath(DASHBOARD_PATHS.newHosts);
function pageLinkOf(filter: Filter | undefined): string {
  return filter === undefined ? pagePath() : `${pagePath()}?show=${filter}`;
}

/** All · Not yet · No answer. Counts by answer only where the answers were read. */
function filterChips(
  read: Extract<NewHostsRead, { kind: 'ok' }>,
  selected: Filter | undefined,
): SafeHtml {
  const chip = (filter: Filter | undefined, text: string): SafeHtml => {
    if (filter === selected) {
      return html`<a href="${localUrl(pageLinkOf(filter))}" aria-current="page"
        ><strong>${text}</strong></a
      >`;
    }
    return html`<a href="${localUrl(pageLinkOf(filter))}">${text}</a>`;
  };
  return html`<nav class="status-filter" aria-label="Latest answer">
    ${chip(undefined, `All (${read.rows.length})`)}
    ${FILTERS.map((filter) =>
      chip(
        filter,
        read.feedbackRead
          ? `${FILTER_LABELS[filter]} (${read.rows.filter((row) => matches(row, filter)).length})`
          : FILTER_LABELS[filter],
      ),
    )}
  </nav>`;
}

function requestLine(
  memberId: string,
  /** Each host's oldest waiting request; undefined: the requests were not read. */
  waiting: Map<string, string> | undefined,
): SafeHtml | '' {
  if (waiting === undefined) {
    return '';
  }
  const requestId = waiting.get(memberId);
  return requestId === undefined
    ? html`<span class="muted">No request waiting</span>`
    : html`<a href="${localUrl(queueRequestTarget(requestId))}"
        >See their request</a
      >`;
}

function personCard(
  row: NewHostRow,
  read: Extract<NewHostsRead, { kind: 'ok' }>,
  waiting: Map<string, string> | undefined,
  csrf: string,
  now: Date,
): SafeHtml {
  const record = read.found.records.get(row.memberId);
  const count = record?.hosted.length ?? 0;
  return html`<div class="nh-person">
    <div class="nh-head">
      <div>
        <strong
          >${memberLink({
            id: row.memberId,
            name: read.found.names.get(row.memberId) ?? 'A member',
          })}</strong
        >
        <span class="muted"
          >Co-hosted ${count} ${count === 1 ? 'event' : 'events'}</span
        >
      </div>
      ${requestLine(row.memberId, waiting)}
    </div>
    ${newHostBox(
      row.memberId,
      record,
      read.found.names,
      read.found.asOf,
      {
        asks: read.feedbackRead ? row.asks : 'unavailable',
        csrf,
        now,
        returnTo: 'new-hosts',
      },
      { bare: true },
    )}
  </div>`;
}

/**
 * Someone no longer a New host, with this week's answers about them. No
 * hosting record is passed, so the box lists only what was answered and
 * offers no Ask button.
 */
function answeredCard(
  person: { memberId: string; asks: FeedbackAsk[] },
  names: NewHosts['names'],
  waiting: Map<string, string> | undefined,
  csrf: string,
  now: Date,
): SafeHtml {
  return html`<div class="nh-person">
    <div class="nh-head">
      <div>
        <strong
          >${memberLink({
            id: person.memberId,
            name: names.get(person.memberId) ?? 'A member',
          })}</strong
        >
      </div>
      ${requestLine(person.memberId, waiting)}
    </div>
    ${newHostBox(
      person.memberId,
      undefined,
      names,
      undefined,
      { asks: person.asks, csrf, now },
      { bare: true },
    )}
  </div>`;
}

function denied(res: Response): void {
  dashboardPage(res, {
    title: 'New hosts',
    status: 403,
    body: html`<div class="card">
      <h1>New hosts</h1>
      <p>Only the 1.5 Leadership Team can see this page.</p>
    </div>`,
  });
}

/** GET /dashboard/hosts/new (Leadership only, checked live). */
export function registerNewHostRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    | 'now'
    | 'isLeadership'
    | 'eventRequests'
    | 'recentEvents'
    | 'newHosts'
    | 'feedback'
    | 'viewerMeetupId'
    | 'hostingPathOn'
    | 'newAnswers'
  >,
): void {
  router.get(DASHBOARD_PATHS.newHosts, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // The flag before the role: switched off, the page is not found for
    // everyone, and nothing else is asked.
    if (!deps.hostingPathOn || !(await deps.hostingPathOn())) {
      notFound(res);
      return;
    }
    // Live, and before any read: for anyone else nothing below is read. A
    // check that fails counts as not leadership.
    if ((await leadershipOf(deps.isLeadership, session.userId)) !== 'leader') {
      denied(res);
      return;
    }
    const now = deps.now();
    let viewerMeetupId: string | undefined;
    let read: NewHostsRead;
    try {
      viewerMeetupId = await deps.viewerMeetupId?.(session.userId);
      read = { kind: 'ok', rows: [], found: NO_RECORDS, feedbackRead: true };
    } catch (error: unknown) {
      logger.warn(
        `Viewer Meetup id read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      read = { kind: 'unavailable' };
    }
    if (read.kind === 'ok') {
      // Without their own Meetup id the viewer could not be left out of
      // the list, so there is no list, and nothing about anyone is read.
      if (viewerMeetupId === undefined) {
        dashboardPage(res, {
          title: 'New hosts',
          body: html`<div class="card">
            <h1>New hosts</h1>
            <p class="note">
              Link your Meetup account to see this page. Sign in to the
              <a href="${localUrl(HOST_BASE)}">Host dashboard</a> with Meetup
              and link your Discord account there.
            </p>
          </div>`,
        });
        return;
      }
      read = await readNewHosts(deps, viewerMeetupId, now);
    }
    if (read.kind === 'off') {
      notFound(res);
      return;
    }
    if (read.kind === 'unavailable') {
      dashboardPage(res, {
        title: 'New hosts',
        status: 503,
        body: html`<div class="card">
          <h1>New hosts</h1>
          <p class="note">
            The New hosts list can't be read right now. Try again in a few
            minutes.
          </p>
        </div>`,
      });
      return;
    }
    // Who has a request waiting. Extra: a failed read leaves the line out.
    let waiting: Map<string, string> | undefined;
    try {
      const pending = await (
        await deps.eventRequests()
      ).listByStatus(['pending']);
      waiting = new Map();
      for (const request of pending) {
        if (!waiting.has(request.meetupMemberId)) {
          waiting.set(request.meetupMemberId, request.id);
        }
      }
    } catch (error: unknown) {
      logger.warn(
        `Waiting requests read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    // A filter needs the answers: without them the whole list is shown.
    const selected = read.feedbackRead
      ? filterOf((req.query as Record<string, unknown>).show)
      : undefined;
    const listed =
      selected === undefined
        ? read.rows
        : read.rows.filter((row) => matches(row, selected));
    // Only on the whole list, and only where the answers could be read
    // (the note above the list already says when they could not).
    const { names } = read.found;
    let answeredSection: SafeHtml | '' = '';
    if (selected === undefined && read.feedbackRead) {
      const answered = await answeredThisWeek(
        deps,
        viewerMeetupId,
        new Set(read.rows.map((row) => row.memberId)),
        now,
      );
      if (answered.kind === 'unavailable') {
        answeredSection = html`<div class="card">
          <h2>Answered this week, no longer a New host</h2>
          <p class="note">Feedback can't be read right now.</p>
        </div>`;
      } else if (answered.people.length > 0) {
        answeredSection = html`<div class="card">
          <h2>Answered this week, no longer a New host</h2>
          ${answered.people.map((person) =>
            answeredCard(person, names, waiting, session.csrfToken, now),
          )}
        </div>`;
      }
    }
    let list: SafeHtml;
    if (read.rows.length === 0) {
      list = html`<p class="muted">
        No New host has co-hosted in the last ${NEW_HOSTS_DAYS} days.
      </p>`;
    } else if (listed.length === 0) {
      list = html`<p class="muted">Nobody here right now.</p>`;
    } else {
      list = html`${listed.map((row) =>
        personCard(row, read, waiting, session.csrfToken, now),
      )}`;
    }
    dashboardPage(res, {
      title: 'New hosts',
      body: html`<div class="nh-top">
          <h1>New hosts</h1>
          <p class="muted">
            People who have co-hosted fewer than ${NEW_HOST_UNTIL_HOSTED}
            events, and none on their own
          </p>
        </div>
        ${pageNotice((req.query as Record<string, unknown>).result)}
        ${filterChips(read, selected)}
        <div class="card">
          <h2>What their co-hosts said</h2>
          <p class="muted">
            Co-hosted in the last ${NEW_HOSTS_DAYS} days.
            <span class="nowrap">As of ${pacificDate(read.found.asOf)}.</span>
          </p>
          ${
            read.feedbackRead
              ? ''
              : html`<p class="note">Feedback can't be read right now.</p>`
          }
          ${list}
        </div>
        ${answeredSection}`,
    });
  }) as RequestHandler);
}
