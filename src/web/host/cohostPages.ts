import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  MAX_HOSTS,
  VolunteerFacts,
  inTimeToVolunteer,
  isOpen,
  maxSpots,
  spotsLeft,
} from '../../lib/hostingPath/cohostRules.js';
import { EVENTS_NEEDED } from '../../lib/hostingPath/progress.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostRequest,
  Opening,
  PostgresCohostRepository,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import { eventLink } from '../links.js';
import { dateLabel, hostPage, timeLabel, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';
import {
  EVENTS_UNAVAILABLE,
  GUIDE_PAGE,
  PATH_PAGE,
  QUIZ_UNAVAILABLE,
} from './pathPage.js';

const logger = new Logger({ name: 'hostDashboard' });

/** Every read rejects when it cannot answer, except `facts` (undefined per fact). */
export interface CohostPageDeps {
  store: () => Promise<
    Pick<PostgresCohostRepository, 'openings' | 'setOpening' | 'forEvents'>
  >;
  /** The group's upcoming events, at most 5 minutes old. */
  upcoming: () => Promise<HostEvent[]>;
  facts: (memberId: string, isHost: boolean) => Promise<VolunteerFacts>;
  /** Counted events each hosted. */
  hostedCounts: (memberIds: string[]) => Promise<Map<string, number>>;
  attended: (memberId: string) => Promise<number>;
  now: () => Date;
  /** Tests only. */
  deadlineMs?: number;
}

/** What co-hosting adds to Home. */
export interface CohostHome {
  /** The result of the last change, by the list of events. */
  notice: SafeHtml | '';
  /** The row under one of their events. */
  row: (event: HostEvent) => SafeHtml | '';
}

/** One form field as a string; a missing or repeated field is ''. */
function field(body: unknown, name: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
}

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

const isHostOf = (event: HostEvent, memberId: string) =>
  event.hosts.some((h) => h.id === memberId);

/** Like unavailable(), for our own store. */
function storeUnavailable(res: Response, error: unknown) {
  logger.warn(
    `Co-host store failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  hostPage(res, {
    title: 'Unavailable',
    status: 503,
    body: html`<div class="card">
      <h1>Unavailable</h1>
      <p>
        Co-hosting can't be read or saved right now. Please try again in a few
        minutes.
      </p>
    </div>`,
  });
}

interface OpenEvent {
  event: HostEvent;
  left: number;
}

/** Of these events, the ones open to co-hosts, soonest first. */
async function openAmong(
  deps: CohostPageDeps,
  events: HostEvent[],
): Promise<OpenEvent[]> {
  const now = deps.now();
  const inTime = events.filter((e) => inTimeToVolunteer(e, now));
  const ids = inTime.map((e) => e.id);
  const store = await deps.store();
  const [openings, requests] = await Promise.all([
    store.openings(ids),
    store.forEvents(ids),
  ]);
  return inTime
    .flatMap((event) => {
      const opening = openings.get(event.id);
      return opening && isOpen(event, opening, requests, now)
        ? [{ event, left: spotsLeft(event, opening, requests) }]
        : [];
    })
    .sort(
      (a, b) =>
        new Date(a.event.dateTime).getTime() -
        new Date(b.event.dateTime).getTime(),
    );
}

/** How many events are open to co-hosts; rejects when that cannot be read. */
export const openEventCount = async (deps: CohostPageDeps): Promise<number> =>
  (await openAmong(deps, await deps.upcoming())).length;

// The list ------------------------------------------------------------------

/** What to say instead of the list; undefined for someone who may see it. */
function notReadyYet(
  facts: VolunteerFacts,
): { status: number; body: SafeHtml } | undefined {
  const { attended, quizPassed } = facts;
  if (facts.isHost) {
    return undefined;
  }
  if (attended === undefined) {
    return {
      status: 503,
      body: html`<p class="note">${EVENTS_UNAVAILABLE}</p>`,
    };
  }
  if (attended < EVENTS_NEEDED) {
    return {
      status: 200,
      body: html`<p>
        First, come to ${EVENTS_NEEDED} of our events. You have been to
        ${attended} of ${EVENTS_NEEDED} events so far.
      </p>`,
    };
  }
  if (quizPassed === undefined) {
    return { status: 503, body: html`<p class="note">${QUIZ_UNAVAILABLE}</p>` };
  }
  return quizPassed
    ? undefined
    : {
        status: 200,
        body: html`<p>
          First, read the <a href="${localUrl(GUIDE_PAGE)}">host guide</a> and
          pass the quiz.
        </p>`,
      };
}

const whenAndWhere = (event: HostEvent) =>
  html`${dateLabel(event.dateTime)},
  ${timeLabel(event.dateTime)}${event.city ? html`, ${event.city}` : ''}`;

function hostNames(
  event: HostEvent,
  counts: Map<string, number> | undefined,
): SafeHtml {
  const names = event.hosts.map((host, i) => {
    const count = counts?.get(host.id);
    return html`${i === 0 ? '' : ', '}${memberText(host.name)}${
      count === undefined
        ? ''
        : ` (${plural(count, 'event hosted', 'events hosted')})`
    }`;
  });
  return names.length === 0 ? html`` : html`<p>Hosted by ${names}</p>`;
}

function listBody(
  open: OpenEvent[],
  counts: Map<string, number> | undefined,
): SafeHtml {
  const intro = html`<div class="card">
    <h1>Events that need a co-host</h1>
    ${
      open.length === 0
        ? html`<p>No events need a co-host right now. Check back soon.</p>`
        : html`<p>
            Co-hosting is the best way to learn. You help an experienced host
            with one event.
          </p>`
    }
    ${
      counts === undefined
        ? html`<p class="muted">
            We can't load how many events each host has hosted right now.
          </p>`
        : ''
    }
    <p><a href="${localUrl(PATH_PAGE)}">Back to your path</a></p>
  </div>`;
  return html`${intro}
  ${open.map(
    ({ event, left }) =>
      html`<div class="card">
        <h2>${eventLink(event)}</h2>
        <p>${whenAndWhere(event)}</p>
        ${hostNames(event, counts)}
        <p>
          <span class="badge info"
            >${plural(left, 'co-host spot left', 'co-host spots left')}</span
          >
        </p>
      </div>`,
  )}`;
}

async function listPage(deps: CohostPageDeps, res: Response): Promise<void> {
  const { session } = hostLocals(res);
  const facts = await deps.facts(session.userId, session.role === 'host');
  const notReady = notReadyYet(facts);
  const page = (body: SafeHtml, status = 200) =>
    hostPage(res, { title: 'Co-host an event', current: 'path', status, body });
  if (notReady) {
    page(
      html`<div class="card">
        <h1>Co-host an event</h1>
        ${notReady.body}
        <p><a href="${localUrl(PATH_PAGE)}">Back to your path</a></p>
      </div>`,
      notReady.status,
    );
    return;
  }
  let upcoming: HostEvent[];
  try {
    upcoming = await deps.upcoming();
  } catch (error: unknown) {
    unavailable(res, error);
    return;
  }
  let open: OpenEvent[];
  try {
    open = await openAmong(deps, upcoming);
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  const hostIds = [
    ...new Set(open.flatMap(({ event }) => event.hosts.map((h) => h.id))),
  ];
  const counts = await readOrUndefined(
    'hosted counts',
    async () => deps.hostedCounts(hostIds),
    deps.deadlineMs,
  );
  page(listBody(open, counts));
}

// Home ----------------------------------------------------------------------

/** `?cohosts=` after a change; max-N carries the number allowed. */
function homeNotice(code: unknown): SafeHtml | '' {
  const max = typeof code === 'string' ? /^max-([0-4])$/.exec(code) : null;
  if (max) {
    return html`<p class="note attn">
      Nothing was changed. An event can have ${MAX_HOSTS} hosts, so this one can
      have up to ${plural(Number(max[1]), 'co-host spot', 'co-host spots')}.
    </p>`;
  }
  switch (code) {
    case 'saved':
      return html`<p class="note info">Co-host setting saved.</p>`;
    case 'stale':
      return html`<p class="note attn">
        Someone changed this setting since you opened the page, so nothing was
        saved. Check it below and try again.
      </p>`;
    case 'closed':
      return html`<p class="note attn">
        Nothing was changed. This event can't be opened to co-hosts: it is
        cancelled, doesn't count as hosted, or starts in less than 2 days.
      </p>`;
    case 'invalid':
      return html`<p class="note attn">
        Nothing was changed. Pick a number of spots from the list.
      </p>`;
    default:
      return '';
  }
}

function openingState(
  event: HostEvent,
  opening: Opening | undefined,
  requests: CohostRequest[],
): string {
  if (opening === undefined || opening.spots === 0) {
    return 'Not open to co-hosts';
  }
  const left = spotsLeft(event, opening, requests);
  return left === 0
    ? 'Co-host spots are filled'
    : `Open to co-hosts: ${plural(left, 'spot left', 'spots left')}`;
}

function spotsForm(
  event: HostEvent,
  opening: Opening | undefined,
  requests: CohostRequest[],
  csrfToken: string,
): SafeHtml {
  const max = maxSpots(event, requests);
  if (max === 0) {
    return html`<p class="muted">
      This event already has ${event.hosts.length} hosts, so it has no room for
      co-hosts.
    </p>`;
  }
  const spots = Math.min(opening?.spots ?? 0, max);
  const options = Array.from({ length: max + 1 }, (_, n) => {
    const label = n === 0 ? 'Closed' : plural(n, 'spot', 'spots');
    return n === spots
      ? html`<option value="${n}" selected>${label}</option>`
      : html`<option value="${n}">${label}</option>`;
  });
  return html`<form
    class="cohost-spots"
    method="post"
    action="${localUrl(`${HOST_BASE}/events/${event.id}/cohosts`)}"
  >
    <input type="hidden" name="_csrf" value="${csrfToken}" />
    <input type="hidden" name="version" value="${opening?.version ?? 0}" />
    <span>${openingState(event, opening, requests)}</span>
    <select name="spots" aria-label="Co-host spots for ${event.title}">
      ${options}
    </select>
    <button type="submit" class="ghost">Save</button>
  </form>`;
}

/** What Home shows about co-hosting; undefined outside the audience. */
export async function cohostHome(
  deps: CohostPageDeps,
  res: Response,
  hosting: HostEvent[],
  query: unknown,
): Promise<CohostHome | undefined> {
  const { session, showPath } = hostLocals(res);
  if (!showPath) {
    return undefined;
  }
  const now = deps.now();
  const ids = hosting.map((e) => e.id);
  const data = await readOrUndefined(
    'co-host settings',
    async () => {
      const store = await deps.store();
      const [openings, requests] = await Promise.all([
        store.openings(ids),
        store.forEvents(ids),
      ]);
      return { openings, requests };
    },
    deps.deadlineMs,
  );
  const canOpen = (event: HostEvent) =>
    inTimeToVolunteer(event, now) && isHostOf(event, session.userId);
  const settingsNote =
    data === undefined && hosting.some(canOpen)
      ? html`<p class="note">Co-host settings can't be loaded right now.</p>`
      : '';
  return {
    notice: html`${homeNotice((query as Record<string, unknown>).cohosts)}${settingsNote}`,
    row: (event) => {
      if (data === undefined || !canOpen(event)) {
        return '';
      }
      return html`<tr class="offer-row">
        <td colspan="5">
          ${spotsForm(
            event,
            data.openings.get(event.id),
            data.requests,
            session.csrfToken,
          )}
        </td>
      </tr>`;
    },
  };
}

/** POST /events/:eventId/cohosts: how many co-hosts the event is open to. */
async function saveSpots(
  deps: CohostPageDeps,
  eventId: string,
  body: unknown,
  res: Response,
): Promise<void> {
  const { session } = hostLocals(res);
  const back = (code: string) =>
    res.redirect(303, `${HOST_BASE}?cohosts=${code}`);
  let event: HostEvent | undefined;
  try {
    event = (await deps.upcoming()).find((e) => e.id === eventId);
  } catch (error: unknown) {
    unavailable(res, error);
    return;
  }
  if (
    event === undefined ||
    session.role !== 'host' ||
    !isHostOf(event, session.userId)
  ) {
    hostPage(res, {
      title: 'Not your event',
      status: 403,
      body: html`<div class="card">
        <h1>Not your event</h1>
        <p>Only a host of an upcoming event can open it to co-hosts.</p>
      </div>`,
    });
    return;
  }
  const sent = field(body, 'spots');
  if (!/^[0-9]{1,3}$/.test(sent)) {
    back('invalid');
    return;
  }
  const spots = Number(sent);
  if (spots > 0 && !inTimeToVolunteer(event, deps.now())) {
    back('closed');
    return;
  }
  const version = field(body, 'version');
  let code: string;
  try {
    const store = await deps.store();
    const max = maxSpots(event, await store.forEvents([event.id]));
    if (spots > max) {
      code = `max-${max}`;
    } else if (!/^[0-9]{1,9}$/.test(version)) {
      code = 'stale';
    } else {
      code = await store.setOpening(
        event.id,
        spots,
        Number(version),
        session.userId,
      );
    }
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  back(code);
}

/**
 * Co-hosting: the list of open events, and a host's setting for their own.
 * Registered after registerPathPages, which decides who is in the audience.
 */
export function registerCohostPages(
  router: express.Router,
  deps: CohostPageDeps,
): void {
  /** Outside the audience these addresses do not exist: the normal 404. */
  const inAudience: RequestHandler = (_req, res, next) => {
    next(hostLocals(res).showPath ? undefined : 'route');
  };

  router.get('/path/cohost', inAudience, (async (_req, res) => {
    await listPage(deps, res);
  }) as RequestHandler);

  router.post('/events/:eventId/cohosts', inAudience, (async (req, res) => {
    await saveSpots(deps, String(req.params.eventId), req.body, res);
  }) as RequestHandler);
}
