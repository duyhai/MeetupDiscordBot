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
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import {
  CohostPageDeps,
  field,
  isHostOf,
  plural,
  requestLink,
  storeUnavailable,
} from './cohostKit.js';
import { openEventCount } from './cohostList.js';
import { requestViewer, statusOf } from './cohostRequest.js';
import { dateLabel, hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';
import { openEventsNote } from './pathPage.js';

/** What co-hosting adds to Home. */
export interface CohostHome {
  /** For a host, the link to the events that need a co-host. A member has it in their path. */
  open: SafeHtml | '';
  /** The result of the last change, by the list of events. */
  notice: SafeHtml | '';
  /** The setting of one of their events, for that event's own row. */
  setting: (event: HostEvent) => SafeHtml | '';
  /** Requests waiting for them, and their own. */
  cards: SafeHtml | '';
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
    <button type="submit" class="ghost">
      Save<span class="sr-only"> co-host spots for ${event.title}</span>
    </button>
  </form>`;
}

/** Home's list of requests; nothing when there are none. */
function requestsCard(
  heading: string,
  rows: { request: CohostRequest; event: HostEvent; name: boolean }[],
  now: Date,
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
            >, ${dateLabel(event.dateTime)}
            ${statusOf(request, false, isStuck(request, now)).badge}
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
    now,
  );
}

const openEventsLine = async (deps: CohostPageDeps): Promise<SafeHtml> =>
  html`<p>
    ${openEventsNote(
      await readOrUndefined(
        'open events',
        async () => openEventCount(deps),
        deps.deadlineMs,
      ),
    )}
  </p>`;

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
  const waiting = (data?.requests ?? []).flatMap((request) => {
    const event = hosting.find((e) => e.id === request.eventId);
    return event !== undefined &&
      (request.status === 'pending' ||
        request.status === 'needs_hand' ||
        // It holds the event's one place for changes until someone tries again.
        isStuck(request, now)) &&
      requestViewer(request, event, session, false) === 'host' &&
      !hasLapsed(request, event, now)
      ? [{ request, event, name: true }]
      : [];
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
  return {
    open,
    cards: html`${requestsCard('People who want to co-host with you', waiting, now)}${own}`,
    notice: html`${homeNotice((query as Record<string, unknown>).cohosts)}${settingsNote}`,
    setting: (event) => {
      if (data === undefined || !canOpen(event)) {
        return '';
      }
      return spotsForm(
        event,
        data.openings.get(event.id),
        data.requests,
        session.csrfToken,
      );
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
