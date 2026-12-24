import { Response } from 'express';

import {
  COHOST_TEXT_MAX,
  MAX_WAITING,
  VolunteerFacts,
  closedForGood,
  inTimeToVolunteer,
  isOpen,
  spotsLeft,
  volunteerBlock,
} from '../../lib/hostingPath/cohostRules.js';
import { EVENTS_NEEDED } from '../../lib/hostingPath/progress.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type { CohostRequest } from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, SafeUrl, html, localUrl, memberText } from '../html.js';
import { eventLink } from '../links.js';
import {
  COHOST_PATHS,
  CohostPageDeps,
  TOO_LONG,
  field,
  plainText,
  plural,
  requestLink,
  storeUnavailable,
  tooLong,
  whenAndWhere,
} from './cohostKit.js';
import { announceNews } from './cohostTell.js';
import { hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import {
  COHOST_PAGE,
  EVENTS_UNAVAILABLE,
  GUIDE_PAGE,
  PATH_PAGE,
  QUIZ_UNAVAILABLE,
} from './pathPage.js';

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

/** Upcoming events this member is accepted for, soonest first; rejects like openEventCount. */
export async function upcomingAsCohost(
  deps: CohostPageDeps,
  memberId: string,
): Promise<{ title: string; dateTime: string; href: SafeUrl }[]> {
  const accepted = (await (await deps.store()).forMember(memberId)).filter(
    (r) => r.status === 'accepted' || r.status === 'removing',
  );
  if (accepted.length === 0) {
    return [];
  }
  const start = (e: { dateTime: string }) => new Date(e.dateTime).getTime();
  const now = deps.now().getTime();
  const upcoming = await deps.upcoming();
  return accepted
    .flatMap((request) => {
      const event = upcoming.find((e) => e.id === request.eventId);
      return event?.counted && start(event) > now
        ? [
            {
              title: event.title,
              dateTime: event.dateTime,
              href: requestLink(request.id),
            },
          ]
        : [];
    })
    .sort((a, b) => start(a) - start(b));
}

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

/** Their request for this event, unless they may ask again. */
const standingRequest = (event: HostEvent, viewer: ListViewer) => {
  const own = viewer.requests.find((r) => r.eventId === event.id);
  return own?.status === 'withdrawn' || own?.status === 'lapsed'
    ? undefined
    : own;
};
const blockFor = (event: HostEvent, viewer: ListViewer) =>
  volunteerBlock(viewer.facts, event, viewer.memberId, true);
const hasForm = (event: HostEvent, viewer: ListViewer) =>
  standingRequest(event, viewer) === undefined &&
  blockFor(event, viewer) === undefined;

/** Said at every note box. Whoever writes a note has to know this first. */
const NOTE_READERS =
  "The event's hosts and the 1.5 Leadership Team can read this.";

/**
 * Volunteer; or their request, or why not. An id is always a literal, so
 * the line on the first form (`first`) has it, and describes every box.
 */
function volunteerAction(
  event: HostEvent,
  viewer: ListViewer,
  refused: RefusedNote | undefined,
  first: boolean,
): SafeHtml | '' {
  const own = standingRequest(event, viewer);
  if (own !== undefined) {
    return html`<p>
      <a href="${requestLink(own.id)}">See your request</a>
    </p>`;
  }
  const block = blockFor(event, viewer);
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
      >Note for the hosts (optional)<span class="sr-only">
        of ${event.title}</span
      >
      <textarea
        name="note"
        rows="2"
        maxlength="${COHOST_TEXT_MAX}"
        aria-describedby="note-readers"
      >
${mine ?? ''}</textarea>
      ${mine === undefined ? '' : TOO_LONG}
    </label>
    ${
      first
        ? html`<p class="muted" id="note-readers">${NOTE_READERS}</p>`
        : html`<p class="muted">${NOTE_READERS}</p>`
    }
    <button type="submit">
      Volunteer to co-host<span class="sr-only"> ${event.title}</span>
    </button>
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
            These are all our upcoming events that are open to co-hosts, soonest
            first. Co-hosting is the best way to learn. You help an experienced
            host with one event. The hosts of the event answer your request.
          </p>`
    }
    ${
      counts === undefined
        ? html`<p class="muted">
            We can't load how many events each host has hosted right now.
          </p>`
        : ''
    }
    <p><a href="${localUrl(PATH_PAGE)}">Back to Become a host</a></p>
  </div>`;
  const firstForm = open.find(({ event }) => hasForm(event, viewer))?.event.id;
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
        ${volunteerAction(event, viewer, refused, event.id === firstForm)}
      </div>`,
  )}`;
}

export async function listPage(
  deps: CohostPageDeps,
  res: Response,
  result?: unknown,
  refused?: RefusedNote,
): Promise<void> {
  const { session } = hostLocals(res);
  const facts = await deps.facts(session.userId, session.role === 'host');
  const notReady = notReadyYet(facts);
  const page = (body: SafeHtml, status = 200) =>
    hostPage(res, {
      title: 'Co-host an event',
      current: 'cohost',
      status,
      body,
    });
  if (notReady) {
    page(
      html`<div class="card">
        <h1>Co-host an event</h1>
        ${notReady.body}
        <p><a href="${localUrl(PATH_PAGE)}">Back to Become a host</a></p>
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
export async function volunteer(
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
        current: 'cohost',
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
          closedForGood(
            r,
            upcoming.find((e) => e.id === r.eventId),
            now,
          ),
        )
        .map((r) => r.id),
    });
    if (outcome.code === 'created') {
      announceNews(deps, 'volunteered', outcome.request, event, session.userId);
      res.redirect(303, requestLink(outcome.request.id, 'sent').href);
      return;
    }
    back(outcome.code);
  } catch (error: unknown) {
    storeUnavailable(res, error);
  }
}
