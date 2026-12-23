import { Response } from 'express';
import { Logger } from 'tslog';

import {
  ChangeCode,
  acceptVolunteer,
  removeCohost,
} from '../../lib/hostingPath/changeHosts.js';
import type { CohostNews } from '../../lib/hostingPath/cohostMessages.js';
import type { LiveEvent } from '../../lib/hostingPath/liveEvent.js';
import type {
  CohostRequest,
  CohostStatus,
} from '../../lib/repositories/postgresCohostRepository.js';
import { html } from '../html.js';
import {
  CohostPageDeps,
  field,
  plainText,
  requestLink,
  storeUnavailable,
  tooLong,
} from './cohostKit.js';
import { loadRequest, requestPage } from './cohostRequest.js';
import type { ChangeAction } from './cohostResults.js';
import { announceNews } from './cohostTell.js';
import { hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';

const logger = new Logger({ name: 'hostDashboard' });

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/** The version a form was made from; -1 (matches none) for anything else. */
const versionIn = (body: unknown): number => {
  const sent = field(body, 'version');
  return /^[0-9]{1,9}$/.test(sent) ? Number(sent) : -1;
};

const toRequest = (res: Response, id: string, result: string) =>
  res.redirect(303, requestLink(id, result).href);

const notYourEvent = (res: Response) =>
  hostPage(res, {
    title: 'Not your event',
    status: 403,
    body: html`<div class="card">
      <h1>Not your event</h1>
      <p>Only a host of the event can answer this request.</p>
    </div>`,
  });

export async function decline(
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
    notYourEvent(res);
    return;
  }
  if (lapsed) {
    toRequest(res, request.id, 'closed');
    return;
  }
  const note = plainText(field(body, 'note'));
  if (request.status === 'pending' && tooLong(note)) {
    await requestPage(deps, loaded, res, undefined, { note });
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
  if (closed) {
    announceNews(
      deps,
      'declined',
      request,
      loaded.event,
      hostLocals(res).session.userId,
    );
  }
  toRequest(res, request.id, closed ? 'declined' : 'answered');
}

/**
 * The page stops waiting here, inside Heroku's 30 s, with room for the reads
 * before it. The change goes on, and the request shows how it ended.
 */
const CHANGE_DEADLINE_MS = 20_000;

/** The states each button is for; the store's claim checks again. */
const STARTS_FROM: Record<ChangeAction, readonly CohostStatus[]> = {
  accept: ['pending'],
  retry: ['needs_hand', 'accepting'],
  remove: ['accepted', 'removing'],
  'step-down': ['accepted', 'removing'],
};

const NEWS: Record<ChangeAction, CohostNews> = {
  accept: 'accepted',
  retry: 'accepted',
  remove: 'removed',
  'step-down': 'stepped-down',
};

/**
 * Accept, Retry, Remove and Step down. The events list behind loadRequest
 * may be 5 minutes old, so a host is checked again on a fresh read of the
 * event before anything is claimed.
 */
export async function changeHosts(
  deps: CohostPageDeps,
  action: ChangeAction,
  body: unknown,
  res: Response,
  next: () => void,
): Promise<void> {
  const loaded = await loadRequest(deps, field(body, 'id'), res, next);
  if (loaded === undefined) {
    return;
  }
  const { viewer, lapsed } = loaded;
  if (action === 'step-down' && viewer !== 'volunteer') {
    next();
    return;
  }
  if (action !== 'step-down' && viewer !== 'host') {
    notYourEvent(res);
    return;
  }
  if (lapsed || !STARTS_FROM[action].includes(loaded.request.status)) {
    toRequest(res, loaded.request.id, lapsed ? 'closed' : 'answered');
    return;
  }
  const note = plainText(field(body, 'note'));
  if (action === 'accept' && tooLong(note)) {
    await requestPage(deps, loaded, res, undefined, { note });
    return;
  }
  const actor = hostLocals(res).session.userId;
  // The version the person saw, so a page from before a change does nothing.
  const request = { ...loaded.request, version: versionIn(body) };
  const change = async (): Promise<ChangeCode | 'not-host'> => {
    if (!deps.hosts.writesAllowed(request.eventId)) {
      return 'not-enabled';
    }
    const hosts = {
      ...deps.hosts,
      store: await deps.store(),
      now: deps.now,
    };
    if (action === 'step-down') {
      return removeCohost(hosts, request, actor, 'stepped_down');
    }
    let event: LiveEvent | undefined;
    try {
      event = await hosts.read(request.eventId);
    } catch (error: unknown) {
      logger.warn(`Reading an event's hosts failed: ${errorName(error)}`);
      return 'unavailable';
    }
    if (event === undefined) {
      return 'cancelled';
    }
    if (!event.hostIds.includes(actor)) {
      return 'not-host';
    }
    if (action === 'remove') {
      return removeCohost(hosts, request, actor, 'removed');
    }
    return action === 'accept'
      ? acceptVolunteer(hosts, request, actor, note || null)
      : acceptVolunteer(hosts, request, actor);
  };
  let timer: NodeJS.Timeout | undefined;
  let answered = false;
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(() => {
      resolve('slow');
    }, deps.deadlineMs ?? CHANGE_DEADLINE_MS);
  });
  const run = change().then((code) => {
    if (code === 'done') {
      announceNews(deps, NEWS[action], request, loaded.event, actor);
    }
    return code;
  });
  // Still handled, and logged, if it fails after the page stopped waiting.
  run.catch((error: unknown) => {
    if (answered) {
      logger.error(
        `Changing a co-host failed after the page answered: ${errorName(error)}`,
      );
    }
  });
  try {
    const code = await Promise.race([run, slow]);
    answered = true;
    if (code === 'not-host') {
      notYourEvent(res);
    } else {
      toRequest(res, request.id, `${action}-${code}`);
    }
  } catch (error: unknown) {
    answered = true;
    storeUnavailable(res, error);
  } finally {
    clearTimeout(timer);
  }
}

export async function withdraw(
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
  if (closed) {
    announceNews(
      deps,
      'withdrawn',
      loaded.request,
      loaded.event,
      meetupMemberId,
    );
  }
  toRequest(res, id, closed ? 'withdrawn' : 'answered');
}

export async function comment(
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
  announceNews(deps, 'commented', loaded.request, loaded.event, session.userId);
  toRequest(res, id, 'commented');
}
