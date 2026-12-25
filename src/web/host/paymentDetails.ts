import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import type { DecidingFeatureService } from '../../lib/features/service.js';
import {
  Handles,
  METHOD_NAMES,
  PAY_METHODS,
  PayMethod,
  handleProblem,
  normalizeHandle,
  shownHandle,
} from '../../lib/fees/feeRules.js';
import type { ReadLimit } from '../../lib/repositories/dashboardPool.js';
import type {
  HandleChanges,
  PostgresEventFeeRepository,
} from '../../lib/repositories/postgresEventFeeRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { SafeHtml, html, pageLink } from '../html.js';
import { METHOD_HELP, errorText, hiddenWas, methodField } from './feePages.js';
import { audienceOf } from './feeRoutes.js';
import { PAYMENT_DETAILS_PAGE, PAYMENT_DETAILS_TITLE } from './hostLayout.js';
import { hostPage } from './hostPageKit.js';
import { hostLocals, refuseMember } from './hostRouter.js';
import { HOST_BASE, HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

const DELETE_PAGE = `${PAYMENT_DETAILS_PAGE}/delete`;
/** The longest any page waits to know whether its menu shows the item. */
const MENU_DEADLINE_MS = 1_000;
/** The longest the database may spend on that question. */
const MENU_READ: ReadLimit = { timeoutMs: 500 };
/** After one that failed, no page asks the database again for this long. */
export const MENU_PAUSE_MS = 5_000;
/** Of what was typed, how much is shown again beside its message. */
const TYPED_MAX = 200;

export interface PaymentDetailsDeps {
  fees: () => Promise<
    Pick<
      PostgresEventFeeRepository,
      'handlesOf' | 'changeHandles' | 'deleteHandles'
    >
  >;
  /** `decide`: "off" and "cannot be read" are different answers here. */
  features: Pick<DecidingFeatureService, 'decide'>;
}

type PerMethod<T> = Partial<Record<PayMethod, T>>;

const savedOnes = (handles: Handles) =>
  PAY_METHODS.filter((method) => handles[method] !== undefined);

/** 'Venmo', 'Venmo and Zelle', 'Venmo, PayPal and Zelle'. */
function namesOf(methods: readonly PayMethod[]): string {
  const names = methods.map((method) => METHOD_NAMES[method]);
  return names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const csrf = (session: HostSession) =>
  html`<input type="hidden" name="_csrf" value="${session.csrfToken}" />`;

// One literal per method: names are never interpolated (html.ts).
function hiddenTyped(method: PayMethod, value: string): SafeHtml {
  switch (method) {
    case 'venmo':
      return html`<input type="hidden" name="venmo" value="${value}" />`;
    case 'paypal':
      return html`<input type="hidden" name="paypal" value="${value}" />`;
    case 'zelle':
      return html`<input type="hidden" name="zelle" value="${value}" />`;
    default:
      return html`<input type="hidden" name="cashapp" value="${value}" />`;
  }
}

interface FormView {
  /** What the page showed as saved, in its stored form. */
  was: PerMethod<string>;
  typed: PerMethod<string>;
  errors: PerMethod<string>;
}

const viewOf = (handles: Handles): FormView => ({
  was: handles,
  typed: Object.fromEntries(
    savedOnes(handles).map((m) => [m, shownHandle(m, handles[m] ?? '')]),
  ),
  errors: {},
});

/** Never the drawing on this page: it is about money. */
function show(
  res: Response,
  body: SafeHtml,
  page: { status?: number; heading?: string; notice?: SafeHtml | '' } = {},
): void {
  const heading = page.heading ?? PAYMENT_DETAILS_TITLE;
  hostPage(res, {
    title: heading,
    current: 'payment-details',
    status: page.status,
    body: html`<p class="crumb">
        <a href="${pageLink(HOST_BASE)}">Home</a> › ${PAYMENT_DETAILS_TITLE}
      </p>
      <div class="hello"><h1>${heading}</h1></div>
      ${page.notice ?? ''}
      <div class="card narrow">${body}</div>`,
  });
}

const attention = (text: string) => html`<p class="note attn">${text}</p>`;
const information = (text: string) => html`<p class="note info">${text}</p>`;

const deleteAll = () =>
  html`<a class="button ghost" href="${pageLink(DELETE_PAGE)}">Delete all</a>`;
const backHome = () =>
  html`<div class="actions">
    <a class="button ghost" href="${pageLink(HOST_BASE)}">Back to Home</a>
  </div>`;

/** The page as drawn (D107, option B). */
function form(session: HostSession, view: FormView): SafeHtml {
  return html`<form method="post" action="${pageLink(PAYMENT_DETAILS_PAGE)}">
    ${csrf(session)}
    <p class="muted">
      Where people pay you when your event has a fee. A change shows right away
      on the pay pages that use it.
    </p>
    ${PAY_METHODS.map(
      (method) =>
        html`<div class="handle plain">
          ${methodField(method, view.typed[method] ?? '')}
          <small>${METHOD_HELP[method]}</small>
          ${view.errors[method] ? html`<small>${errorText(view.errors[method])}</small>` : ''}
          ${hiddenWas(method, view.was[method] ?? '')}
        </div>`,
    )}
    <p class="fine">
      Empty a field to delete that one. A new one here is not added to a fee you
      already set, unless you ticked it there.
    </p>
    <div class="lock">
      <b>Who sees these:</b> only signed-in members going to your event, until
      14 days after it. Never on a public page.
    </div>
    <div class="actions">
      <button type="submit">Save</button>
      ${savedOnes(view.was).length > 0 ? deleteAll() : ''}
    </div>
  </form>`;
}

const savedList = (handles: Handles) =>
  html`<ul>
    ${savedOnes(handles).map(
      (method) =>
        html`<li>
          <strong>${METHOD_NAMES[method]}</strong>:
          ${shownHandle(method, handles[method] ?? '')}
        </li>`,
    )}
  </ul>`;

/**
 * Event fees are off for them, or (`on` undefined) that cannot be read:
 * what is left is to look and to delete.
 */
const deleteOnly = (handles: Handles, on: false | undefined) =>
  html`<p>
      ${
        on === false
          ? 'Event fees are off for you right now'
          : 'We cannot tell right now if event fees are on for you'
      },
      so you can only delete these.
    </p>
    ${savedList(handles)}
    <div class="actions">${deleteAll()}</div>`;

/** A text the host pasted themselves is out of this site's reach. */
const pasted = (one: boolean) =>
  html`<p>
    If you pasted ${one ? 'it' : 'them'} into an event description on Meetup,
    change that too.
  </p>`;

function askAll(session: HostSession, handles: Handles): SafeHtml {
  return html`${savedList(handles)}
    <p>
      Pay pages that use these will then say that you have not added a way to
      pay yet.
    </p>
    ${pasted(savedOnes(handles).length === 1)}
    <form method="post" action="${pageLink(DELETE_PAGE)}">
      ${csrf(session)}
      <div class="actions">
        <button type="submit">Delete all</button>
        <a class="button ghost" href="${pageLink(PAYMENT_DETAILS_PAGE)}"
          >Keep them</a
        >
      </div>
    </form>`;
}

function askSome(
  session: HostSession,
  view: FormView,
  gone: readonly PayMethod[],
  others: boolean,
): SafeHtml {
  const one = gone.length === 1;
  return html`<p>
      Nothing is saved
      yet.${others ? ' Your other changes are saved with this.' : ''}
    </p>
    <p>
      Pay pages that use
      ${one ? 'it stop showing it' : 'them stop showing them'}. A pay page with
      no other way to pay says that you have not added one yet.
    </p>
    ${pasted(one)}
    <form method="post" action="${pageLink(PAYMENT_DETAILS_PAGE)}">
      ${csrf(session)}
      ${PAY_METHODS.map(
        (method) =>
          html`${hiddenTyped(method, view.typed[method] ?? '')}${hiddenWas(method, view.was[method] ?? '')}`,
      )}
      <input type="hidden" name="sure" value="${gone.join(' ')}" />
      <div class="actions">
        <button type="submit">${others ? 'Delete and save' : 'Delete'}</button>
        <a class="button ghost" href="${pageLink(PAYMENT_DETAILS_PAGE)}"
          >${one ? 'Keep it' : 'Keep them'}</a
        >
      </div>
    </form>`;
}

const CHANGED_SINCE =
  'Your details changed after you opened this page. Nothing was saved. This is how they are now.';

/**
 * The sent form against what is stored now. Only a field that differs from
 * what their page showed is a change, so an old tab never undoes the rest;
 * one that was not sent at all is left alone.
 */
function readForm(body: Record<string, unknown>, stored: Handles) {
  const view: FormView = { was: {}, typed: {}, errors: {} };
  const changes: HandleChanges = {};
  let stale = false;
  for (const method of PAY_METHODS) {
    const raw = body[method];
    const sentWas = body[`was_${method}`];
    const was =
      typeof sentWas === 'string' && sentWas !== ''
        ? sentWas.slice(0, TYPED_MAX)
        : undefined;
    view.was[method] = was;
    if (typeof raw === 'string') {
      view.typed[method] = raw.slice(0, TYPED_MAX);
      const empty = raw.trim() === '';
      const to = empty ? undefined : normalizeHandle(method, raw);
      if (!empty && to === undefined) {
        view.errors[method] = handleProblem(method);
      } else if (to !== was && to !== stored[method]) {
        changes[method] = { from: was, to };
        stale ||= stored[method] !== was;
      }
    }
  }
  const changed = PAY_METHODS.filter((m) => changes[m] !== undefined);
  return {
    view,
    changes,
    stale,
    gone: changed.filter((m) => changes[m]?.to === undefined),
    count: changed.length,
  };
}

function storeDown(res: Response, error: unknown): void {
  // The name only: a message could carry a detail.
  logger.warn(
    `Own payment details read or write failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  show(
    res,
    html`${attention(
      'Your payment details cannot be loaded or changed right now. Please try again in a few minutes.',
    )}${backHome()}`,
    { status: 503 },
  );
}

/**
 * The menu's reads, one after another, whoever asks: together they never
 * hold more than one database connection, and wait here and not in the
 * pool's queue. `ask` answers undefined without reading when its turn comes
 * after `until`, or within MENU_PAUSE_MS of a read that the store failed.
 */
function menuReads() {
  let last: Promise<unknown> = Promise.resolve();
  let pausedUntil = 0;
  return function ask<T>(
    until: number,
    read: () => Promise<T>,
  ): Promise<T | undefined> {
    const turn = last.then(async () => {
      if (Date.now() >= until || Date.now() < pausedUntil) {
        return undefined;
      }
      try {
        return await read();
      } catch (error: unknown) {
        // An id that is not a Meetup number says nothing about the store.
        if (!(error instanceof RangeError)) {
          pausedUntil = Date.now() + MENU_PAUSE_MS;
        }
        throw error;
      }
    });
    last = turn.catch(() => undefined);
    return turn;
  };
}

/** `fees` must not make or wait for tables: every page would (withoutSchema). */
export interface MenuDetailsDeps {
  fees: () => Promise<Pick<PostgresEventFeeRepository, 'handlesOf'>>;
  features: PaymentDetailsDeps['features'];
}

/**
 * Whether the account menu of every page after this one shows the item: to
 * a host while event fees are on for them, and at any time to a host or a
 * member who has details saved, so they can always find where to delete
 * them. Unreadable shows nothing. Register it after askCheckin.
 *
 * It runs on every page, so: one read of one row by its key, none for a
 * host with the switch on. The database ends it after MENU_READ, all pages
 * together make one at a time and none just after one failed (menuReads),
 * and no page waits longer than MENU_DEADLINE_MS.
 */
export function askPaymentDetails(
  router: express.Router,
  deps: MenuDetailsDeps,
): void {
  const ask = menuReads();
  router.use((async (req, res, next) => {
    const { session, checkinAsked } = hostLocals(res);
    // A photo has no menu, and one page can ask for many.
    const hasMenu = req.get('sec-fetch-dest') !== 'image';
    if (hasMenu && (session.role === 'host' || session.role === 'member')) {
      const from = Date.now();
      try {
        res.locals.showPaymentDetails = await withDeadline(
          MENU_DEADLINE_MS,
          async () => {
            const on = await deps.features.decide(
              'event-fees',
              audienceOf(session),
            );
            if (on && session.role === 'host') {
              return true;
            }
            const saved = await ask(from + MENU_DEADLINE_MS, async () =>
              (await deps.fees()).handlesOf(session.userId, MENU_READ),
            );
            return saved !== undefined && savedOnes(saved).length > 0;
          },
        );
      } catch (error: unknown) {
        logger.warn(
          `My payment details left out of the menu: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
      if (checkinAsked) {
        // Home counts its time from before the menu was asked about.
        checkinAsked.tookMs += Date.now() - from;
      }
    }
    next();
  }) as RequestHandler);
}

/**
 * My payment details: where people pay this host, by the session's own
 * Meetup id and no other. No event is needed, and Meetup is never asked.
 *
 *   GET  /payment-details         the page
 *   POST /payment-details         save; asks first when one is emptied
 *   GET  /payment-details/delete  asks
 *   POST /payment-details/delete  deletes all
 *
 * To see and change it: event fees are on for them, and they are a host or
 * still have details saved. To delete, having some is enough: also with the
 * switch Off, or not readable. For anyone else the address does not exist
 * (a member gets a host page's usual 403).
 *
 * CSRF, Origin and the action rate limit are the router's unsafe-method
 * guard. Nothing typed is ever put in an address or a log line.
 */
export function registerPaymentDetails(
  router: express.Router,
  deps: PaymentDetailsDeps,
): void {
  const PATH = PAYMENT_DETAILS_PAGE.slice(HOST_BASE.length);
  const DELETE_PATH = DELETE_PAGE.slice(HOST_BASE.length);

  const storedOf = async (session: HostSession) =>
    (await deps.fees()).handlesOf(session.userId);

  /** Not for them, or not any more. */
  const nothingHere = (res: Response, next: express.NextFunction) => {
    if (hostLocals(res).session.role === 'member') {
      refuseMember(res);
      return;
    }
    next('route');
  };

  /** Answers 503 when something they need cannot be read. */
  const handled =
    (
      fn: (
        req: Request,
        res: Response,
        next: express.NextFunction,
      ) => Promise<void>,
    ): RequestHandler =>
    async (req, res, next) => {
      try {
        await fn(req, res, next);
      } catch (error: unknown) {
        storeDown(res, error);
      }
    };

  router.get(
    PATH,
    handled(async (req, res, next) => {
      const { session } = hostLocals(res);
      const handles = await storedOf(session);
      const some = savedOnes(handles).length > 0;
      const { done } = req.query;
      // The address may be an old one, or be reloaded. "Deleted" is said
      // only while nothing is saved; "Saved." stands by the fields as they
      // are saved now, so it is true then too.
      const notice =
        done === 'saved'
          ? information('Saved.')
          : done === 'deleted' && !some
            ? information('Your payment details are deleted.')
            : '';
      let on: boolean | undefined;
      try {
        on = await deps.features.decide('event-fees', audienceOf(session));
      } catch (error: unknown) {
        // Deleting does not wait for the switch, nor the word that it is done.
        if (!some && done !== 'deleted') {
          throw error;
        }
      }
      if (on && (some || session.role === 'host')) {
        show(res, form(session, viewOf(handles)), { notice });
      } else if (some) {
        show(res, deleteOnly(handles, on === undefined ? undefined : false));
      } else if (done === 'deleted') {
        // The last thing they could do here is done: say so, once.
        show(
          res,
          html`<p>Nothing is saved here now.</p>
            ${backHome()}`,
          {
            notice,
          },
        );
      } else {
        nothingHere(res, next);
      }
    }),
  );

  router.post(
    PATH,
    handled(async (req, res, next) => {
      const { session } = hostLocals(res);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const handles = await storedOf(session);
      const some = savedOnes(handles).length > 0;
      if (!(await deps.features.decide('event-fees', audienceOf(session)))) {
        if (some) {
          show(res, deleteOnly(handles, false), {
            status: 403,
            notice: attention('Nothing was saved.'),
          });
        } else {
          nothingHere(res, next);
        }
        return;
      }
      if (!some && session.role !== 'host') {
        nothingHere(res, next);
        return;
      }
      const sent = readForm(body, handles);
      if (Object.keys(sent.view.errors).length > 0) {
        show(res, form(session, sent.view), {
          status: 422,
          notice: attention(
            'Nothing was saved yet. Check the fields marked below.',
          ),
        });
        return;
      }
      if (!sent.stale && sent.gone.length > 0) {
        if (body.sure !== sent.gone.join(' ')) {
          show(
            res,
            askSome(
              session,
              sent.view,
              sent.gone,
              sent.count > sent.gone.length,
            ),
            { heading: `Delete your ${namesOf(sent.gone)}?` },
          );
          return;
        }
      }
      if (
        sent.stale ||
        (await (
          await deps.fees()
        ).changeHandles(session.userId, sent.changes)) === 'changed'
      ) {
        show(res, form(session, viewOf(await storedOf(session))), {
          status: 409,
          notice: attention(CHANGED_SINCE),
        });
        return;
      }
      res.redirect(303, pageLink(PAYMENT_DETAILS_PAGE, { done: 'saved' }).href);
    }),
  );

  router.get(
    DELETE_PATH,
    handled(async (_req, res, next) => {
      const { session } = hostLocals(res);
      const handles = await storedOf(session);
      if (savedOnes(handles).length > 0) {
        show(res, askAll(session, handles), {
          heading: 'Delete all your payment details?',
        });
      } else if (session.role === 'host') {
        res.redirect(303, pageLink(PAYMENT_DETAILS_PAGE).href);
      } else {
        nothingHere(res, next);
      }
    }),
  );

  // For whoever is signed in and may be here: it only ever deletes their own.
  router.post(
    DELETE_PATH,
    handled(async (_req, res) => {
      await (await deps.fees()).deleteHandles(hostLocals(res).session.userId);
      res.redirect(
        303,
        pageLink(PAYMENT_DETAILS_PAGE, { done: 'deleted' }).href,
      );
    }),
  );
}
