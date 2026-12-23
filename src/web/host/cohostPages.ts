import express, { RequestHandler } from 'express';

import { changeHosts, comment, decline, withdraw } from './cohostActions.js';
import { saveSpots } from './cohostHome.js';
import type { CohostPageDeps } from './cohostKit.js';
import { listPage, volunteer } from './cohostList.js';
import { loadRequest, requestPage } from './cohostRequest.js';
import { hostLocals } from './hostRouter.js';

export type { CohostHome } from './cohostHome.js';
export { cohostHome } from './cohostHome.js';
export type { CohostPageDeps } from './cohostKit.js';
export { openEventCount, upcomingAsCohost } from './cohostList.js';
export type { RequestViewer } from './cohostRequest.js';
export { requestViewer } from './cohostRequest.js';

/**
 * Co-hosting: the list of open events, a host's setting for their own, and
 * the request pages with their answers.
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

  router.post('/path/cohost/step-down', (async (req, res, next) => {
    await changeHosts(deps, 'step-down', req.body, res, next);
  }) as RequestHandler);

  (['accept', 'retry', 'confirm', 'remove'] as const).forEach((action) => {
    router.post(`/cohost/${action}`, (async (req, res, next) => {
      await changeHosts(deps, action, req.body, res, next);
    }) as RequestHandler);
  });

  router.post('/cohost/decline', (async (req, res, next) => {
    await decline(deps, req.body, res, next);
  }) as RequestHandler);

  router.post('/events/:eventId/cohosts', inAudience, (async (req, res) => {
    await saveSpots(deps, String(req.params.eventId), req.body, res);
  }) as RequestHandler);
}
