import { Response } from 'express';

import {
  COHOST_TEXT_MAX,
  hasLapsed,
} from '../../lib/hostingPath/cohostRules.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostComment,
  CohostRequest,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import { eventLink } from '../links.js';
import {
  COHOST_PATHS,
  CohostPageDeps,
  TOO_LONG,
  isHostOf,
  storeUnavailable,
  whenAndWhere,
} from './cohostKit.js';
import { dateLabel, hostPage, timeLabel, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';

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

export interface LoadedRequest {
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
export async function loadRequest(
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
export function statusOf(
  request: CohostRequest,
  lapsed: boolean,
  own = false,
): { badge: SafeHtml; text: string } {
  const theyAre = own ? 'You are' : 'The volunteer is';
  if (lapsed || request.status === 'lapsed') {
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

export async function requestPage(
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
