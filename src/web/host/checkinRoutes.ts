import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { CheckinNote, sendCheckinNote } from '../../lib/checkin/notes.js';
import {
  CheckinEvent,
  CheckinView,
  allowedAnswers,
  buildCheckinView,
  canFinish,
  canUndo,
  personOf,
} from '../../lib/checkin/service.js';
import { HostAnswer, isHostAnswer } from '../../lib/checkin/types.js';
import type { FeatureService } from '../../lib/features/service.js';
import { EventNotFoundError } from '../../lib/fees/rsvpRead.js';
import type { LogEntry } from '../../lib/helpers/discordLogger.js';
import { sniffImageType } from '../../lib/helpers/imageBytes.js';
import type { PostgresCheckinRepository } from '../../lib/repositories/postgresCheckinRepository.js';
import { html } from '../html.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { CHECKIN_PATHS, checkinPageUrl } from './checkinKit.js';
import { checkinBody } from './checkinPage.js';
import { hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { CHECKIN_SCRIPT } from './hostScripts.js';
import type { HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

const EVENT_ID = /^[0-9]{1,20}$/;
const MEMBER_ID = /^[1-9][0-9]{0,19}$/;

export type CheckinStore = Pick<
  PostgresCheckinRepository,
  | 'photoChecked'
  | 'marksOf'
  | 'stateOf'
  | 'mark'
  | 'finish'
  | 'claimNote'
  | 'notesOf'
>;

/** What the identity store knows of going members: no image bytes but one member's. */
export interface CheckinPhotos {
  /** Each known member's stored name, and whether a photo is on file. */
  facts(
    memberIds: readonly string[],
  ): Promise<Map<string, { name: string | null; hasPhoto: boolean }>>;
  /** One member's stored Meetup photo thumbnail. */
  thumb(memberId: string): Promise<Buffer | undefined>;
}

/** Check-in pages one person may open in a minute. Each can cost Meetup reads. */
export const CHECKIN_VIEWS_PER_MINUTE = 60;
/** Photos one person may load in a minute: a few pages of a large event. */
export const CHECKIN_PHOTOS_PER_MINUTE = 600;

export interface CheckinRouteDeps {
  features: Pick<FeatureService, 'enabled'>;
  /**
   * The event's hosts and going list, and when it ends. Rejects with
   * EventNotFoundError when there is no such event of this group, and with
   * anything else when it cannot tell.
   */
  event: (meetupEventId: string) => Promise<CheckinEvent>;
  store: () => Promise<CheckinStore>;
  photos: () => Promise<CheckinPhotos>;
  /** The live Leadership Team check, by Discord user id. */
  isLeadership: (discordUserId: string) => Promise<boolean>;
  /** The alerts channel in Discord: an embed, no pings. */
  alert: (entry: LogEntry) => Promise<unknown>;
  viewLimiter?: FixedWindowLimiter;
  photoLimiter?: FixedWindowLimiter;
  now?: () => Date;
}

/** An empty answer removes the mark. */
const undo = (answer: string) => answer === '';

const badge = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

function refuse(res: Response, status: number, message: string): void {
  hostPage(res, {
    title: 'Check-in',
    status,
    body: html`<div class="card">
      <h1>Check-in</h1>
      <p class="note attn">${message}</p>
    </div>`,
  });
}

function storeDown(res: Response, error: unknown): void {
  logger.warn(
    `Check-in store read or write failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  refuse(
    res,
    503,
    'Check-in cannot be loaded or saved right now. Nothing was changed. Please try again in a minute.',
  );
}

const field = (req: Request, name: string): string => {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
};

const query = (req: Request, name: string): string | undefined => {
  const value = req.query[name];
  return typeof value === 'string' ? value : undefined;
};

interface Access {
  eventId: string;
  event: CheckinEvent;
  session: HostSession;
  via: 'host' | 'leadership';
}

/**
 * The host check-in routes. Each one checks, in this order: the flag (else
 * the normal 404), that the event id is one, that the event is this
 * group's and published (else 404; 503 when Meetup cannot say), and that
 * the person is one of the event's hosts or co-hosts, or is on the
 * Leadership Team right now (else 404, the same answer as for an event
 * that does not exist). The page and its forms are never the permission:
 * every POST builds the list again and takes only an answer that list
 * offers this person.
 *
 *   GET  /events/:eventId/checkin                   the page
 *   POST /events/:eventId/checkin/mark              one person's answer, or undo
 *   POST /events/:eventId/checkin/note              a quiet note to leadership
 *   POST /events/:eventId/checkin/finish            finish
 *   GET  /events/:eventId/checkin/photo/:memberId   a going member's photo
 *
 * Nothing here writes to Meetup, and nothing here reads leadership's
 * records about a member (tst/lib/checkin/isolation.test.ts).
 * CSRF, Origin and the action rate limit are the router's unsafe-method
 * guard. A member's photo is served only through the last route, to
 * someone who passed the checks above, for a member on that event's going
 * list.
 */
export function registerCheckinRoutes(
  router: express.Router,
  deps: CheckinRouteDeps,
): void {
  const now = deps.now ?? (() => new Date());
  const views =
    deps.viewLimiter ??
    new FixedWindowLimiter(CHECKIN_VIEWS_PER_MINUTE, 60_000);
  const photoViews =
    deps.photoLimiter ??
    new FixedWindowLimiter(CHECKIN_PHOTOS_PER_MINUTE, 60_000);

  /** Undefined once it has answered (or declined, for the 404). */
  async function admit(
    req: Request,
    res: Response,
    next: express.NextFunction,
    limiter?: FixedWindowLimiter,
  ): Promise<Access | undefined> {
    const { session } = hostLocals(res);
    const shown = await deps.features.enabled('check-in', {
      meetupMemberId: session.userId,
      leadership: badge(session),
    });
    const { eventId } = req.params;
    if (!shown || session.role !== 'host' || !EVENT_ID.test(eventId)) {
      next('route');
      return undefined;
    }
    if (limiter && !limiter.take(session.userId)) {
      refuse(
        res,
        429,
        'Too many requests. Please wait a minute and try again.',
      );
      return undefined;
    }
    let event: CheckinEvent;
    try {
      event = await deps.event(eventId);
    } catch (error: unknown) {
      if (error instanceof EventNotFoundError) {
        next('route');
      } else {
        unavailable(res, error);
      }
      return undefined;
    }
    if (event.hostIds.includes(session.userId)) {
      return { eventId, event, session, via: 'host' };
    }
    let leader = false;
    if (badge(session) && session.discordUserId) {
      try {
        leader = await deps.isLeadership(session.discordUserId);
      } catch (error: unknown) {
        logger.warn(
          `Check-in leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }
    if (!leader) {
      next('route');
      return undefined;
    }
    return { eventId, event, session, via: 'leadership' };
  }

  /** The list as it stands. Rejects when the check-in store cannot be read. */
  async function viewOf(access: Access): Promise<CheckinView> {
    const { eventId, event } = access;
    const store = await deps.store();
    const going = event.going.map((person) => person.meetupMemberId);
    const [marks, state, checked, notes] = await Promise.all([
      store.marksOf(eventId),
      store.stateOf(eventId),
      store.photoChecked(going),
      store.notesOf(eventId),
    ]);
    // Without the photo store the page still works: nobody has a photo to
    // compare, so nobody is recorded as photo-checked and they are asked
    // again next time.
    let facts = new Map<string, { name: string | null; hasPhoto: boolean }>();
    try {
      facts = await (
        await deps.photos()
      ).facts([...going, ...marks.map((mark) => mark.memberId)]);
    } catch (error: unknown) {
      logger.warn(
        `Check-in photo facts failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    const names = new Map<string, string>();
    const photos = new Set<string>();
    facts.forEach((fact, id) => {
      if (fact.hasPhoto) {
        photos.add(id);
      }
      if (fact.name) {
        names.set(id, fact.name);
      }
    });
    return buildCheckinView({
      eventId,
      event,
      marks,
      checked,
      state,
      photos,
      notes,
      names,
      now: now(),
    });
  }

  const noteBase = (access: Access) => ({
    eventId: access.eventId,
    eventTitle: access.event.title,
    eventUrl: access.event.eventUrl,
    hostId: access.session.userId,
  });

  const send = async (note: CheckinNote) =>
    sendCheckinNote(
      {
        post: deps.alert,
        claim: async (input) => (await deps.store()).claimNote(input),
      },
      note,
    );

  const back = (
    res: Response,
    eventId: string,
    params: Record<string, string | undefined> = {},
    at?: string,
  ) => res.redirect(303, checkinPageUrl(eventId, params, at).href);

  router.get(CHECKIN_PATHS.page, (async (req, res, next) => {
    const access = await admit(req, res, next, views);
    if (!access) {
      return;
    }
    let view: CheckinView;
    try {
      view = await viewOf(access);
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    const member = (name: string) => {
      const value = query(req, name);
      return value !== undefined && MEMBER_ID.test(value) ? value : undefined;
    };
    const noted = query(req, 'noted');
    hostPage(res, {
      title: `Check-in: ${view.title}`,
      script: CHECKIN_SCRIPT,
      body: checkinBody(view, {
        csrfToken: access.session.csrfToken,
        viewerId: access.session.userId,
        via: access.via,
        change: member('change'),
        marked: member('marked'),
        edit: query(req, 'edit') === '1',

        noted: noted === '1' ? 'sent' : noted === 'limit' ? 'limit' : undefined,
      }),
    });
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.mark, (async (req, res, next) => {
    const access = await admit(req, res, next);
    if (!access) {
      return;
    }
    const memberId = field(req, 'memberId');
    const answer = field(req, 'answer');
    try {
      const view = await viewOf(access);
      const found = MEMBER_ID.test(memberId)
        ? personOf(view, memberId)
        : undefined;
      if (!found) {
        refuse(res, 400, 'That person is not on the going list of this event.');
        return;
      }
      const allowed = undo(answer)
        ? canUndo(view, memberId)
        : isHostAnswer(answer) &&
          allowedAnswers(view, memberId, access.session.userId).includes(
            answer,
          );
      if (!allowed) {
        refuse(
          res,
          400,
          undo(answer)
            ? 'A mark cannot be removed now. You can change it to another answer.'
            : 'That answer cannot be recorded for this person now.',
        );
        return;
      }
      await (
        await deps.store()
      ).mark({
        eventId: access.eventId,
        memberId,
        answer: undo(answer) ? null : (answer as HostAnswer),
        markedBy: access.session.userId,
        at: now(),
      });
      if (answer === 'not-sure') {
        // Once per event and person. A note that cannot be recorded or
        // posted never undoes the mark or shows the host an error.
        await send({ ...noteBase(access), kind: 'not-sure', memberId }).catch(
          (error: unknown) => {
            logger.warn(
              `Check-in note could not be recorded: ${error instanceof Error ? error.name : 'Error'}`,
            );
          },
        );
      }
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    if (req.accepts(['html', 'json']) === 'json') {
      res.status(204).end();
      return;
    }
    back(
      res,
      access.eventId,
      undo(answer) ? {} : { marked: memberId },
      memberId,
    );
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.note, (async (req, res, next) => {
    const access = await admit(req, res, next);
    if (!access) {
      return;
    }
    const kind = field(req, 'kind');
    const memberId = field(req, 'memberId');
    try {
      const view = await viewOf(access);
      if (view.phase !== 'open' && view.phase !== 'after') {
        refuse(res, 400, 'Notes can be sent while check-in is open.');
        return;
      }
      if (kind === 'not-on-list') {
        if (field(req, 'add') === '1') {
          // "Add to the note": words for the newest note, which are not a
          // note themselves and never use up the event's five. Nothing
          // typed sends nothing; so does a fourth addition, or one with no
          // note to add to, and the host is not shown an error for it.
          const text = field(req, 'text').trim();
          if (text !== '') {
            await send({ ...noteBase(access), kind: 'not-on-list-add', text });
          }
          back(res, access.eventId, { noted: '1' }, 'note');
          return;
        }
        const sent = await send({ ...noteBase(access), kind, text: '' });
        back(
          res,
          access.eventId,
          { noted: sent === 'limit' ? 'limit' : '1' },
          'note',
        );
        return;
      }
      if (
        kind === 'pass-on' &&
        MEMBER_ID.test(memberId) &&
        personOf(view, memberId)
      ) {
        await send({ ...noteBase(access), kind, memberId });
        back(res, access.eventId, {}, memberId);
        return;
      }
      refuse(res, 400, 'That note cannot be sent.');
    } catch (error: unknown) {
      storeDown(res, error);
    }
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.finish, (async (req, res, next) => {
    const access = await admit(req, res, next);
    if (!access) {
      return;
    }
    try {
      const view = await viewOf(access);
      const may = canFinish(view);
      if (may.ok === false) {
        refuse(
          res,
          400,
          may.reason === 'unmarked'
            ? 'Check-in can be finished once everyone is marked.'
            : 'Check-in cannot be finished now.',
        );
        return;
      }
      await (
        await deps.store()
      ).finish(access.eventId, access.session.userId, now());
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    back(res, access.eventId);
  }) as RequestHandler);

  router.get(CHECKIN_PATHS.photo, (async (req, res, next) => {
    const access = await admit(req, res, next, photoViews);
    if (!access) {
      return;
    }
    const { memberId } = req.params;
    if (
      !MEMBER_ID.test(memberId) ||
      !access.event.going.some((person) => person.meetupMemberId === memberId)
    ) {
      next('route');
      return;
    }
    let bytes: Buffer | undefined;
    try {
      bytes = await (await deps.photos()).thumb(memberId);
    } catch (error: unknown) {
      logger.warn(
        `Check-in photo read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    const type = Buffer.isBuffer(bytes) ? sniffImageType(bytes) : undefined;
    if (!Buffer.isBuffer(bytes) || type === undefined) {
      next('route');
      return;
    }
    // no-store and nosniff also come from baseSecurityHeaders; restated so
    // this route cannot lose them. setHeader, not res.type: nothing here
    // may infer a type or add a charset.
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(bytes);
  }) as RequestHandler);
}
