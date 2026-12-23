/**
 * New hosts, for leadership: everyone who has co-hosted lately but never
 * hosted on their own, with what their co-hosts said about each event.
 * Leadership only, checked live before anything is read; for anyone else
 * nothing about these people is read at all. Behind `hosting-path`.
 */
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { countsAsHosted } from '../../lib/helpers/countedEvents.js';
import type {
  HostRecord,
  HostedWith,
  NewHosts,
} from '../../lib/hostingPath/newHost.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import type { EventRequest } from '../../lib/repositories/postgresEventRequestRepository.js';
import type { FeedbackAsk } from '../../lib/repositories/postgresFeedbackRepository.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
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
 * for a viewer already known to be in leadership. Never rejects.
 */
export async function readNewHosts(
  deps: Pick<
    DashboardPageDeps,
    'recentEvents' | 'newHosts' | 'feedback' | 'viewerMeetupId'
  >,
  viewerId: string,
  now: Date,
): Promise<NewHostsRead> {
  if (!deps.recentEvents || !deps.newHosts || !deps.feedback) {
    return { kind: 'off' };
  }
  let rows: NewHostRow[];
  let found: NewHosts | undefined;
  try {
    // Nothing about the viewer themselves is read.
    const viewerMeetupId = await deps.viewerMeetupId?.(viewerId);
    const events = (
      await deps.recentEvents(new Date(now.getTime() - NEW_HOSTS_DAYS * DAY_MS))
    ).filter((event) => countsAsHosted(event) && event.hostIds.length > 1);
    const ids = [...new Set(events.flatMap((event) => event.hostIds))].filter(
      (id) => id !== viewerMeetupId,
    );
    found = await deps.newHosts(ids);
    if (found === undefined) {
      return { kind: 'off' };
    }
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

function personCard(
  row: NewHostRow,
  read: Extract<NewHostsRead, { kind: 'ok' }>,
  /** Each host's oldest waiting request; undefined: the requests were not read. */
  waiting: Map<string, string> | undefined,
  csrf: string,
  now: Date,
): SafeHtml {
  const record = read.found.records.get(row.memberId);
  const count = record?.hosted.length ?? 0;
  let request: SafeHtml | '' = '';
  if (waiting !== undefined) {
    const requestId = waiting.get(row.memberId);
    request =
      requestId === undefined
        ? html`<span class="muted">No request waiting</span>`
        : html`<a href="${localUrl(queueRequestTarget(requestId))}"
            >See their request</a
          >`;
  }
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
      ${request}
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
  >,
): void {
  router.get(DASHBOARD_PATHS.newHosts, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // Live, and first: for anyone else nothing below is read. A check that
    // fails counts as not leadership.
    if ((await leadershipOf(deps.isLeadership, session.userId)) !== 'leader') {
      denied(res);
      return;
    }
    const now = deps.now();
    const read = await readNewHosts(deps, session.userId, now);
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
    let list: SafeHtml;
    if (read.rows.length === 0) {
      list = html`<p class="muted">
        Nobody has co-hosted in the last ${NEW_HOSTS_DAYS} days without hosting
        on their own.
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
            People who have co-hosted but not hosted on their own
          </p>
        </div>
        ${resultNotice((req.query as Record<string, unknown>).result)}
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
        </div>`,
    });
  }) as RequestHandler);
}
