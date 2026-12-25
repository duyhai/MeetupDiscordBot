import { Response } from 'express';

import { isStuck } from '../../lib/hostingPath/changeHosts.js';
import {
  COHOST_TEXT_MAX,
  hasLapsed,
} from '../../lib/hostingPath/cohostRules.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostAnswer,
  CohostComment,
  CohostRequest,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import { eventLink, meetupProfileUrl } from '../links.js';
import {
  COHOST_PATHS,
  CohostPageDeps,
  NOTE_READERS,
  TOO_LONG,
  isHostOf,
  storeUnavailable,
  whenAndWhere,
} from './cohostKit.js';
import { ChangeAction, REQUEST_RESULTS, notEnabled } from './cohostResults.js';
import { conversation } from './cohostThread.js';
import { hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE, HostRole } from './hostSession.js';

export type RequestViewer = 'volunteer' | 'host' | 'leader';

/**
 * Who this person is to a request. undefined means 404: they have no
 * business knowing it exists. The volunteer comes first, so nobody answers
 * their own request.
 */
export function requestViewer(
  request: CohostRequest,
  event: HostEvent | undefined,
  session: { userId: string; role: HostRole },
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

/** A step-down or removal that still has to be finished: nothing else is offered. */
export const isLeaving = (
  request: Pick<CohostRequest, 'status' | 'leaving'>,
): boolean => request.status === 'needs_hand' && request.leaving !== null;

/** A request's status as a pill, and in a sentence. */
export function statusOf(
  request: Pick<CohostRequest, 'status' | 'leaving'>,
  lapsed: boolean,
  stuck: boolean,
  own = false,
): { badge: SafeHtml; text: string } {
  if (stuck) {
    return {
      badge: html`<span class="badge attn">Did not finish</span>`,
      text: 'The change on Meetup did not finish. A host can try it again.',
    };
  }
  const theyAre = own ? 'You are' : 'The volunteer is';
  if (lapsed || request.status === 'lapsed') {
    return {
      badge: html`<span class="badge neutral">Closed</span>`,
      text: 'Nobody answered in time, or the event is no longer coming up. Requests close 1 day before the event.',
    };
  }
  if (isLeaving(request)) {
    return {
      badge: html`<span class="badge attn">Did not finish</span>`,
      text: `${theyAre} leaving as a co-host, but the change on Meetup did not finish.`,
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
        badge: own
          ? html`<span class="badge info">Accepted</span>`
          : html`<span class="badge attn">Needs a hand</span>`,
        text: 'A host said yes, but the change on Meetup still has to be checked.',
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

/** `toForm`: a note was given back, and its form is further down the page. */
function requestNotice(code: unknown, toForm: boolean): SafeHtml | '' {
  const result =
    typeof code === 'string' ? REQUEST_RESULTS.get(code) : undefined;
  if (result?.ok) {
    return html`<p class="note info">${result.text}</p>`;
  }
  if (toForm) {
    return html`<p class="note attn">
      ${result?.text ?? 'Nothing was sent. Your note is too long.'}
      <a href="#answer">Go to your answer</a>
    </p>`;
  }
  return result === undefined
    ? ''
    : html`<p class="note attn">${result.text}</p>`;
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

/** Text given back in its own form, when nothing was done with it. */
interface GivenBack {
  /** Refused for its length. */
  comment?: string;
  /** The host's note, for Accept and Decline. Refused for its length. */
  note?: string;
  /** The host's note, when accepting could not go ahead. */
  keptNote?: string;
}

/** What every form on this page sends besides its own fields. */
const formFields = (request: CohostRequest, csrfToken: string) =>
  html`<input type="hidden" name="_csrf" value="${csrfToken}" />
    <input type="hidden" name="id" value="${request.id}" />
    <input type="hidden" name="version" value="${request.version}" />`;

/** Accept and Decline share one note. Without `canAccept`, Decline only. */
function answerForm(
  request: CohostRequest,
  csrfToken: string,
  canAccept: boolean,
  given: GivenBack,
): SafeHtml {
  const decline = localUrl(COHOST_PATHS.decline);
  return html`${
      canAccept ? '' : html`<p class="note info">${notEnabled('accept')}</p>`
    }
    <form
      class="request-form"
      method="post"
      action="${canAccept ? localUrl(COHOST_PATHS.accept) : decline}"
    >
      ${formFields(request, csrfToken)}
      <label class="field"
        >Note to send with your answer (optional)
        <textarea
          name="note"
          rows="2"
          maxlength="${COHOST_TEXT_MAX}"
          aria-describedby="answer-note-hint"
        >
${given.note ?? given.keptNote ?? ''}</textarea>
        ${given.note === undefined ? '' : TOO_LONG}
      </label>
      <p class="muted" id="answer-note-hint">
        The volunteer will see your name with this note. ${NOTE_READERS}
      </p>
      ${
        canAccept
          ? html`<p class="muted">
              Accepting adds them as a host of the event on Meetup.
            </p>`
          : ''
      }
      <div class="actions">
        ${canAccept ? html`<button type="submit">Accept</button>` : ''}
        <button type="submit" class="ghost" formaction="${decline}">
          Decline
        </button>
      </div>
    </form>`;
}

/** A form that is one button. */
const buttonForm = (
  to: string,
  label: string,
  request: CohostRequest,
  csrfToken: string,
) =>
  html`<form method="post" action="${localUrl(to)}">
    ${formFields(request, csrfToken)}
    <button type="submit" class="ghost">${label}</button>
  </form>`;

/** What this person can do with the request now; '' for nothing. */
function actionFor(
  deps: CohostPageDeps,
  { request, viewer, event, eventsRead, lapsed }: LoadedRequest,
  csrfToken: string,
  given: GivenBack,
): SafeHtml | '' {
  const { status } = request;
  if (viewer === 'leader' || lapsed) {
    return '';
  }
  if (status === 'pending') {
    return viewer === 'volunteer'
      ? buttonForm(
          COHOST_PATHS.withdraw,
          'Withdraw my request',
          request,
          csrfToken,
        )
      : answerForm(
          request,
          csrfToken,
          deps.hosts.writesAllowed(request.eventId),
          given,
        );
  }
  const now = deps.now().getTime();
  const over = event ? new Date(event.dateTime).getTime() <= now : eventsRead;
  if (over) {
    return '';
  }
  // A change that lost its process may be tried again.
  const stuck = isStuck(request, deps.now());
  const unfinished = status === 'needs_hand';
  const canLeave = status === 'accepted' || unfinished || stuck;
  const allowed = deps.hosts.writesAllowed(request.eventId);
  const button = (action: ChangeAction, to: string, label: string) => {
    // One tried before may end without a change on Meetup.
    if (allowed || request.leaving !== null) {
      return buttonForm(to, label, request, csrfToken);
    }
    return html`<p class="muted">${notEnabled(action)}</p>`;
  };
  if (!canLeave) {
    return '';
  }
  if (isLeaving(request)) {
    const [you, them, there] =
      viewer === 'volunteer'
        ? ['you', 'you', 'ask a host to remove you there first']
        : ['the volunteer', 'them', 'remove them there first'];
    return html`<p>
        This takes ${you} off the event's hosts on Meetup. If Meetup no longer
        lists ${them}, it only closes the request.
        ${
          allowed
            ? ''
            : `Changing hosts from here isn't switched on for this event yet, so ${there}.`
        }
      </p>
      ${
        viewer === 'volunteer'
          ? button('step-down', COHOST_PATHS.stepDown, 'Finish stepping down')
          : button('remove', COHOST_PATHS.remove, 'Finish removing them')
      }`;
  }
  if (viewer === 'volunteer') {
    const stepDown = button('step-down', COHOST_PATHS.stepDown, 'Step down');
    return unfinished
      ? html`<p>
            Changed your mind? Withdraw if Meetup does not list you as a host
            yet. If it does, step down.
          </p>
          ${buttonForm(
            COHOST_PATHS.withdraw,
            'Withdraw my request',
            request,
            csrfToken,
          )}
          ${stepDown}`
      : stepDown;
  }
  const remove = button('remove', COHOST_PATHS.remove, 'Remove as co-host');
  const retry = html`<p>
      Look at the event on Meetup first. Retry adds them if they are missing,
      and checks the event again. It won't add them twice.
    </p>
    ${button('retry', COHOST_PATHS.retry, 'Retry')}`;
  if (unfinished) {
    return html`${retry}
      <p>
        If Meetup lists them and nothing else changed, this finishes by itself,
        usually within 15 minutes (10 AM to 8 PM Pacific). If the event is right
        as it is now, you can also accept it without another try.
      </p>
      ${buttonForm(
        COHOST_PATHS.confirm,
        "I've checked the event on Meetup",
        request,
        csrfToken,
      )}
      <p>
        If they should not co-host, remove them. If Meetup does not list them,
        you can decline instead.
      </p>
      ${allowed ? remove : ''}
      ${buttonForm(COHOST_PATHS.decline, 'Decline', request, csrfToken)}`;
  }
  return status === 'accepting' ? html`${retry} ${remove}` : remove;
}

/** The thread, inside the request's own card. */
function commentsSection(
  { request, viewer, event }: LoadedRequest,
  messages: SafeHtml,
  csrfToken: string,
  refused: string | undefined,
): SafeHtml {
  const who =
    viewer === 'volunteer' ? 'you' : html`${memberText(request.memberName)}`;
  return html`<section
    class="request-comments"
    aria-labelledby="request-comments"
  >
    <h2 id="request-comments">Comments on this request</h2>
    <p class="muted">
      Only about ${who} co-hosting
      ${event ? memberText(event.title) : 'this event'}. The volunteer, the
      event's hosts and the 1.5 Leadership Team can read these.
    </p>
    ${messages}
    <form
      class="request-form"
      method="post"
      action="${localUrl(COHOST_PATHS.comment)}"
    >
      ${formFields(request, csrfToken)}
      <label class="field"
        >Add a comment
        <textarea name="comment" rows="3" maxlength="${COHOST_TEXT_MAX}">
${refused ?? ''}</textarea>
        ${refused === undefined ? '' : TOO_LONG}
      </label>
      <button type="submit">Send comment</button>
    </form>
  </section>`;
}

export async function requestPage(
  deps: CohostPageDeps,
  loaded: LoadedRequest,
  res: Response,
  result: unknown,
  given: GivenBack = {},
): Promise<void> {
  const { session } = hostLocals(res);
  const { request, viewer, lapsed } = loaded;
  let comments: CohostComment[];
  let answer: CohostAnswer | undefined;
  try {
    const store = await deps.store();
    [comments, answer] = await Promise.all([
      store.comments(request.id),
      request.decisionNote ? store.answer(request.id) : undefined,
    ]);
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  // Attended and hosted counts only. The attended count leaves out no-shows
  // without saying so; suspensions and bans are never read here.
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
    const profile = meetupProfileUrl(request.meetupMemberId);
    record = html`<ul>
      ${
        profile
          ? html`<li>
              <a href="${profile}" rel="noopener noreferrer" target="_blank"
                >Meetup profile</a
              >
            </li>`
          : ''
      }
      <li>Events attended: ${shown(attended)}</li>
      <li>Events hosted: ${shown(hosted)}</li>
    </ul>`;
  }
  const status = statusOf(
    request,
    lapsed,
    isStuck(request, deps.now()),
    viewer === 'volunteer',
  );
  let code = 200;
  if (given.comment !== undefined || given.note !== undefined) {
    code = 422;
  } else if (given.keptNote !== undefined) {
    code = 409;
  }
  const action = actionFor(deps, loaded, session.csrfToken, given);
  const answering = viewer === 'host' && request.status === 'pending';
  const toForm =
    answering && action !== '' && (given.note ?? given.keptNote) !== undefined;
  // A failed step-down is the volunteer's to know; a failed accept is the hosts'.
  const failure =
    viewer !== 'volunteer' || request.status === 'accepted'
      ? request.failure
      : null;
  hostPage(res, {
    title: 'Co-host request',
    current: 'cohost',
    status: code,
    body: html`<div class="card">
      <h1>
        ${
          viewer === 'volunteer'
            ? 'Your co-host request'
            : html`${memberText(request.memberName)}
              ${
                // A removal under way or stuck is a leaving too, as Home says.
                isLeaving(request) || request.status === 'removing'
                  ? 'is leaving as a co-host'
                  : 'wants to co-host'
              }`
        }
      </h1>
      ${requestNotice(result, toForm)} ${eventLine(loaded)}
      <p>${status.badge}</p>
      <p>${status.text}</p>
      ${failure ? html`<p class="note attn">${failure}</p>` : ''} ${record}
      ${commentsSection(
        loaded,
        conversation(loaded, comments, answer, session),
        session.csrfToken,
        given.comment,
      )}
      ${
        action === ''
          ? ''
          : html`<section class="request-actions" aria-labelledby="answer">
              <h2 id="answer" tabindex="-1">
                ${answering ? 'Answer this request' : 'What you can do'}
              </h2>
              ${action}
            </section>`
      }
      <p><a href="${localUrl(HOST_BASE)}">Back to home</a></p>
    </div>`,
  });
}
