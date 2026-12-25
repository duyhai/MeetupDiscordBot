import crypto from 'node:crypto';

import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  canRemoveLate,
  lateAnswers,
  lateMark,
} from '../../lib/checkin/late.js';
import { CheckinNote, sendCheckinNote } from '../../lib/checkin/notes.js';
import {
  CheckinEvent,
  CheckinView,
  acceptedAnswers,
  allowedAnswers,
  buildCheckinView,
  canFinish,
  canUndo,
  countsOnOpening,
  personOf,
  phaseOf,
} from '../../lib/checkin/service.js';
import {
  CHECKIN_ANSWERS,
  CHECKIN_ID,
  CheckinAnswer,
  HostAnswer,
  isHostAnswer,
} from '../../lib/checkin/types.js';
import type { DecidingFeatureService } from '../../lib/features/service.js';
import { EventNotFoundError } from '../../lib/fees/rsvpRead.js';
import type { LogEntry } from '../../lib/helpers/discordLogger.js';
import { sniffImageType } from '../../lib/helpers/imageBytes.js';
import {
  CheckinFinishedError,
  CheckinStaleError,
  CheckinUnseenError,
  type PostgresCheckinRepository,
} from '../../lib/repositories/postgresCheckinRepository.js';
import { SafeUrl, html } from '../html.js';
import { isPreload } from '../navPolish.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { CHECKIN_PATHS, checkinPageUrl } from './checkinKit.js';
import { MARKED_AS, checkinBody } from './checkinPage.js';
import { hostPage, unavailable } from './hostPageKit.js';
import { hostLocals, refuseMember } from './hostRouter.js';
import { CHECKIN_SCRIPT } from './hostScripts.js';
import type { HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

const EVENT_ID = CHECKIN_ID;
const MEMBER_ID = CHECKIN_ID;
/** A time a phone sends, in milliseconds. */
const MILLIS = /^[0-9]{1,15}$/;
/** A phone's clock may be set back this much by its network, unnoticed. */
const CLOCK_SLACK_MS = 2_000;

export type CheckinStore = Pick<
  PostgresCheckinRepository,
  | 'photoChecked'
  | 'marksOf'
  | 'stateOf'
  | 'mark'
  | 'doubt'
  | 'countHereOnOpening'
  | 'finish'
  | 'claimNote'
  | 'releaseNote'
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

/**
 * Check-in pages one person may open in a minute, and with them the events
 * one person may have looked up in a minute by any route here: each lookup
 * of an event they were not just let into can cost Meetup reads with the
 * organizer credential.
 */
export const CHECKIN_VIEWS_PER_MINUTE = 60;
/** Photos one person may load in a minute: a few pages of a large event. */
export const CHECKIN_PHOTOS_PER_MINUTE = 600;
/**
 * Lookups in a minute that turn out not to be this person's to check in
 * (no such event, a cancelled one, somebody else's). After that every
 * event they are not already in is told to wait a minute, without a read
 * and in the same words whether or not there is such an event.
 */
export const CHECKIN_MISSES_PER_MINUTE = 10;
const TOO_MANY_MISSES =
  'You asked for several check-ins that you cannot open. Please wait a minute and try again.';
const TRY_AGAIN =
  'Check-in cannot be saved right now. Nothing was changed. Please try again in a minute.';
const LEADERSHIP_UNKNOWN =
  'Discord did not answer, so we cannot check that you are on the Leadership Team. Nothing was changed. Please try again in a minute.';
/** How long someone let into an event is not charged for looking it up again. */
const ADMITTED_MS = 60_000;

/**
 * The marker a page hands its script to tell one sign-in from another: a
 * hash of the session's own random token, so it names nobody and is not
 * the token. Marks kept on a phone under another marker are dropped.
 */
export const queueMarker = (csrfToken: string): string =>
  crypto
    .createHash('sha256')
    .update(`host-checkin-queue:${csrfToken}`)
    .digest('base64url')
    .slice(0, 16);

export interface CheckinRouteDeps {
  features: Pick<DecidingFeatureService, 'decide'>;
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
  missLimiter?: FixedWindowLimiter;
  now?: () => Date;
}

/**
 * Whether a person opened the page: not a HEAD request, and not a page the
 * browser fetched ahead of a click that may never come.
 */
const opened = (req: Request) =>
  req.method === 'GET' &&
  !['sec-purpose', 'purpose', 'x-moz'].some((name) => isPreload(req.get(name)));

/** An empty answer removes the mark. */
const undo = (answer: string) => answer === '';

const badge = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

/**
 * Who may ask at all: a host, or a member (the router lets a member session
 * reach these paths and no other host page). Asking is not being let in:
 * that is the event's own list of hosts, or the live Discord check, below.
 */
const mayAsk = (session: HostSession) =>
  session.role === 'host' ||
  session.role === 'member' ||
  session.role === 'leader';

/**
 * A member with no badge: here only for an event they host or co-host, and
 * otherwise answered as on any other host page.
 */
const plainMember = (session: HostSession) =>
  session.role === 'member' && !badge(session);

function refuse(
  res: Response,
  status: number,
  message: string,
  list?: SafeUrl,
  /** What the host typed and was not sent, so it is not lost with the page. */
  words?: string,
): void {
  hostPage(res, {
    title: 'Check-in',
    status,
    body: html`<div class="card">
      <h1>Check-in</h1>
      <p class="note attn">${message}</p>
      ${words ? html`<p class="ci-unsent">Your words: ${words}</p>` : ''}
      ${list ? html`<a class="button ghost" href="${list}">Back to check-in</a>` : ''}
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
  /** The event's id as Meetup gave it back: what is stored under. */
  eventId: string;
  event: CheckinEvent;
  session: HostSession;
  /** What they are to this event: one of its hosts, or leadership looking in. */
  via: 'host' | 'leadership';
}

/**
 * The host check-in routes. Each one checks, in this order: the flag (else
 * the normal 404), that the person is a host or a member, that the event id is one, that the event is this group's,
 * published and not cancelled (else 404; 503 when Meetup cannot say), and
 * that the person is one of the event's hosts or co-hosts, or is on the
 * Leadership Team right now (else 404, the same answer as for an event
 * that does not exist). A member without the leadership badge is let in
 * only to an event they host or co-host, their first; in every one of
 * those other cases they get the 403 of any host page. The page and its forms are never the permission:
 * every POST builds the list again and takes only an answer that list
 * offers this person.
 *
 *   GET  /events/:eventId/checkin                   the page
 *   POST /events/:eventId/checkin/mark              one person's answer, or undo
 *   POST /events/:eventId/checkin/note              a quiet note to leadership
 *   POST /events/:eventId/checkin/finish            finish
 *   GET  /events/:eventId/checkin/photo/:memberId   a going member's photo
 *
 * A cancelled event is refused exactly as an unknown one on all five.
 * Marks made before it was cancelled are left as they are in the store.
 *
 * Meetup reads are budgeted per person: a lookup of an event they were not
 * let into in the last minute comes out of the page's budget whichever
 * route asked, and lookups that turn out not to be theirs are capped lower
 * still, after which they are asked to wait a minute, with no read.
 *
 * A mark is answered 503, never 404 or 400, when the flag, Discord or the
 * photo store cannot be read: the page script keeps a mark on a 503.
 *
 * Opening the page is itself an answer in one case: a host or co-host of
 * the event who is on its going list is counted as here (countedOnOpening).
 *
 * Once check-in has closed, and for someone who has left the going list, a
 * mark can still be corrected by the Leadership Team only (late.ts): asked
 * live, for a host with the badge too. When Discord cannot say, nothing is
 * changed.
 *
 * Nothing here writes to Meetup, and nothing here reads leadership's
 * records about a member (tst/lib/checkin/isolation.test.ts).
 * CSRF, Origin and the action rate limit are the router's unsafe-method
 * guard. A member's photo is served only through the last route, to
 * someone who passed the checks above, for a member on that event's going
 * list, and only once check-in has opened.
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
  const misses =
    deps.missLimiter ??
    new FixedWindowLimiter(CHECKIN_MISSES_PER_MINUTE, 60_000);
  /** Who was let into which event, and until when that is remembered. */
  const admitted = new Map<string, number>();
  const isAdmitted = (key: string) => (admitted.get(key) ?? 0) > Date.now();
  const remember = (key: string) => {
    if (admitted.size >= 5_000) {
      const at = Date.now();
      admitted.forEach((until, old) => {
        if (until <= at) {
          admitted.delete(old);
        }
      });
      if (admitted.size >= 5_000) {
        admitted.clear();
      }
    }
    admitted.set(key, Date.now() + ADMITTED_MS);
  };
  const tooMany = (res: Response) =>
    refuse(res, 429, 'Too many requests. Please wait a minute and try again.');

  /** One look at an event for one person: may they check it in? */
  type Lookup =
    | { kind: 'in'; event: CheckinEvent; via: Access['via'] }
    /** No such event, a cancelled one, or not theirs. */
    | { kind: 'miss' }
    /** Discord could not say whether they are leadership. */
    | { kind: 'unsure' }
    | { kind: 'down'; error: unknown };

  async function lookUp(session: HostSession, asked: string): Promise<Lookup> {
    let event: CheckinEvent;
    try {
      event = await deps.event(asked);
    } catch (error: unknown) {
      return error instanceof EventNotFoundError
        ? { kind: 'miss' }
        : { kind: 'down', error };
    }
    if (event.cancelled || !EVENT_ID.test(event.eventId)) {
      // A cancelled event has no check-in, for its own hosts too.
      return { kind: 'miss' };
    }
    // A leader session is leadership's only, never a host's.
    const hosts =
      session.role !== 'leader' && event.hostIds.includes(session.userId);
    if (hosts) {
      return { kind: 'in', event, via: 'host' };
    }
    if (!badge(session) || !session.discordUserId) {
      return { kind: 'miss' };
    }
    try {
      if (!(await deps.isLeadership(session.discordUserId))) {
        return { kind: 'miss' };
      }
    } catch (error: unknown) {
      logger.warn(
        `Check-in leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return { kind: 'unsure' };
    }
    return { kind: 'in', event, via: 'leadership' };
  }

  /**
   * Lookups under way, so requests that arrive together (a page's photos
   * after a pause) are let in once and charged once. The key holds
   * everything about the session that the answer depends on.
   */
  const looking = new Map<string, Promise<Lookup>>();

  /** Undefined once it has answered (or declined, for the 404). */
  async function admit(
    req: Request,
    res: Response,
    next: express.NextFunction,
    route: 'page' | 'photo' | 'mark' | 'action',
  ): Promise<Access | undefined> {
    const { session } = hostLocals(res);
    const asked = req.params.eventId;
    const plain = plainMember(session);
    const decline = () => {
      if (plain) {
        refuseMember(res);
      } else {
        next('route');
      }
    };
    if (!mayAsk(session) || !EVENT_ID.test(asked)) {
      decline();
      return undefined;
    }
    // A phone keeps a mark that was answered 503 and drops one that was
    // answered 404, so for a mark "cannot tell" is never a 404.
    const cannotTell = () => {
      if (route === 'mark') {
        refuse(res, 503, TRY_AGAIN);
      } else {
        decline();
      }
    };
    let shown: boolean;
    try {
      shown = await deps.features.decide('check-in', {
        meetupMemberId: session.userId,
        leadership: badge(session),
      });
    } catch (error: unknown) {
      logger.warn(
        `Check-in hidden, its flag could not be read: ${error instanceof Error ? error.name : 'Error'}`,
      );
      cannotTell();
      return undefined;
    }
    if (!shown) {
      decline();
      return undefined;
    }
    const who = session.userId;
    const key = `${who}:${asked}`;
    // Someone not known to host this event is not told to wait: a member
    // gets no other answer here than on any host page.
    const wait = (message?: string) => {
      if (plain && !isAdmitted(key)) {
        refuseMember(res);
      } else if (message === undefined) {
        tooMany(res);
      } else {
        refuse(res, 429, message);
      }
    };
    if (route === 'photo' && !photoViews.take(who)) {
      wait();
      return undefined;
    }
    const lookKey = [
      key,
      session.role,
      badge(session),
      session.discordUserId,
    ].join(':');
    // From here to `looking.set` nothing waits, so requests that arrive
    // together cannot pass the limits together.
    let look = looking.get(lookKey);
    const starts = look === undefined && !isAdmitted(key);
    // Too many lookups that were not theirs: no read, and the same words
    // whether or not there is such an event.
    if (starts && misses.isLimited(who)) {
      wait(TOO_MANY_MISSES);
      return undefined;
    }
    // A page view always counts; any other route counts only when it
    // starts a lookup of an event this person was not just let into.
    if ((route === 'page' || starts) && !views.take(who)) {
      wait();
      return undefined;
    }
    if (look === undefined) {
      if (starts) {
        // Counted as a miss until it turns out not to be one.
        misses.take(who);
      }
      look = lookUp(session, asked).then((found) => {
        looking.delete(lookKey);
        if (starts && (found.kind === 'in' || found.kind === 'down')) {
          misses.release(who);
        }
        if (found.kind === 'in') {
          remember(key);
        }
        return found;
      });
      looking.set(lookKey, look);
    }
    const found = await look;
    if (found.kind === 'in') {
      const { event, via } = found;
      return { eventId: event.eventId, event, session, via };
    }
    if (found.kind === 'down') {
      unavailable(res, found.error);
    } else if (found.kind === 'unsure') {
      cannotTell();
    } else {
      decline();
    }
    return undefined;
  }

  /**
   * Whether the viewer is on the Leadership Team right now. Someone let in
   * as leadership was asked about a moment ago (lookUp); a host is asked
   * about here, and only one who has the badge.
   */
  async function leaderNow(access: Access): Promise<'yes' | 'no' | 'unsure'> {
    const { session, via } = access;
    if (via === 'leadership') {
      return 'yes';
    }
    if (!badge(session) || !session.discordUserId) {
      return 'no';
    }
    try {
      return (await deps.isLeadership(session.discordUserId)) ? 'yes' : 'no';
    } catch (error: unknown) {
      logger.warn(
        `Check-in leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return 'unsure';
    }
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
    let photosDown = false;
    try {
      facts = await (
        await deps.photos()
      ).facts([...going, ...marks.map((mark) => mark.memberId)]);
    } catch (error: unknown) {
      photosDown = true;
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
      photosDown,
      now: now(),
    });
  }

  /**
   * The list, with a host of this event counted as here when they open it
   * while check-in is open (the owner's decision). Never for leadership who
   * is only looking. The page matters more than this mark: when it cannot
   * be saved, or the list not read again, the list is shown as it was.
   */
  async function countedOnOpening(
    access: Access,
    view: CheckinView,
  ): Promise<CheckinView> {
    const viewerId = access.session.userId;
    if (access.via !== 'host' || !countsOnOpening(view, viewerId)) {
      return view;
    }
    try {
      const mark = await (
        await deps.store()
      ).countHereOnOpening({
        eventId: access.eventId,
        memberId: viewerId,
        at: now(),
      });
      return mark ? await viewOf(access) : view;
    } catch (error: unknown) {
      logger.warn(
        `Check-in could not count the host as here: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return view;
    }
  }

  const noteBase = (access: Access) => ({
    eventId: access.eventId,
    eventTitle: access.event.title,
    eventUrl: access.event.eventUrl,
    sentBy: access.session.userId,
    via: access.via,
  });

  /** `noteId`: the note that added words are for. Gives back the new note's id. */
  const send = async (note: CheckinNote, noteId?: string) => {
    let id: string | undefined;
    const sent = await sendCheckinNote(
      {
        post: deps.alert,
        claim: async (input) => {
          const claim = await (
            await deps.store()
          ).claimNote({ ...input, noteId });
          id = claim.id;
          return claim.state;
        },
        release: async (input) => (await deps.store()).releaseNote(input),
      },
      note,
    );
    return { sent, id };
  };

  const back = (
    res: Response,
    eventId: string,
    params: Record<string, string | undefined> = {},
    at?: string,
  ) => res.redirect(303, checkinPageUrl(eventId, params, at).href);

  router.get(CHECKIN_PATHS.page, (async (req, res, next) => {
    const access = await admit(req, res, next, 'page');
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
    if (opened(req)) {
      view = await countedOnOpening(access, view);
    }
    const member = (name: string) => {
      const value = query(req, name);
      return value !== undefined && MEMBER_ID.test(value) ? value : undefined;
    };
    const noted = query(req, 'noted');
    // Asked only where the page has something for leadership to correct.
    const leader =
      view.phase === 'closed' || view.leftList.length > 0 || member('removed')
        ? await leaderNow(access)
        : 'no';
    hostPage(res, {
      title: `Check-in: ${view.title}`,
      script: CHECKIN_SCRIPT,
      body: checkinBody(view, {
        csrfToken: access.session.csrfToken,
        viewerId: access.session.userId,
        via: access.via,
        change: member('change'),
        marked: member('marked'),
        removed: member('removed'),
        corrects: leader === 'no' ? undefined : leader,
        edit: query(req, 'edit') === '1',
        noted:
          noted === '1' || noted === 'added' || noted === 'not-added'
            ? 'sent'
            : noted === 'limit' || noted === 'failed' || noted === 'add-failed'
              ? noted
              : undefined,
        note: member('note'),
        about: member('about'),
        queueMarker: queueMarker(access.session.csrfToken),
      }),
    });
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.mark, (async (req, res, next) => {
    const { arrivedAt } = hostLocals(res);
    const access = await admit(req, res, next, 'mark');
    if (!access) {
      return;
    }
    const memberId = field(req, 'memberId');
    const answer = field(req, 'answer');
    /**
     * Tells leadership a host was not sure, once per event and person. A
     * note that cannot be recorded or posted never undoes the mark: the
     * person's row then says so, and offers to send it again. Gives back
     * what a refusal adds: a doubt counts though its mark was refused.
     */
    const tellNotSure = async (): Promise<string> => {
      if (answer !== 'not-sure') {
        return '';
      }
      const { sent } = await send({
        ...noteBase(access),
        kind: 'not-sure',
        memberId,
      }).catch((error: unknown) => {
        logger.warn(
          `Check-in note could not be recorded: ${error instanceof Error ? error.name : 'Error'}`,
        );
        return { sent: 'not-sent' as const };
      });
      return sent === 'not-sent' ? '' : ' Leadership knows you were not sure.';
    };
    const stale = (told = '') =>
      refuse(
        res,
        409,
        `That mark was made a while ago and the list has changed since. The list was not changed.${told}`,
      );
    let name = '';
    /** Taken away late: they are gone from the page, which then says so. */
    let removed = false;
    try {
      const view = await viewOf(access);
      // What the page was showing for this person when it was pressed.
      const shows = (req.body as Record<string, unknown>).seen;
      const latePerson = lateMark(view, memberId);
      const leader = latePerson ? await leaderNow(access) : 'no';
      if (leader === 'unsure') {
        refuse(
          res,
          503,
          LEADERSHIP_UNKNOWN,
          checkinPageUrl(access.eventId, {}, memberId),
        );
        return;
      }
      /** A mark only leadership can correct, and this is leadership. */
      const late = leader === 'yes';
      const found =
        late && latePerson
          ? { person: latePerson, photoCheck: false }
          : MEMBER_ID.test(memberId)
            ? personOf(view, memberId)
            : undefined;
      if (!found) {
        if (shows && !latePerson) {
          refuse(
            res,
            409,
            'That person is not on the going list any more, and there is no mark for them. Nothing was changed.',
            checkinPageUrl(access.eventId),
          );
          return;
        }
        refuse(res, 400, 'That person is not on the going list of this event.');
        return;
      }
      name = found.person.name;
      if (
        // A late correction is made on the page as it is now: one the page
        // script kept for later was pressed on an older list.
        (late &&
          (!shows || field(req, 't') !== '' || field(req, 'now') !== '')) ||
        (shows !== undefined &&
          shows !== '' &&
          !CHECKIN_ANSWERS.includes(shows as CheckinAnswer))
      ) {
        stale();
        return;
      }
      const viewerId = access.session.userId;
      const allowed = late
        ? undo(answer)
          ? canRemoveLate(view, memberId, viewerId)
          : isHostAnswer(answer) &&
            lateAnswers(view, memberId, viewerId).includes(answer)
        : undo(answer)
          ? canUndo(view, memberId) && memberId !== access.session.userId
          : isHostAnswer(answer) &&
            acceptedAnswers(view, memberId, access.session.userId).includes(
              answer,
            );
      if (
        !allowed &&
        view.photosDown &&
        !found.person.isHost &&
        (answer === 'matched' || answer === 'not-sure') &&
        allowedAnswers(view, memberId, access.session.userId).length > 0
      ) {
        // There may well be a photo; it cannot be read just now.
        refuse(res, 503, TRY_AGAIN);
        return;
      }
      if (!allowed) {
        refuse(
          res,
          400,

          memberId === access.session.userId
            ? late
              ? 'You cannot change your own mark. Someone else on the Leadership Team can.'
              : 'You cannot mark yourself. A co-host or leadership can.'
            : undo(answer)
              ? 'A mark cannot be removed now. You can change it to another answer.'
              : late
                ? 'Only Here or No-show can be recorded for this person now.'
                : 'That answer cannot be recorded for this person now.',
        );
        return;
      }
      // The page script says when the mark was made (`t`) and when it is
      // sending it (`now`), both by the phone's clock. Only the time
      // between them is used, so a phone whose clock is wrong changes
      // nothing: the mark is taken as made that long before the request
      // arrived, however long it then waited for Meetup or the list.
      // `s` orders this sign-in's own marks among themselves; whose they
      // are is read from the session, never from the request.
      const made = field(req, 't');
      const sent = field(req, 'now');
      const seq = field(req, 's');
      const queued = made !== '' || sent !== '';
      const arrived = new Date(now().getTime() - (Date.now() - arrivedAt));
      let at = arrived;
      /** No telling when it was made, or before check-in opened. */
      const timeless = async () => {
        if (answer === 'not-sure') {
          const { eventId } = access;
          const host = access.session.userId;
          await (await deps.store()).doubt({ eventId, memberId, host, at });
        }
        stale(await tellNotSure());
      };
      // The very answer that is stored, from a phone whose times cannot be
      // used: nothing to refuse. It is taken as given together with the
      // stored one, so it is never newer than anybody's later answer.
      const { mark: stored } = found.person;
      const repeats =
        (stored?.answer ?? '') === answer && stored?.automatic !== true;
      if (queued) {
        const between = Number(sent) - Number(made);
        if (
          !MILLIS.test(made) ||
          !MILLIS.test(sent) ||
          (seq !== '' && !MILLIS.test(seq))
        ) {
          // Not a time.
          await timeless();
          return;
        }
        at = new Date(at.getTime() - Math.max(between, 0));
        const usable =
          between >= -CLOCK_SLACK_MS && at.getTime() >= view.opensAt.getTime();
        if (!usable && repeats) {
          at = stored?.markedAt ?? view.opensAt;
        } else if (!usable) {
          // The phone's clock was put back since, so how long the mark waited
          // cannot be told; or it was made before check-in opened.
          at = arrived;
          await timeless();
          return;
        }
      }
      const stands = await (
        await deps.store()
      ).mark({
        eventId: access.eventId,
        memberId,
        answer: undo(answer) ? null : (answer as HostAnswer),
        markedBy: access.session.userId,
        at,
        ...(late && { late: true as const }),
        queued,
        seen:
          shows === undefined
            ? undefined
            : shows === ''
              ? null
              : (shows as CheckinAnswer),
        sent:
          queued && seq !== ''
            ? {
                client: queueMarker(access.session.csrfToken),
                seq: Number(seq),
              }
            : undefined,
      });
      removed = late && undo(answer);
      // `stands` is another answer when this one arrived out of order. The
      // doubt counts unless it was taken back or settled since.
      if (stands !== null && stands.answer !== 'matched') {
        await tellNotSure();
      }
    } catch (error: unknown) {
      if (error instanceof CheckinStaleError) {
        stale(await tellNotSure());
      } else if (error instanceof CheckinUnseenError) {
        const { standing } = error;
        const stored = standing
          ? MARKED_AS[standing.answer]
          : 'is not marked any more.';
        refuse(
          res,
          409,
          `${name} ${stored} That changed after your page was loaded, so your answer was not saved.${await tellNotSure()}`,
          checkinPageUrl(access.eventId, {}, memberId),
        );
      } else if (error instanceof CheckinFinishedError) {
        refuse(
          res,
          400,
          'A mark cannot be removed now. You can change it to another answer.',
        );
      } else {
        storeDown(res, error);
      }
      return;
    }
    if (req.accepts(['html', 'json']) === 'json') {
      res.status(204).end();
      return;
    }
    back(
      res,
      access.eventId,
      undo(answer)
        ? removed
          ? { removed: memberId }
          : {}
        : { marked: memberId },
      memberId,
    );
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.note, (async (req, res, next) => {
    const access = await admit(req, res, next, 'action');
    if (!access) {
      return;
    }
    const kind = field(req, 'kind');
    const memberId = field(req, 'memberId');
    const add = kind === 'not-on-list' && field(req, 'add') === '1';
    const text = add ? field(req, 'text').trim() : '';
    try {
      const view = await viewOf(access);
      if (view.phase !== 'open' && view.phase !== 'after') {
        refuse(
          res,
          400,
          'Notes can be sent while check-in is open.',
          undefined,
          text,
        );
        return;
      }
      if (kind === 'not-on-list') {
        // "Add to the note": words for the note the page showed, which are
        // not a note themselves and never use up the event's five. Nothing
        // typed sends nothing. A fourth addition, or words for a note that
        // is not the newest any more (a co-host may have reported somebody
        // since), are not sent: the host is told, and given the words back.
        const asked = field(req, 'note');
        const note = MEMBER_ID.test(asked) ? asked : undefined;
        const { sent, id } = !add
          ? await send({ ...noteBase(access), kind, text: '' })
          : text === ''
            ? { sent: 'sent', id: undefined }
            : await send(
                { ...noteBase(access), kind: 'not-on-list-add', text },
                note,
              );
        if (add && (sent === 'moved' || sent === 'limit')) {
          refuse(
            res,
            409,
            sent === 'moved' && (note === undefined || !view.newestNote)
              ? 'It is not known which note these words are for, so they were not sent.'
              : sent === 'moved'
                ? 'Another person was reported after your note, so your words were not sent.'
                : 'Words were already added to this note three times, so these were not sent.',
            checkinPageUrl(
              access.eventId,
              { noted: 'not-added', note },
              'note',
            ),
            text,
          );
          return;
        }

        const noted =
          sent === 'not-sent'
            ? add
              ? 'add-failed'
              : 'failed'
            : sent === 'limit'
              ? 'limit'
              : // The page script forgets the words it kept only for this.
                add && text !== '' && sent === 'sent'
                ? 'added'
                : '1';
        back(
          res,
          access.eventId,
          {
            noted,
            note: add ? note : sent === 'sent' ? id : undefined,
          },
          'note',
        );
        return;
      }
      const person = MEMBER_ID.test(memberId)
        ? personOf(view, memberId)?.person
        : undefined;
      // "Something to pass on" about anyone on the list; the "not sure"
      // note again, only for someone marked that way whose note did not go.
      if (
        person &&
        (kind === 'pass-on' ||
          (kind === 'not-sure' && person.mark?.answer === 'not-sure'))
      ) {
        const { sent } = await send({ ...noteBase(access), kind, memberId });
        back(
          res,
          access.eventId,
          sent === 'not-sent' ? { noted: 'failed', about: memberId } : {},
          memberId,
        );
        return;
      }
      refuse(res, 400, 'That note cannot be sent.');
    } catch (error: unknown) {
      storeDown(res, error);
    }
  }) as RequestHandler);

  router.post(CHECKIN_PATHS.finish, (async (req, res, next) => {
    const access = await admit(req, res, next, 'action');
    if (!access) {
      return;
    }
    try {
      const view = await viewOf(access);
      const may = canFinish(view, access.session.userId);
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
      // Everyone marked on the list just read must still be marked when
      // the store finishes: it checks again, alone, in its transaction.
      const done = await (
        await deps.store()
      ).finish(
        access.eventId,
        access.session.userId,
        now(),
        [...view.photoCheck, ...view.others]
          .filter((p) => p.mark !== null)
          .map((p) => p.memberId),
      );
      if (!done) {
        refuse(res, 400, 'Check-in can be finished once everyone is marked.');
        return;
      }
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    back(res, access.eventId);
  }) as RequestHandler);

  router.get(CHECKIN_PATHS.photo, (async (req, res, next) => {
    const access = await admit(req, res, next, 'photo');
    if (!access) {
      return;
    }
    const { memberId } = req.params;
    const { event } = access;
    if (
      // Only while the page shows photos: not before check-in opens.
      phaseOf(event.startsAt, event.endsAt, now()) === 'before' ||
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
    // nosniff also comes from baseSecurityHeaders; restated so this route
    // cannot lose it. setHeader, not res.type: nothing here may infer a
    // type or add a charset. The browser alone may keep the picture, for
    // five minutes: a page that is loaded again after each plain form post
    // (scripts off) then does not ask for every photo again and run into
    // the photo limit. No shared cache may keep it.
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(bytes);
  }) as RequestHandler);
}
