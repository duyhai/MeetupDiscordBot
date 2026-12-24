import { Response } from 'express';
import { Logger } from 'tslog';

import {
  ChangeCode,
  acceptAsItIs,
  acceptVolunteer,
  closeUnfinished,
  removeCohost,
} from '../../lib/hostingPath/changeHosts.js';
import type { RequestNews } from '../../lib/hostingPath/cohostMessages.js';
import type { LiveEvent } from '../../lib/hostingPath/liveEvent.js';
import type { CohostStatus } from '../../lib/repositories/postgresCohostRepository.js';
import { html } from '../html.js';
import {
  CohostPageDeps,
  field,
  plainText,
  requestLink,
  storeUnavailable,
  tooLong,
} from './cohostKit.js';
import {
  LoadedRequest,
  isLeaving,
  loadRequest,
  requestPage,
} from './cohostRequest.js';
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

/**
 * The page stops waiting here, inside Heroku's 30 s, with room for the reads
 * before it. The change goes on, and the request shows how it ended.
 */
const CHANGE_DEADLINE_MS = 20_000;

/** A fresh read of the event that rejects before Heroku's 30 s are over. */
async function readInTime(
  deps: CohostPageDeps,
  eventId: string,
): Promise<LiveEvent | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Meetup took too long'));
    }, deps.deadlineMs ?? CHANGE_DEADLINE_MS);
  });
  try {
    return await Promise.race([deps.hosts.read(eventId), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends a request as declined or withdrawn. One that needs a hand only after
 * a fresh read of the event: the volunteer may be a host on Meetup already,
 * and the person answering may not be one any more.
 */
async function close(
  deps: CohostPageDeps,
  { request: seen, event }: LoadedRequest,
  body: unknown,
  res: Response,
  to: 'declined' | 'withdrawn',
  actor: string,
  note: string | null,
): Promise<void> {
  const request = { ...seen, version: versionIn(body) };
  let result: string;
  try {
    const store = await deps.store();
    if (request.status === 'needs_hand') {
      const code = await closeUnfinished(
        { store, read: (id) => readInTime(deps, id) },
        request,
        to,
        actor,
        note,
      );
      if (code === 'not-host') {
        notYourEvent(res);
        return;
      }
      result = {
        done: to,
        stale: 'answered',
        unavailable: 'close-unavailable',
        'still-host': `${to === 'declined' ? 'decline' : 'withdraw'}-still-host`,
      }[code];
    } else {
      result = (await store.close(request.id, request.version, to, actor, note))
        ? to
        : 'answered';
    }
  } catch (error: unknown) {
    storeUnavailable(res, error);
    return;
  }
  if (result === to) {
    announceNews(deps, to, request, event, actor);
  }
  toRequest(res, request.id, result);
}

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
  if (isLeaving(request)) {
    toRequest(res, request.id, 'leaving');
    return;
  }
  if (lapsed) {
    toRequest(res, request.id, 'closed');
    return;
  }
  const note = plainText(field(body, 'note'));
  if (['pending', 'needs_hand'].includes(request.status) && tooLong(note)) {
    await requestPage(deps, loaded, res, undefined, { note });
    return;
  }
  const actor = hostLocals(res).session.userId;
  await close(deps, loaded, body, res, 'declined', actor, note || null);
}

/** The states each button is for; the store's claim checks again. */
const STARTS_FROM: Record<ChangeAction, readonly CohostStatus[]> = {
  accept: ['pending'],
  retry: ['needs_hand', 'accepting'],
  confirm: ['needs_hand'],
  // 'accepting' only once it is stuck, which the claim checks.
  remove: ['accepted', 'removing', 'needs_hand', 'accepting'],
  'step-down': ['accepted', 'removing', 'needs_hand', 'accepting'],
};

const NEWS: Record<ChangeAction, RequestNews> = {
  accept: 'accepted',
  retry: 'accepted',
  confirm: 'accepted',
  remove: 'removed',
  'step-down': 'stepped-down',
};

/** Ends of an accept that saved nothing, the note included. */
const NOT_ACCEPTED: ReadonlySet<string> = new Set<ChangeCode>([
  'busy',
  'stale',
  'full',
  'started',
  'cancelled',
  'unavailable',
  'not-enabled',
  'not-now',
]);

/** Read afresh. Rejects when it can't be told; the reason goes no further. */
export async function mayCohost(
  deps: Pick<CohostPageDeps, 'facts'>,
  memberId: string,
): Promise<boolean> {
  const { suspended, banned } = await deps.facts(memberId, true);
  if (suspended === undefined || banned === undefined) {
    throw new Error('standing not readable');
  }
  return !suspended && !banned;
}

/**
 * Accept, Retry, Remove, Step down and accepting as it is. The events list behind loadRequest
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
  if (['retry', 'confirm'].includes(action) && isLeaving(loaded.request)) {
    toRequest(res, loaded.request.id, 'leaving');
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
    // Accepting the event as it is sends nothing, nor may a removal tried before.
    const mayFinish = action === 'confirm' || request.leaving !== null;
    if (!mayFinish && !deps.hosts.writesAllowed(request.eventId)) {
      return 'not-enabled';
    }
    const hosts = {
      ...deps.hosts,
      store: await deps.store(),
      now: deps.now,
      mayCohost: async (memberId: string) => mayCohost(deps, memberId),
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
    if (action === 'confirm') {
      return acceptAsItIs(hosts, request, actor);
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
    } else if (action === 'accept' && note !== '' && NOT_ACCEPTED.has(code)) {
      // Nothing happened, so the note goes back into the form.
      const now = await loadRequest(deps, request.id, res, next);
      if (now !== undefined) {
        const result = `${action}-${code}`;
        await requestPage(deps, now, res, result, { keptNote: note });
      }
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
  if (isLeaving(loaded.request)) {
    toRequest(res, loaded.request.id, 'leaving');
    return;
  }
  const { meetupMemberId } = loaded.request;
  await close(deps, loaded, body, res, 'withdrawn', meetupMemberId, null);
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
