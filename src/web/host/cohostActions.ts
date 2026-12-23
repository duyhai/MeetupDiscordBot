import { Response } from 'express';

import type { CohostRequest } from '../../lib/repositories/postgresCohostRepository.js';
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
import { hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';

/** The version a form was made from; -1 (matches none) for anything else. */
const versionIn = (body: unknown): number => {
  const sent = field(body, 'version');
  return /^[0-9]{1,9}$/.test(sent) ? Number(sent) : -1;
};

const toRequest = (res: Response, id: string, result: string) =>
  res.redirect(303, requestLink(id, result).href);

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
  toRequest(res, id, 'commented');
}
