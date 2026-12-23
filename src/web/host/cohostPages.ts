import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  COHOST_TEXT_MAX,
  MAX_HOSTS,
  MAX_WAITING,
  VolunteerFacts,
  hasLapsed,
  inTimeToVolunteer,
  isOpen,
  maxSpots,
  spotsLeft,
  volunteerBlock,
} from '../../lib/hostingPath/cohostRules.js';
import { EVENTS_NEEDED } from '../../lib/hostingPath/progress.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostComment,
  CohostRequest,
  Opening,
  PostgresCohostRepository,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, html, localUrl, memberText, pageLink } from '../html.js';
import { eventLink } from '../links.js';
import { dateLabel, hostPage, timeLabel, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';
import {
  COHOST_PAGE,
  EVENTS_UNAVAILABLE,
  GUIDE_PAGE,
  PATH_PAGE,
  QUIZ_UNAVAILABLE,
} from './pathPage.js';

const logger = new Logger({ name: 'hostDashboard' });

/** Every read rejects when it cannot answer, except `facts` (undefined per fact). */
export interface CohostPageDeps {
  store: () => Promise<
    Pick<
      PostgresCohostRepository,
      | 'openings'
      | 'setOpening'
      | 'forEvents'
      | 'forMember'
      | 'volunteer'
      | 'get'
      | 'close'
      | 'comments'
      | 'addComment'
    >
  >;
  /** The group's upcoming events, at most 5 minutes old. */
  upcoming: () => Promise<HostEvent[]>;
  facts: (memberId: string, isHost: boolean) => Promise<VolunteerFacts>;
  /** Counted events each hosted. */
  hostedCounts: (memberIds: string[]) => Promise<Map<string, number>>;
  attended: (memberId: string) => Promise<number>;
  /** Holds the Leadership role in Discord right now. */
  isLeadership: (discordUserId: string) => Promise<boolean>;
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
  /** Requests waiting for them, and their own. */
  cards: SafeHtml | '';
}

const COHOST_PATHS = {
  volunteer: `${COHOST_PAGE}/volunteer`,
  request: `${COHOST_PAGE}/request`,
  withdraw: `${COHOST_PAGE}/withdraw`,
  comment: `${COHOST_PAGE}/comment`,
  decline: `${HOST_BASE}/cohost/decline`,
} as const;

const requestLink = (id: string, result?: string) =>
  pageLink(COHOST_PATHS.request, { id, result });

/** One form field as a string; a missing or repeated field is ''. */
function field(body: unknown, name: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
}

/** Plain text as sent: no control characters but line breaks, no space around it. */
const plainText = (value: string) =>
  value
    .replace(/\r\n?/g, '\n')

    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .trim();

/** In code points, as the store counts. */
const tooLong = (text: string) => Array.from(text).length > COHOST_TEXT_MAX;
const TOO_LONG = html`<span class="field-error"
  >Please use up to ${COHOST_TEXT_MAX} characters.</span
>`;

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

/** The person looking at the list. */
interface ListViewer {
  memberId: string;
  csrfToken: string;
  facts: VolunteerFacts;
  /** Their own requests, newest first. */
  requests: CohostRequest[];
}

/** A note refused for its length: given back in its own event's form. */
interface RefusedNote {
  eventId: string;
  note: string;
}

/** `?result=` after volunteering, when nothing was sent. */
const LIST_RESULTS: Record<string, string> = {
  closed: 'Nothing was sent. That event is no longer open to co-hosts.',
  'already-host': "Nothing was sent. You're already a host of that event.",
  already:
    'Nothing was sent. You already volunteered for that event. See your request below or on Home.',
  'too-many': `Nothing was sent. You already have ${MAX_WAITING} requests waiting. Wait for an answer, or withdraw one.`,
  'declined-before':
    'Nothing was sent. A host of that event said no to your earlier request.',
};

/** Why nobody in this position may volunteer, for any event. */
function cannotVolunteer(facts: VolunteerFacts): string | undefined {
  if (facts.suspended === undefined || facts.banned === undefined) {
    return "We can't check if you can volunteer right now. Try again in a few minutes.";
  }
  if (facts.banned) {
    return "You can't volunteer. Please contact the moderators if that is not right.";
  }
  return facts.suspended
    ? "You can't volunteer while you are suspended."
    : undefined;
}

/** Volunteer; or their request, or why not. */
function volunteerAction(
  event: HostEvent,
  viewer: ListViewer,
  refused: RefusedNote | undefined,
): SafeHtml | '' {
  const own = viewer.requests.find((r) => r.eventId === event.id);
  if (own !== undefined && own.status !== 'withdrawn') {
    return html`<p>
      <a href="${requestLink(own.id)}">See your request</a>
    </p>`;
  }
  const block = volunteerBlock(viewer.facts, event, viewer.memberId, true);
  if (block === 'already-host') {
    return html`<p class="muted">You're a host of this event.</p>`;
  }
  // Anything else is said once, above the list.
  if (block !== undefined) {
    return '';
  }
  const mine = refused?.eventId === event.id ? refused.note : undefined;
  return html`<form
    class="request-form"
    method="post"
    action="${localUrl(COHOST_PATHS.volunteer)}"
  >
    <input type="hidden" name="_csrf" value="${viewer.csrfToken}" />
    <input type="hidden" name="event" value="${event.id}" />
    <label class="field"
      >Note for the hosts (optional)
      <textarea name="note" rows="2" maxlength="${COHOST_TEXT_MAX}">
${mine ?? ''}</textarea>
      ${mine === undefined ? '' : TOO_LONG}
    </label>
    <button type="submit">Volunteer to co-host</button>
  </form>`;
}

function listBody(
  open: OpenEvent[],
  counts: Map<string, number> | undefined,
  viewer: ListViewer,
  result: unknown,
  refused?: RefusedNote,
): SafeHtml {
  const problem = cannotVolunteer(viewer.facts);
  const said =
    typeof result === 'string' && Object.hasOwn(LIST_RESULTS, result)
      ? LIST_RESULTS[result]
      : undefined;
  const intro = html`<div class="card">
    <h1>Events that need a co-host</h1>
    ${said ? html`<p class="note attn">${said}</p>` : ''}
    ${problem ? html`<p class="note attn">${problem}</p>` : ''}
    ${
      open.length === 0
        ? html`<p>No events need a co-host right now. Check back soon.</p>`
        : html`<p>
            Co-hosting is the best way to learn. You help an experienced host
            with one event. The hosts of the event answer your request.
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
        ${volunteerAction(event, viewer, refused)}
      </div>`,
  )}`;
}

async function listPage(
  deps: CohostPageDeps,
  res: Response,
  result?: unknown,
  refused?: RefusedNote,
): Promise<void> {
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
  let requests: CohostRequest[];
  try {
    [open, requests] = await Promise.all([
      openAmong(deps, upcoming),
      deps.store().then((store) => store.forMember(session.userId)),
    ]);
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
  const viewer = {
    memberId: session.userId,
    csrfToken: session.csrfToken,
    facts,
    requests,
  };
  page(
    listBody(open, counts, viewer, result, refused),
    refused === undefined ? 200 : 422,
  );
}

/** POST /path/cohost/volunteer. Every fact is read again; the form is trusted for nothing. */
async function volunteer(
  deps: CohostPageDeps,
  body: unknown,
  res: Response,
): Promise<void> {
  const { session } = hostLocals(res);
  const eventId = field(body, 'event');
  const back = (code?: string) =>
    res.redirect(303, code ? `${COHOST_PAGE}?result=${code}` : COHOST_PAGE);
  let event: HostEvent | undefined;
  let upcoming: HostEvent[];
  try {
    upcoming = await deps.upcoming();
    event = upcoming.find((e) => e.id === eventId);
  } catch (error: unknown) {
    unavailable(res, error);
    return;
  }
  if (event === undefined) {
    back('closed');
    return;
  }
  const facts = await deps.facts(session.userId, session.role === 'host');
  const now = deps.now();
  try {
    const store = await deps.store();
    const [openings, requests, own] = await Promise.all([
      store.openings([event.id]),
      store.forEvents([event.id]),
      store.forMember(session.userId),
    ]);
    const open = isOpen(event, openings.get(event.id), requests, now);
    const block = volunteerBlock(facts, event, session.userId, open);
    if (block === 'unavailable') {
      hostPage(res, {
        title: 'Unavailable',
        current: 'path',
        status: 503,
        body: html`<div class="card">
          <h1>Unavailable</h1>
          <p>
            We can't check if you can volunteer right now. Nothing was sent.
            Please try again in a few minutes.
          </p>
        </div>`,
      });
      return;
    }
    if (block === 'closed' || block === 'already-host') {
      back(block);
      return;
    }
    if (block !== undefined) {
      // The list says what is missing, or why they can't.
      back();
      return;
    }
    const note = plainText(field(body, 'note'));
    if (tooLong(note)) {
      await listPage(deps, res, undefined, { eventId: event.id, note });
      return;
    }
    const outcome = await store.volunteer({
      eventId: event.id,
      memberId: session.userId,
      memberName: session.username,
      note: note || null,
      lapsedIds: own
        .filter((r) =>
          hasLapsed(
            r,
            upcoming.find((e) => e.id === r.eventId),
            now,
          ),
        )
        .map((r) => r.id),
    });
    if (outcome.code === 'created') {
      res.redirect(303, requestLink(outcome.request.id, 'sent').href);
      return;
    }
    back(outcome.code);
  } catch (error: unknown) {
    storeUnavailable(res, error);
  }
}

// One request ---------------------------------------------------------------

export type RequestViewer = 'volunteer' | 'host' | 'leader';

/**
 * Who this person is to a request. undefined means 404: they have no
 * business knowing it exists. The volunteer comes first, so nobody answers
 * their own request.
 */
export function requestViewer(
  request: CohostRequest,
  event: HostEvent | undefined,
  session: { userId: string; role: 'host' | 'member' },
  leader: boolean,
): RequestViewer | undefined {
  if (request.meetupMemberId === session.userId) {
    return 'volunteer';
  }
  if (
    session.role === 'host' &&
    event?.id === request.eventId &&
    isHostOf(event, session.userId)
  ) {
    return 'host';
  }
  return leader ? 'leader' : undefined;
}

interface LoadedRequest {
  request: CohostRequest;
  viewer: RequestViewer;
  /** Absent when it is not upcoming any more, or `eventsRead` is false. */
  event: HostEvent | undefined;
  /** False: Meetup could not be read (only the volunteer gets this far). */
  eventsRead: boolean;
  /** Closed on its own; false when that cannot be told. */
  lapsed: boolean;
}

/**
 * The request `id` as this person may see it; undefined once the response is
 * sent. An id that is unknown and one that is not theirs take the same
 * steps: the normal 404, or the same 503 while Meetup is down.
 */
async function loadRequest(
  deps: CohostPageDeps,
  id: unknown,
  res: Response,
  next: () => void,
): Promise<LoadedRequest | undefined> {
  const { session, showPath } = hostLocals(res);
  // Outside the audience only a host of the event has anything here.
  if (typeof id !== 'string' || (!showPath && session.role !== 'host')) {
    next();
    return undefined;
  }
  const [found, events] = await Promise.allSettled([
    deps.store().then((store) => store.get(id)),
    deps.upcoming(),
  ]);
  if (found.status === 'rejected') {
    storeUnavailable(res, found.reason);
    return undefined;
  }
  const request = found.value;
  const own = showPath && request?.meetupMemberId === session.userId;
  if (events.status === 'rejected' && !own) {
    unavailable(res, events.reason);
    return undefined;
  }
  if (request === undefined) {
    next();
    return undefined;
  }
  const eventsRead = events.status === 'fulfilled';
  const event = eventsRead
    ? events.value.find((e) => e.id === request.eventId)
    : undefined;
  let viewer = requestViewer(request, event, session, false);
  if (viewer === undefined && showPath) {
    // The badge on the session is a label; the role itself decides.
    const badge = session.staffRoles?.includes('leadership') === true;
    if (badge && session.discordUserId !== null) {
      try {
        const leader = await deps.isLeadership(session.discordUserId);
        viewer = requestViewer(request, event, session, leader);
      } catch (error: unknown) {
        storeUnavailable(res, error);
        return undefined;
      }
    }
  }
  if (viewer === undefined || (!showPath && viewer !== 'host')) {
    next();
    return undefined;
  }
  return {
    request,
    viewer,
    event,
    eventsRead,
    lapsed: eventsRead && hasLapsed(request, event, deps.now()),
  };
}

/** A request's status as a pill, and in a sentence. */
function statusOf(
  request: CohostRequest,
  lapsed: boolean,
  own = false,
): { badge: SafeHtml; text: string } {
  const theyAre = own ? 'You are' : 'The volunteer is';
  if (lapsed) {
    return {
      badge: html`<span class="badge neutral">Closed</span>`,
      text: 'Nobody answered in time, or the event is no longer coming up. Requests close 1 day before the event.',
    };
  }
  switch (request.status) {
    case 'pending':
      return {
        badge: html`<span class="badge attn">Waiting for an answer</span>`,
        text: 'A host of the event will answer. Requests close 1 day before the event.',
      };
    case 'accepting':
      return {
        badge: html`<span class="badge info">Being added</span>`,
        text: 'A host said yes. The co-host is being added on Meetup.',
      };
    case 'accepted':
      return {
        badge: html`<span class="badge ok">Accepted</span>`,
        text: `${theyAre} a co-host of this event.`,
      };
    case 'needs_hand':
      return {
        badge: html`<span class="badge info">Accepted</span>`,
        text: 'A host said yes. The co-host still has to be added on Meetup.',
      };
    case 'declined':
      return {
        badge: html`<span class="badge neutral">Not this time</span>`,
        text: 'A host said no to this request.',
      };
    case 'withdrawn':
      return {
        badge: html`<span class="badge neutral">Withdrawn</span>`,
        text: `${own ? 'You' : 'The volunteer'} took this request back.`,
      };
    case 'removing':
      return {
        badge: html`<span class="badge info">Being removed</span>`,
        text: 'The co-host is being removed on Meetup.',
      };
    case 'stepped_down':
      return {
        badge: html`<span class="badge neutral">Stepped down</span>`,
        text: `${theyAre} no longer a co-host of this event.`,
      };
    default:
      return {
        badge: html`<span class="badge neutral">Removed</span>`,
        text: `${theyAre} no longer a co-host of this event.`,
      };
  }
}

/** `?result=` on the request page. */
const REQUEST_RESULTS: Record<string, { ok: boolean; text: string }> = {
  sent: { ok: true, text: 'Your request was sent.' },
  withdrawn: { ok: true, text: 'You withdrew your request.' },
  declined: { ok: true, text: 'You declined this request.' },
  commented: { ok: true, text: 'Your comment was added.' },
  answered: {
    ok: false,
    text: 'This request was already answered or withdrawn, so nothing changed.',
  },
  closed: {
    ok: false,
    text: 'This request is closed, so nothing changed.',
  },
  empty: { ok: false, text: 'Nothing was added. Write something first.' },
};

function requestNotice(code: unknown): SafeHtml | '' {
  if (typeof code !== 'string' || !Object.hasOwn(REQUEST_RESULTS, code)) {
    return '';
  }
  const { ok, text } = REQUEST_RESULTS[code];
  return ok
    ? html`<p class="note info">${text}</p>`
    : html`<p class="note attn">${text}</p>`;
}

function eventLine({ event, eventsRead }: LoadedRequest): SafeHtml {
  if (event) {
    return html`<p>${eventLink(event)}<br />${whenAndWhere(event)}</p>`;
  }
  return eventsRead
    ? html`<p class="muted">This event is no longer coming up.</p>`
    : html`<p class="note">
        The event can't be loaded from Meetup right now.
      </p>`;
}

/** Text refused for its length, given back in its own form. */
interface RefusedText {
  comment?: string;
  decline?: string;
}

function declineForm(
  request: CohostRequest,
  csrfToken: string,
  refused: string | undefined,
): SafeHtml {
  return html`<p class="note info">
      Accepting is coming soon. For now you can talk here, or decline.
    </p>
    <form
      class="request-form"
      method="post"
      action="${localUrl(COHOST_PATHS.decline)}"
    >
      <input type="hidden" name="_csrf" value="${csrfToken}" />
      <input type="hidden" name="id" value="${request.id}" />
      <input type="hidden" name="version" value="${request.version}" />
      <label class="field"
        >Note for the volunteer (optional)
        <textarea name="note" rows="2" maxlength="${COHOST_TEXT_MAX}">
${refused ?? ''}</textarea>
        ${refused === undefined ? '' : TOO_LONG}
      </label>
      <button type="submit" class="ghost">Decline</button>
    </form>`;
}

const withdrawForm = (request: CohostRequest, csrfToken: string) =>
  html`<form method="post" action="${localUrl(COHOST_PATHS.withdraw)}">
    <input type="hidden" name="_csrf" value="${csrfToken}" />
    <input type="hidden" name="id" value="${request.id}" />
    <input type="hidden" name="version" value="${request.version}" />
    <button type="submit" class="ghost">Withdraw my request</button>
  </form>`;

function commentsCard(
  request: CohostRequest,
  comments: CohostComment[],
  csrfToken: string,
  refused: string | undefined,
): SafeHtml {
  return html`<div class="card">
    <h2>Comments</h2>
    <p class="muted">
      The volunteer, the event's hosts and the 1.5 Leadership Team can read
      these.
    </p>
    ${comments.map(
      (c) =>
        html`<p>
            <strong>${memberText(c.authorName)}</strong>
            ${
              c.authorId === request.meetupMemberId
                ? html`<span class="badge neutral">Volunteer</span>`
                : ''
            }
            <span class="muted"
              >${dateLabel(c.createdAt.toISOString())},
              ${timeLabel(c.createdAt.toISOString())}</span
            >
          </p>
          <p class="desc-text">${memberText(c.body)}</p>`,
    )}
    <form
      class="request-form"
      method="post"
      action="${localUrl(COHOST_PATHS.comment)}"
    >
      <input type="hidden" name="_csrf" value="${csrfToken}" />
      <input type="hidden" name="id" value="${request.id}" />
      <label class="field"
        >Add a comment
        <textarea name="comment" rows="3" maxlength="${COHOST_TEXT_MAX}">
${refused ?? ''}</textarea>
        ${refused === undefined ? '' : TOO_LONG}
      </label>
      <button type="submit">Send</button>
    </form>
  </div>`;
}

async function requestPage(
  deps: CohostPageDeps,
  loaded: LoadedRequest,
  res: Response,
  result: unknown,
  refused: RefusedText = {},
): Promise<void> {
  const { session } = hostLocals(res);
  const { request, viewer, lapsed } = loaded;
  let comments: CohostComment[];
  try {
    comments = await (await deps.store()).comments(request.id);
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  // Attended and hosted only: no-shows, suspensions and bans are never read here.
  let record: SafeHtml | '' = '';
  if (viewer !== 'volunteer') {
    const [attended, hosted] = await Promise.all([
      readOrUndefined(
        'volunteer attendance',
        async () => deps.attended(request.meetupMemberId),
        deps.deadlineMs,
      ),
      readOrUndefined(
        'volunteer hosted count',
        async () =>
          (await deps.hostedCounts([request.meetupMemberId])).get(
            request.meetupMemberId,
          ),
        deps.deadlineMs,
      ),
    ]);
    const shown = (n: number | undefined) => n ?? "can't be loaded right now";
    record = html`<ul>
      <li>Events attended: ${shown(attended)}</li>
      <li>Events hosted: ${shown(hosted)}</li>
    </ul>`;
  }
  const status = statusOf(request, lapsed, viewer === 'volunteer');
  const waiting = request.status === 'pending' && !lapsed;
  let action: SafeHtml | '' = '';
  if (waiting && viewer === 'volunteer') {
    action = withdrawForm(request, session.csrfToken);
  } else if (waiting && viewer === 'host') {
    action = declineForm(request, session.csrfToken, refused.decline);
  }
  hostPage(res, {
    title: 'Co-host request',
    status:
      refused.comment === undefined && refused.decline === undefined
        ? 200
        : 422,
    body: html`<div class="card">
        <h1>
          ${
            viewer === 'volunteer'
              ? 'Your co-host request'
              : html`${memberText(request.memberName)} wants to co-host`
          }
        </h1>
        ${requestNotice(result)} ${eventLine(loaded)}
        <p>${status.badge}</p>
        <p>${status.text}</p>
        ${record}
        ${
          request.note
            ? html`<h2>
                  ${viewer === 'volunteer' ? 'Your note' : 'Note from the volunteer'}
                </h2>
                <p class="desc-text">${memberText(request.note)}</p>`
            : ''
        }
        ${
          request.decisionNote
            ? html`<h2>Note from the host</h2>
                <p class="desc-text">${memberText(request.decisionNote)}</p>`
            : ''
        }
        ${action}
        <p><a href="${localUrl(HOST_BASE)}">Back to home</a></p>
      </div>
      ${commentsCard(request, comments, session.csrfToken, refused.comment)}`,
  });
}

/** The version a form was made from; -1 (matches none) for anything else. */
const versionIn = (body: unknown): number => {
  const sent = field(body, 'version');
  return /^[0-9]{1,9}$/.test(sent) ? Number(sent) : -1;
};

const toRequest = (res: Response, id: string, result: string) =>
  res.redirect(303, requestLink(id, result).href);

async function decline(
  deps: CohostPageDeps,
  body: unknown,
  res: Response,
  next: () => void,
): Promise<void> {
  const loaded = await loadRequest(deps, field(body, 'id'), res, next);
  if (loaded === undefined) {
    return;
  }
  const { request, viewer, lapsed } = loaded;
  if (viewer !== 'host') {
    hostPage(res, {
      title: 'Not your event',
      status: 403,
      body: html`<div class="card">
        <h1>Not your event</h1>
        <p>Only a host of the event can answer this request.</p>
      </div>`,
    });
    return;
  }
  if (lapsed) {
    toRequest(res, request.id, 'closed');
    return;
  }
  const note = plainText(field(body, 'note'));
  if (request.status === 'pending' && tooLong(note)) {
    await requestPage(deps, loaded, res, undefined, { decline: note });
    return;
  }
  let closed: CohostRequest | undefined;
  try {
    closed = await (
      await deps.store()
    ).close(
      request.id,
      versionIn(body),
      'declined',
      hostLocals(res).session.userId,
      note || null,
    );
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  toRequest(res, request.id, closed ? 'declined' : 'answered');
}

async function withdraw(
  deps: CohostPageDeps,
  body: unknown,
  res: Response,
  next: () => void,
): Promise<void> {
  const loaded = await loadRequest(deps, field(body, 'id'), res, next);
  if (loaded === undefined) {
    return;
  }
  if (loaded.viewer !== 'volunteer') {
    next();
    return;
  }
  const { id, meetupMemberId } = loaded.request;
  let closed: CohostRequest | undefined;
  try {
    closed = await (
      await deps.store()
    ).close(id, versionIn(body), 'withdrawn', meetupMemberId, null);
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  toRequest(res, id, closed ? 'withdrawn' : 'answered');
}

async function comment(
  deps: CohostPageDeps,
  body: unknown,
  res: Response,
  next: () => void,
): Promise<void> {
  const loaded = await loadRequest(deps, field(body, 'id'), res, next);
  if (loaded === undefined) {
    return;
  }
  const { session } = hostLocals(res);
  const { id } = loaded.request;
  const text = plainText(field(body, 'comment'));
  if (text === '') {
    toRequest(res, id, 'empty');
    return;
  }
  if (tooLong(text)) {
    await requestPage(deps, loaded, res, undefined, { comment: text });
    return;
  }
  try {
    await (
      await deps.store()
    ).addComment(id, session.userId, session.username, text);
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  toRequest(res, id, 'commented');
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

/** Home's list of requests; nothing when there are none. */
function requestsCard(
  heading: string,
  rows: { request: CohostRequest; event: HostEvent; name: boolean }[],
): SafeHtml | '' {
  if (rows.length === 0) {
    return '';
  }
  return html`<div class="card">
    <h2>${heading}</h2>
    <ul>
      ${rows.map(
        ({ request, event, name }) =>
          html`<li>
            <a href="${requestLink(request.id)}"
              >${name ? html`${memberText(request.memberName)}, ` : ''}${memberText(event.title)}</a
            >, ${dateLabel(event.dateTime)} ${statusOf(request, false).badge}
          </li>`,
      )}
    </ul>
  </div>`;
}

/** Their own requests for events still coming up, or that they can't be read. */
async function ownRequestsCard(
  deps: CohostPageDeps,
  memberId: string,
): Promise<SafeHtml | ''> {
  const read = await readOrUndefined(
    'own co-host requests',
    async () => {
      const requests = await (await deps.store()).forMember(memberId);
      // No request, no Meetup read.
      return {
        requests,
        upcoming: requests.length === 0 ? [] : await deps.upcoming(),
      };
    },
    deps.deadlineMs,
  );
  if (read === undefined) {
    return html`<div class="card">
      <h2>Your co-host requests</h2>
      <p class="note">
        Your co-host requests can't be loaded right now. Try again in a few
        minutes.
      </p>
    </div>`;
  }
  const now = deps.now();
  return requestsCard(
    'Your co-host requests',
    read.requests.flatMap((request) => {
      const event = read.upcoming.find((e) => e.id === request.eventId);
      return event === undefined || hasLapsed(request, event, now)
        ? []
        : [{ request, event, name: false }];
    }),
  );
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
  const [data, own] = await Promise.all([
    readOrUndefined(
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
    ),
    ownRequestsCard(deps, session.userId),
  ]);
  const waiting = (data?.requests ?? []).flatMap((request) => {
    const event = hosting.find((e) => e.id === request.eventId);
    return event !== undefined &&
      request.status === 'pending' &&
      requestViewer(request, event, session, false) === 'host' &&
      !hasLapsed(request, event, now)
      ? [{ request, event, name: true }]
      : [];
  });
  const canOpen = (event: HostEvent) =>
    inTimeToVolunteer(event, now) && isHostOf(event, session.userId);
  const settingsNote =
    data === undefined && hosting.some(canOpen)
      ? html`<p class="note">
          Co-host settings can't be loaded right now, or requests to co-host
          with you.
        </p>`
      : '';
  return {
    cards: html`${requestsCard('People who want to co-host with you', waiting)}${own}`,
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

  router.get('/path/cohost', inAudience, (async (req, res) => {
    await listPage(deps, res, req.query.result);
  }) as RequestHandler);

  router.post('/path/cohost/volunteer', inAudience, (async (req, res) => {
    await volunteer(deps, req.body, res);
  }) as RequestHandler);

  // Not behind inAudience: a host outside it can still read and answer a
  // request on their own event (loadRequest decides).
  router.get('/path/cohost/request', (async (req, res, next) => {
    const loaded = await loadRequest(deps, req.query.id, res, next);
    if (loaded !== undefined) {
      await requestPage(deps, loaded, res, req.query.result);
    }
  }) as RequestHandler);

  router.post('/path/cohost/withdraw', (async (req, res, next) => {
    await withdraw(deps, req.body, res, next);
  }) as RequestHandler);

  router.post('/path/cohost/comment', (async (req, res, next) => {
    await comment(deps, req.body, res, next);
  }) as RequestHandler);

  router.post('/cohost/decline', (async (req, res, next) => {
    await decline(deps, req.body, res, next);
  }) as RequestHandler);

  router.post('/events/:eventId/cohosts', inAudience, (async (req, res) => {
    await saveSpots(deps, String(req.params.eventId), req.body, res);
  }) as RequestHandler);
}
