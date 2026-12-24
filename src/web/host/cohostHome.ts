import { Response } from 'express';

import { isStuck } from '../../lib/hostingPath/changeHosts.js';
import {
  MAX_HOSTS,
  hasLapsed,
  inTimeToAnswer,
  inTimeToVolunteer,
  maxSpots,
  spotsLeft,
} from '../../lib/hostingPath/cohostRules.js';
import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import type {
  CohostRequest,
  Opening,
} from '../../lib/repositories/postgresCohostRepository.js';
import { SafeHtml, SafeUrl, html, localUrl, memberText } from '../html.js';
import {
  CohostPageDeps,
  field,
  isHostOf,
  plural,
  requestLink,
  storeUnavailable,
} from './cohostKit.js';
import { openEventCount } from './cohostList.js';
import { isLeaving, requestViewer, statusOf } from './cohostRequest.js';
import { dateLabel, hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';
import { openEventsNote } from './pathPage.js';

/** What co-hosting adds to Home. */
export interface CohostHome {
  /**
   * For a host, in the greeting: who is waiting for them, and the events that
   * need a co-host. A member has the second in their path.
   */
  greeting: SafeHtml | '';
  /** The result of the last change, by the list of events. */
  notice: SafeHtml | '';
  /** One of their events: its setting and its people, to go under its row. */
  strip: (event: HostEvent) => SafeHtml | '';
  /** The requests they made themselves. */
  cards: SafeHtml | '';
  /** What waits for this host's answer, oldest first: one row each in "Needs you". */
  needs: CohostNeed[];
  /**
   * True only when the requests were read. An empty `needs` without it is
   * "could not tell", and Home must not say that nobody is waiting.
   */
  needsRead?: boolean;
  /**
   * True only when their own requests were read and none of them shows
   * "Did not finish". Home does not say "All caught up" above one that does.
   */
  ownClear?: boolean;
}

/** One co-host request that waits for this host. */
export interface CohostNeed {
  href: SafeUrl;
  memberName: string;
  event: HostEvent;
  /**
   * What is waiting: a new request to answer, or a change someone already
   * agreed to that did not finish (adding them, or their leaving).
   */
  kind: 'request' | 'adding' | 'leaving';
  askedAt: Date;
}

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
  /** A notice above asked the host to check the setting: show it. */
  open: boolean,
): SafeHtml {
  const max = maxSpots(event, requests);
  if (max === 0) {
    return html`<p class="muted cohost-full">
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
  const fold = html`<summary>
      ${spots === 0 ? 'Open spots' : 'Change spots'}<span class="sr-only">
        for ${event.title}</span
      >
    </summary>
    <div class="spots-fields">
      <select name="spots" aria-label="Co-host spots for ${event.title}">
        ${options}
      </select>
      <button type="submit" class="ghost">
        Save<span class="sr-only"> co-host spots for ${event.title}</span>
      </button>
    </div>`;
  return html`<form
    class="cohost-spots"
    method="post"
    action="${localUrl(`${HOST_BASE}/events/${event.id}/cohosts`)}"
  >
    <input type="hidden" name="_csrf" value="${csrfToken}" />
    <input type="hidden" name="version" value="${opening?.version ?? 0}" />
    <span>${openingState(event, opening, requests)}</span>
    ${
      open
        ? html`<details class="spots-edit" open>${fold}</details>`
        : html`<details class="spots-edit">${fold}</details>`
    }
  </form>`;
}

/** On the way out as a co-host, and a host has to finish it. */
const onTheWayOut = (request: CohostRequest) =>
  isLeaving(request) || request.status === 'removing';

/** Only a pending request is a question; the rest were answered and got stuck. */
function needKind(request: CohostRequest): CohostNeed['kind'] {
  if (onTheWayOut(request)) {
    return 'leaving';
  }
  return request.status === 'pending' ? 'request' : 'adding';
}

/** Who co-hosts through the site, and who is waiting for the hosts. */
function peopleOf(
  event: HostEvent,
  accepted: CohostRequest[],
  waiting: CohostRequest[],
  now: Date,
): SafeHtml {
  const person = (request: CohostRequest) =>
    html`<a href="${requestLink(request.id)}"
      >${memberText(request.memberName)}<span class="sr-only">
        for ${event.title}</span
      ></a
    >`;
  // "added here": Meetup may list more hosts than the site knows of.
  return html`${
    accepted.length === 0
      ? ''
      : html`<p>
          Co-hosts added here:
          ${accepted.map((r, i) => html`${i === 0 ? '' : ', '}${person(r)}`)}
        </p>`
  }${waiting.map((request) => {
    const kind = needKind(request);
    // The same words as "Needs you" on top, so the two never disagree.
    if (kind === 'adding') {
      return html`<p>Adding ${person(request)} as a co-host did not finish</p>`;
    }
    return html`<p>
      ${person(request)}
      ${kind === 'leaving' ? 'is leaving as a co-host' : 'wants to co-host'}
      ${statusOf(request, false, isStuck(request, now)).badge}
    </p>`;
  })}`;
}

/**
 * Their own requests; nothing when there are none. Each says what its own
 * page says to the person who asked (`own`): "Accepted" while a host still
 * has a change on Meetup to check, never "Needs a hand".
 */
function requestsCard(
  rows: { request: CohostRequest; event: HostEvent }[],
  now: Date,
): SafeHtml | '' {
  if (rows.length === 0) {
    return '';
  }
  return html`<div class="card">
    <h2>Your co-host requests</h2>
    <ul>
      ${rows.map(
        ({ request, event }) =>
          html`<li>
            <a href="${requestLink(request.id)}">${memberText(event.title)}</a>,
            ${dateLabel(event.dateTime)}
            ${statusOf(request, false, isStuck(request, now), true).badge}
          </li>`,
      )}
    </ul>
  </div>`;
}

/** Their own requests for events still coming up, or that they can't be read. */
async function ownRequestsCard(
  deps: CohostPageDeps,
  memberId: string,
): Promise<{ card: SafeHtml | ''; clear: boolean }> {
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
    return {
      clear: false,
      card: html`<div class="card">
        <h2>Your co-host requests</h2>
        <p class="note">
          Your co-host requests can't be loaded right now. Try again in a few
          minutes.
        </p>
      </div>`,
    };
  }
  const now = deps.now();
  const shown = read.requests.flatMap((request) => {
    const event = read.upcoming.find((e) => e.id === request.eventId);
    return event === undefined || hasLapsed(request, event, now)
      ? []
      : [{ request, event }];
  });
  return {
    // The two that show "Did not finish" on their card.
    clear: !shown.some(
      ({ request }) => isStuck(request, now) || isLeaving(request),
    ),
    card: requestsCard(shown, now),
  };
}

const openEventsLine = async (deps: CohostPageDeps): Promise<SafeHtml> =>
  openEventsNote(
    await readOrUndefined(
      'open events',
      async () => openEventCount(deps),
      deps.deadlineMs,
    ),
  );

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
  const [data, own, open] = await Promise.all([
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
    session.role === 'host' ? openEventsLine(deps) : ('' as const),
  ]);
  const waiting = (data?.requests ?? []).filter((request) => {
    const event = hosting.find((e) => e.id === request.eventId);
    return (
      event !== undefined &&
      (request.status === 'pending' ||
        request.status === 'needs_hand' ||
        // It holds the event's one place for changes until someone tries again.
        isStuck(request, now)) &&
      requestViewer(request, event, session, false) === 'host' &&
      !hasLapsed(request, event, now)
    );
  });
  const canOpen = (event: HostEvent) =>
    inTimeToVolunteer(event, now) && isHostOf(event, session.userId);
  // Requests wait longer than an event can be opened, so either counts.
  const settingsNote =
    data === undefined &&
    hosting.some((e) => inTimeToAnswer(e, now) && isHostOf(e, session.userId))
      ? html`<p class="note">
          Co-host settings can't be loaded right now, or requests to co-host
          with you.
        </p>`
      : '';
  const code = (query as Record<string, unknown>).cohosts;
  // These two notices say "check it below": the select must be on show.
  const check = code === 'stale' || code === 'invalid';
  const needs = waiting
    .map((request): CohostNeed => ({
      href: requestLink(request.id),
      memberName: request.memberName,
      // waiting keeps only requests whose event is in hosting.
      event: hosting.find((e) => e.id === request.eventId),
      kind: needKind(request),
      askedAt: request.createdAt,
    }))
    .sort((a, b) => a.askedAt.getTime() - b.askedAt.getTime());
  return {
    greeting: session.role === 'host' ? html`<p>${open}</p>` : '',
    needs: session.role === 'host' ? needs : [],
    needsRead: data !== undefined,
    cards: own.card,
    ownClear: own.clear,
    notice: html`${homeNotice((query as Record<string, unknown>).cohosts)}${settingsNote}`,
    strip: (event) => {
      if (data === undefined || !isHostOf(event, session.userId)) {
        return '';
      }
      const opening = data.openings.get(event.id);
      // Too late to change the spots does not mean too late to answer.
      const setting = canOpen(event)
        ? spotsForm(event, opening, data.requests, session.csrfToken, check)
        : '';
      const ofEvent = (r: CohostRequest) => r.eventId === event.id;
      const accepted = data.requests.filter(
        (r) => ofEvent(r) && r.status === 'accepted',
      );
      const asking = waiting.filter(ofEvent);
      if (accepted.length + asking.length > 0) {
        return html`<div class="cohost-box">
          ${setting}
          <div class="cohost-people">
            ${peopleOf(event, accepted, asking, now)}
          </div>
        </div>`;
      }
      if (setting === '') {
        return '';
      }
      return (opening?.spots ?? 0) === 0
        ? html`<div class="cohost-box slim">${setting}</div>`
        : html`<div class="cohost-box">${setting}</div>`;
    },
  };
}

/** POST /events/:eventId/cohosts: how many co-hosts the event is open to. */
export async function saveSpots(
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
