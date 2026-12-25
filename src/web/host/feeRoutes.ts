import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import type { DecidingFeatureService } from '../../lib/features/service.js';
import {
  afterEvent,
  homeUntil,
  listUntil,
  takenOffHome,
} from '../../lib/fees/afterEvent.js';
import {
  PAY_METHODS,
  FeeFormErrors,
  Handles,
  PAY_BY_DAYS,
  dollars,
  openPayByDays,
  parseFeeForm,
  payByDate,
  payPageClosed,
} from '../../lib/fees/feeRules.js';
import {
  PaidRow,
  PaidWith,
  Quote,
  TICK_ACTIONS,
  TickAction,
  buildPaidList,
  paidWithName,
  rowOf,
} from '../../lib/fees/paidList.js';
import { EventNotFoundError, EventRsvps } from '../../lib/fees/rsvpRead.js';
import type { LogEntry } from '../../lib/helpers/discordLogger.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import {
  EventFee,
  FeeOwnerError,
  HandleChanges,
  HandlesChangedError,
  PEOPLE_MAX,
  PostgresEventFeeRepository,
} from '../../lib/repositories/postgresEventFeeRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { tz } from '../../util/timezone.js';
import { SafeHtml, html, pageLink } from '../html.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import {
  FEE_PAGE,
  FEE_PAID_PAGE,
  FEE_TELL_PAGE,
  CANCELLED,
  OWNER_ONLY,
  STARTED,
  FeeStanding,
  changedView,
  feeTemplates,
  homeFeeLine,
  savedView,
  saysPaidRow,
  setFeeBody,
  settleUpRow,
  tellBody,
  typedView,
} from './feePages.js';
import { dayLabel, hostPage, unavailable } from './hostPageKit.js';
import { FEE_PRESSES_PER_MINUTE, hostLocals } from './hostRouter.js';
import {
  FEE_COPY_SCRIPT,
  FEE_PREVIEW_SCRIPT,
  PAID_LIST_SCRIPT,
} from './hostScripts.js';
import { HOST_BASE, HostSession } from './hostSession.js';
import {
  PaidListPageInput,
  TICK_NOT_NOW,
  TICK_STALE,
  paidListAnswer,
  paidListBody,
  waysFor,
} from './paidListPage.js';

const logger = new Logger({ name: 'hostDashboard' });

const EVENT_ID = /^[0-9]{1,20}$/;

export type FeeStore = Pick<
  PostgresEventFeeRepository,
  | 'handlesOf'
  | 'deleteHandles'
  | 'feeForEvent'
  | 'feesForEvents'
  | 'setFee'
  | 'removeFee'
  | 'refreshEventStart'
  | 'paymentsOf'
  | 'tick'
  | 'setPaidHow'
  | 'feesToSettle'
  | 'takeOffHome'
>;

/**
 * Fee pages one host may open in a minute. Each can cost Meetup reads. The
 * paid list has its own, larger limit: it reads Meetup only for an event
 * whose fee is this host's.
 */
export const FEE_VIEWS_PER_MINUTE = 30;

export interface FeeRouteDeps {
  fees: () => Promise<FeeStore>;
  /**
   * Who hosts the event and who is going. Rejects with EventNotFoundError
   * when there is no such event of this group, and with anything else when
   * it cannot tell.
   */
  rsvps: (meetupEventId: string) => Promise<EventRsvps>;
  /**
   * Stored names of these Meetup members, for people on a paid list whom
   * the RSVPs no longer name. Someone unknown is absent.
   */
  names: (meetupMemberIds: string[]) => Promise<ReadonlyMap<string, string>>;
  /** `decide` for Home, which must tell "no" from "cannot tell". */
  features: Pick<DecidingFeatureService, 'enabled' | 'decide'>;
  /** GET /fee and /fee/tell, per host; default FEE_VIEWS_PER_MINUTE. */
  viewLimiter?: FixedWindowLimiter;
  /** The activity log in Discord. Never given a handle. */
  audit: (entry: LogEntry) => Promise<unknown>;
  /** Where pay links point: https://<site>, no trailing slash. */
  origin: string;
  now?: () => Date;
}

const isLeader = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

/** Who a session is, for the event fees switch. */
export const audienceOf = (session: HostSession) => ({
  meetupMemberId: session.userId,
  leadership: isLeader(session),
});

const visibleTo = (
  deps: Pick<FeeRouteDeps, 'features'>,
  session: HostSession,
) =>
  // Never rejects: a flag that cannot be read hides the feature.
  deps.features.enabled('event-fees', audienceOf(session));

const localDay = (at: Date) => tz(dayjs(at)).format('YYYY-MM-DD');

function refuse(res: Response, status: number, message: string): void {
  hostPage(res, {
    title: 'Fee',
    status,
    body: html`<div class="card">
      <h1>Fee</h1>
      <p class="note attn">${message}</p>
      <div class="actions">
        <a class="button ghost" href="${pageLink(HOST_BASE)}">Back to Home</a>
      </div>
    </div>`,
  });
}

function storeDown(res: Response, error: unknown): void {
  logger.warn(
    `Fee store read or write failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  refuse(
    res,
    503,
    'Fees cannot be loaded or saved right now. Nothing was changed. Please try again in a few minutes.',
  );
}

/** One line in the activity log. The terms and the event, never where to pay. */
function tell(deps: FeeRouteDeps, title: string, description: string): void {
  deps.audit({ title, description }).catch(() => undefined);
}

/**
 * The set-fee pages, for hosts. Each route checks, in this order: the flag
 * (else the normal 404), that the session is a host's, that the event id is
 * one, that the event is this group's and published, or cancelled with a
 * fee row (else 404; 503 when Meetup cannot say) and that this person is
 * one of its hosts (else 404). The form is never the permission.
 *
 * Every route but the last reads Meetup for an event id of the host's
 * choosing (kept 60 seconds per event). The GETs are limited per host
 * here; the POSTs by the router's action limit.
 *
 *   GET  /fee?event=<id>          the set-fee page
 *   POST /fee                     save; 303 to /fee/tell?event=<id>
 *   POST /fee/remove              remove
 *   GET  /fee/tell?event=<id>     the text for the event description
 *   GET  /fee/paid?event=<id>     who paid; the fee's own host only
 *   POST /fee/paid/tick           one press on that list; 303 back to it, or
 *                                 { ok, message, undo, list } as JSON,
 *                                 undo being the press that takes it back.
 *                                 Without scripts, Mark paid goes back to
 *                                 #how-<member>, which opens "Paid how?"
 *   POST /fee/paid/off-home       take an event that is over off Home; 303
 *                                 back to its list
 *   POST /fee/handles/delete      delete my saved handles
 *
 * CSRF, Origin and the action rate limit are the router's unsafe-method
 * guard, which also has the browser drop preloaded pages after every POST.
 */
export function registerFeeRoutes(
  router: express.Router,
  deps: FeeRouteDeps,
): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const viewLimiter =
    deps.viewLimiter ?? new FixedWindowLimiter(FEE_VIEWS_PER_MINUTE, 60_000);

  const paidViewLimiter = new FixedWindowLimiter(
    FEE_PRESSES_PER_MINUTE,
    60_000,
  );

  /** After hostsInAudience, on the GETs. */
  const limitedBy = (limiter: FixedWindowLimiter): RequestHandler => {
    return (_req, res, next) => {
      if (limiter.take(hostLocals(res).session.userId)) {
        next();
        return;
      }
      res.set('Retry-After', '60');
      refuse(
        res,
        429,
        'That is a lot of fee pages in one minute. Please wait a minute, then try again.',
      );
    };
  };
  const limited = limitedBy(viewLimiter);

  /** Outside the audience these addresses do not exist; hosts only inside it. */
  const hostsInAudience: RequestHandler = (async (_req, res, next) => {
    const { session } = hostLocals(res);
    if (!(await visibleTo(deps, session))) {
      next('route');
      return;
    }
    if (session.role !== 'host') {
      refuse(res, 403, 'Fees are set by the hosts of an event.');
      return;
    }
    next();
  }) as RequestHandler;

  /** The event and what the store holds for it, or undefined once answered. */
  async function load(
    eventId: unknown,
    res: Response,
    next: express.NextFunction,
  ) {
    const { session } = hostLocals(res);
    if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) {
      next('route');
      return undefined;
    }
    let rsvps: EventRsvps;
    try {
      rsvps = await deps.rsvps(eventId);
    } catch (error: unknown) {
      // No such event of this group is an answer; anything else an outage.
      if (error instanceof EventNotFoundError) {
        next('route');
      } else {
        unavailable(res, error);
      }
      return undefined;
    }
    if (!rsvps.hostIds.includes(session.userId)) {
      next('route');
      return undefined;
    }
    try {
      const store = await deps.fees();
      const stored = await store.feeForEvent(eventId);
      const active = stored?.state === 'active' ? stored : undefined;
      // The host moved the event on Meetup: the purge follows the new day.
      if (active && active.eventStart.getTime() !== rsvps.startsAt.getTime()) {
        await store
          .refreshEventStart(active.id, rsvps.startsAt)
          .catch(() => undefined);
      }
      // Cancelled on Meetup with no fee row at all: there is nothing here.
      if (rsvps.cancelled && stored === undefined) {
        next('route');
        return undefined;
      }
      // Another host's fee, removed or not: theirs alone to bring back.
      const mine =
        stored === undefined || stored.hostMemberId === session.userId;
      const handles = mine ? await store.handlesOf(session.userId) : {};
      // Removed, and somebody paid: the list is still theirs to settle.
      const owing =
        mine &&
        stored?.state === 'removed' &&
        (await store.paymentsOf(stored.id)).some((p) => p.state !== 'unpaid');
      return { session, eventId, rsvps, store, active, mine, handles, owing };
    } catch (error: unknown) {
      storeDown(res, error);
      return undefined;
    }
  }

  type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

  const eventOf = ({ eventId, rsvps, session }: Loaded) => ({
    id: eventId,
    title: rsvps.title,
    day: localDay(rsvps.startsAt),
    // People who would pay: the hosts are not counted.
    going: rsvps.going.filter((g) => !rsvps.hostIds.includes(g.meetupMemberId))
      .length,
    hostName:
      rsvps.hosts.find((h) => h.meetupMemberId === session.userId)?.name ??
      session.username,
  });

  function setFeePage(
    res: Response,
    loaded: Loaded,
    page: {
      status?: number;
      view?: ReturnType<typeof typedView>;
      notice?: SafeHtml | '';
    } = {},
  ): void {
    const { rsvps, active, mine, handles, session } = loaded;
    const event = eventOf(loaded);
    const started = rsvps.startsAt.getTime() <= now().getTime();
    hostPage(res, {
      title: `Fee for ${event.title}`,
      status: page.status,
      body: setFeeBody({
        event,
        today: localDay(now()),
        hostName: event.hostName,
        csrfToken: session.csrfToken,
        view: page.view ?? savedView(active, handles),
        fee: mine ? active : undefined,
        hasSavedHandles: Object.keys(handles).length > 0,
        closed: rsvps.cancelled
          ? 'cancelled'
          : !mine
            ? 'not-owner'
            : started
              ? 'started'
              : undefined,
        notice: page.notice,
      }),
      script: FEE_PREVIEW_SCRIPT,
    });
  }

  router.get('/fee', hostsInAudience, limited, (async (req, res, next) => {
    const loaded = await load(req.query.event, res, next);
    if (!loaded) {
      return;
    }
    let notice: SafeHtml | '' = '';
    if (req.query.removed === '1' && !loaded.active) {
      notice = html`<p class="note info">
        Fee removed. The pay link now says there is no fee for this event.
        <a href="${pageLink(FEE_PAID_PAGE, { event: loaded.eventId })}"
          >Who paid</a
        >
      </p>`;
    } else if (req.query.handles === 'deleted') {
      notice = html`<p class="note info">
        Your saved payment details are deleted.
      </p>`;
    } else if (loaded.owing) {
      notice = html`<p class="note info">
        You removed the fee for this event.
        <a
          class="nowrap"
          href="${pageLink(FEE_PAID_PAGE, { event: loaded.eventId })}"
          >Who paid</a
        >
      </p>`;
    }
    setFeePage(res, loaded, { notice });
  }) as RequestHandler);

  router.post('/fee', hostsInAudience, (async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const loaded = await load(body.event, res, next);
    if (!loaded) {
      return;
    }
    const { session, eventId, rsvps, store, active, mine } = loaded;
    if (!mine) {
      refuse(res, 403, `${OWNER_ONLY} Nothing was saved.`);
      return;
    }
    if (rsvps.cancelled) {
      refuse(
        res,
        409,
        `${CANCELLED} Its fee can no longer be set or changed. Nothing was saved.`,
      );
      return;
    }
    if (rsvps.startsAt.getTime() <= now().getTime()) {
      refuse(res, 409, `${STARTED} Nothing was saved.`);
      return;
    }
    const parsed = parseFeeForm(body);
    const errors: FeeFormErrors = 'errors' in parsed ? parsed.errors : {};
    // Offered when the page was opened, and over since.
    const open = openPayByDays(localDay(rsvps.startsAt), localDay(now()));
    if (
      PAY_BY_DAYS.some(
        (days) => String(days) === body.payBy && !open.includes(days),
      )
    ) {
      errors.payByDays = 'That pay-by date is over. Pick another one.';
    }
    if ('errors' in parsed || Object.keys(errors).length > 0) {
      setFeePage(res, loaded, {
        status: 422,
        view: typedView(body, errors),
        notice: html`<p class="note attn">
          Nothing was saved yet. Check the fields marked below.
        </p>`,
      });
      return;
    }
    const { form } = parsed;
    // Only the ticked ones, each with what the page showed. A page that did
    // not say (opened before these were sent) may not change a detail.
    const changes: HandleChanges = {};
    let unsaid = false;
    for (const method of form.methods) {
      const to = form.handles[method];
      const was = body[`was_${method}`];
      if (typeof was === 'string') {
        changes[method] = { from: was === '' ? undefined : was, to };
      } else {
        changes[method] = { from: to, to };
        unsaid = true;
      }
    }
    let fee: EventFee;
    try {
      // One transaction: the fee and the handles it shows are both saved,
      // or "Nothing was changed" is true. Only the ticked methods' handles
      // are sent; every other saved handle stays as it is.
      fee = await store.setFee(
        {
          meetupEventId: eventId,
          hostMemberId: session.userId,
          amountCents: form.amountCents,
          covers: form.covers,
          payByDays: form.payByDays,
          refundLine: form.refundLine,
          methods: form.methods,
          eventStart: rsvps.startsAt,
        },
        session.userId,
        changes,
      );
    } catch (error: unknown) {
      if (error instanceof HandlesChangedError) {
        let handles: Handles;
        try {
          handles = await store.handlesOf(session.userId);
        } catch (failed: unknown) {
          storeDown(res, failed);
          return;
        }
        setFeePage(
          res,
          { ...loaded, handles },
          {
            status: 409,
            view: changedView(body, error.methods, handles),
            notice: html`<p class="note attn">
              ${
                unsaid
                  ? 'This page was opened before a change to the site.'
                  : 'Your payment details changed after you opened this page.'
              }
              Nothing was saved, not the fee either. The ones marked below show
              what is saved now. Check them, then save again.
            </p>`,
          },
        );
        return;
      }
      if (error instanceof FeeOwnerError) {
        refuse(res, 403, `${OWNER_ONLY} Nothing was saved.`);
        return;
      }
      storeDown(res, error);
      return;
    }
    tell(
      deps,
      active ? 'Event fee changed' : 'Event fee set',
      `Meetup member ${session.userId} ${active ? 'changed the fee to' : 'set a fee of'} ` +
        `${dollars(fee.amountCents)} per person for "${rsvps.title}" (event ${eventId}).`,
    );
    res.redirect(
      303,
      pageLink(FEE_TELL_PAGE, { event: eventId, saved: '1' }).href,
    );
  }) as RequestHandler);

  router.post('/fee/remove', hostsInAudience, (async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const loaded = await load(body.event, res, next);
    if (!loaded) {
      return;
    }
    const { session, eventId, rsvps, store, active, mine } = loaded;
    if (!mine) {
      refuse(res, 403, `${OWNER_ONLY} Nothing was changed.`);
      return;
    }
    if (!active) {
      next('route');
      return;
    }
    try {
      if (!(await store.removeFee(active.id, session.userId))) {
        next('route');
        return;
      }
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    tell(
      deps,
      'Event fee removed',
      `Meetup member ${session.userId} removed the fee for "${rsvps.title}" (event ${eventId}).`,
    );
    res.redirect(
      303,
      pageLink(FEE_PAGE, { event: eventId, removed: '1' }).href,
    );
  }) as RequestHandler);

  router.get('/fee/tell', hostsInAudience, limited, (async (req, res, next) => {
    const loaded = await load(req.query.event, res, next);
    if (!loaded) {
      return;
    }
    const { eventId, rsvps, active, mine, handles } = loaded;
    if (!mine) {
      refuse(res, 403, OWNER_ONLY);
      return;
    }
    // Nothing to paste for no fee, or for an event that was cancelled.
    if (!active || rsvps.cancelled) {
      res.redirect(303, pageLink(FEE_PAGE, { event: eventId }).href);
      return;
    }
    const texts = feeTemplates({
      fee: active,
      handles,
      payUrl: `${deps.origin}/pay/${active.slug}`,
      payBy: dayLabel(payByDate(localDay(rsvps.startsAt), active.payByDays)),
      title: rsvps.title,
      payPageClosed: payPageClosed(rsvps.startsAt, now().getTime()),
    });
    hostPage(res, {
      title: 'Tell people about the fee',
      body: tellBody({
        event: { id: eventId, title: rsvps.title, eventUrl: rsvps.eventUrl },
        texts,
        hasHandles: PAY_METHODS.some(
          (m) => active.methods.includes(m) && handles[m] !== undefined,
        ),
        saved: req.query.saved === '1',
      }),
      script: FEE_COPY_SCRIPT,
    });
  }) as RequestHandler);

  /**
   * The fee and its paid list, for the host who set it, or undefined once
   * answered. A co-host, whose fee it is not, gets the normal 404. With
   * Meetup down the stored rows still answer.
   */
  async function loadPaid(
    eventId: unknown,
    res: Response,
    next: express.NextFunction,
  ) {
    const { session } = hostLocals(res);
    if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) {
      next('route');
      return undefined;
    }
    let store: FeeStore;
    let fee: EventFee | undefined;
    try {
      store = await deps.fees();
      fee = await store.feeForEvent(eventId);
    } catch (error: unknown) {
      storeDown(res, error);
      return undefined;
    }
    if (!fee || fee.hostMemberId !== session.userId) {
      next('route');
      return undefined;
    }
    let rsvps: EventRsvps | undefined;
    try {
      rsvps = await deps.rsvps(eventId);
    } catch (error: unknown) {
      if (error instanceof EventNotFoundError) {
        next('route');
        return undefined;
      }
      logger.warn(
        `Paid list without RSVPs: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    if (rsvps && !rsvps.hostIds.includes(session.userId)) {
      next('route');
      return undefined;
    }
    const own = fee;
    // As load() does, removed or not: the rows are kept from the day the
    // event is on now.
    if (rsvps && rsvps.startsAt.getTime() !== fee.eventStart.getTime()) {
      await store
        .refreshEventStart(fee.id, rsvps.startsAt)
        .catch(() => undefined);
    }
    const read = async () => {
      const payments = await store.paymentsOf(own.id);
      const known = new Set(
        [...(rsvps?.going ?? []), ...(rsvps?.waitlist ?? [])].map(
          (person) => person.meetupMemberId,
        ),
      );
      const unnamed = payments
        .map((payment) => payment.meetupMemberId)
        .filter((id) => !known.has(id));
      let names: ReadonlyMap<string, string> | undefined;
      if (unnamed.length > 0) {
        try {
          names = await deps.names(unnamed);
        } catch (error: unknown) {
          logger.warn(
            `Paid list without stored names: ${error instanceof Error ? error.name : 'Error'}`,
          );
        }
      }
      return {
        payments,
        list: buildPaidList(own, payments, rsvps, names),
      };
    };
    return { session, eventId, store, fee, rsvps, read };
  }

  type LoadedPaid = NonNullable<Awaited<ReturnType<typeof loadPaid>>>;

  async function paidInput(
    { session, eventId, fee, rsvps, read }: LoadedPaid,
    notice?: PaidListPageInput['notice'],
  ): Promise<PaidListPageInput> {
    const startsAt = rsvps?.startsAt ?? fee.eventStart;
    const title = rsvps?.title ?? 'Your event';
    const day = localDay(startsAt);
    const closed =
      fee.state !== 'active'
        ? 'removed'
        : rsvps?.cancelled
          ? 'cancelled'
          : undefined;
    const at = now();
    const { payments, list } = await read();
    return {
      event: { id: eventId, title, day },
      amountCents: fee.amountCents,
      methods: fee.methods,
      list,
      after: afterEvent({ fee, payments, rsvps, list, now: at }),
      csrfToken: session.csrfToken,
      now: at,
      reminder: feeTemplates({
        fee,
        handles: {},
        payUrl: `${deps.origin}/pay/${fee.slug}`,
        payBy: dayLabel(payByDate(day, fee.payByDays)),
        title,
        payPageClosed: payPageClosed(startsAt, now().getTime()),
      }).reminder,
      canChange: closed === undefined && startsAt.getTime() > now().getTime(),
      closed,
      offline: rsvps === undefined,
      notice,
    };
  }

  router.get('/fee/paid', hostsInAudience, limitedBy(paidViewLimiter), (async (
    req,
    res,
    next,
  ) => {
    const loaded = await loadPaid(req.query.event, res, next);
    if (!loaded) {
      return;
    }
    const { done } = req.query;
    let input: PaidListPageInput;
    try {
      input = await paidInput(
        loaded,
        done === '1'
          ? 'done'
          : done === 'stale'
            ? 'stale'
            : done === 'no'
              ? 'not-now'
              : undefined,
      );
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    hostPage(res, {
      title: 'Who paid',
      body: paidListBody(input),
      script: PAID_LIST_SCRIPT,
    });
  }) as RequestHandler);

  /** What a press did, by the row it was pressed on. */
  const tickSaid = (
    row: PaidRow,
    action: TickAction,
    way?: PaidWith,
  ): string => {
    switch (action) {
      case 'how':
        return `Saved: ${row.name} paid with ${way ? paidWithName(way) : ''}`;
      case 'undo':
        return row.state === 'refunded'
          ? `${row.name} is back to paid`
          : `${row.name} is no longer marked paid`;
      case 'not-received':
        return row.withoutIt === 'refunded'
          ? `${row.name} is back to refunded`
          : `${row.name} is back to not paid`;
      case 'refund':
        return `${row.name} marked refunded`;
      default:
        return `${row.name} marked paid`;
    }
  };

  /**
   * What the press would record, or undefined when the row does not allow
   * it. With Meetup down nobody can count guests: marking someone paid then
   * goes by the people the host saw, at what the fee is now.
   */
  const quoteOf = (
    row: PaidRow,
    action: TickAction,
    fee: EventFee,
    seenPeople: number,
  ): Quote | undefined => {
    const quote = row.can[action];
    const counted = seenPeople >= 1 && seenPeople <= PEOPLE_MAX;
    if (quote && action === 'mark-paid' && row.going === null && counted) {
      return {
        people: seenPeople,
        amountCents: fee.amountCents * seenPeople,
      };
    }
    return quote;
  };

  /** A press for someone who is no longer on the list. */
  async function gone(
    res: Response,
    req: express.Request,
    loaded: LoadedPaid,
  ): Promise<void> {
    if (req.accepts(['html', 'json']) !== 'json') {
      const back = { event: loaded.eventId, done: 'stale' };
      res.redirect(303, pageLink(FEE_PAID_PAGE, back).href);
      return;
    }
    const list = paidListAnswer(await paidInput(loaded)).value;
    res
      .set('Cache-Control', 'no-store')
      .status(409)
      .json({ ok: false, message: TICK_STALE, undo: null, list });
  }

  router.post('/fee/paid/tick', hostsInAudience, (async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = TICK_ACTIONS.find((known) => known === body.action);
    const loaded = action && (await loadPaid(body.event, res, next));
    if (!action) {
      next('route');
      return;
    }
    if (!loaded) {
      return;
    }
    const { session, eventId, store, fee, read } = loaded;
    let row: PaidRow | undefined;
    let done = false;
    let refused = TICK_STALE;
    let way: PaidWith | undefined;
    try {
      row = rowOf((await read()).list, String(body.member));
      if (!row) {
        const member = String(body.member);
        const stored = await store.paymentsOf(fee.id);
        if (stored.some((payment) => payment.meetupMemberId === member)) {
          // They left the list since, for instance by this press's twin.
          await gone(res, req, loaded);
          return;
        }
        // Not on this list: never a way to add someone to it.
        next('route');
        return;
      }
      const people = /^[0-9]{1,2}$/.test(String(body.people))
        ? Number(body.people)
        : 0;
      way =
        action === 'how'
          ? waysFor(row, fee.methods).find((known) => known === body.method)
          : undefined;
      const quote =
        action === 'how' && way === undefined
          ? undefined
          : quoteOf(row, action, fee, people);
      // The very claim or payment their page showed, not one like it.
      const asSeen =
        row.state === body.expect && String(row.version) === body.version;
      if (asSeen && quote === undefined) {
        // The row is what they saw: it is the press that does not fit.
        refused = TICK_NOT_NOW;
      }
      // Only what the host saw is recorded: its state, amount and people.
      if (
        asSeen &&
        quote !== undefined &&
        quote.people === people &&
        String(quote.amountCents) === body.amount
      ) {
        const press = {
          feeId: fee.id,
          meetupMemberId: row.meetupMemberId,
          actor: session.userId,
          ...quote,
          version: row.version,
        };
        if (action !== 'how') {
          done = await store.tick({ ...press, action, expect: row.state });
        } else if (
          way !== undefined &&
          // Over the answer their page showed: a newer one is not replaced.
          (body.seen === (row.method ?? '') || row.method === way)
        ) {
          done = await store.setPaidHow({
            ...press,
            method: way,
            seen: row.method,
          });
        }
      }
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    if (req.accepts(['html', 'json']) !== 'json') {
      const { href } = pageLink(FEE_PAID_PAGE, {
        event: eventId,
        done: done ? '1' : refused === TICK_STALE ? 'stale' : 'no',
      });
      // A browser opens the closed part that holds the place it goes to.
      const ask = done && action === 'mark-paid';
      res.redirect(303, ask ? `${href}#how-${row.meetupMemberId}` : href);
      return;
    }
    let said = done ? tickSaid(row, action, way) : refused;
    res.set('Cache-Control', 'no-store');
    try {
      const input = await paidInput(loaded);
      const after = rowOf(input.list, row.meetupMemberId);
      if (done && !after) {
        said += '. Nothing is left to settle, so they are off this list';
      }
      // Only what this press did: never an Undo that would unpay someone
      // after "Paid how?".
      const undoable = ['confirm', 'mark-paid', 'refund'].includes(action);
      // Nor one for a change somebody made since.
      const own = after?.version === row.version + 1;
      const back = done && undoable && own ? after?.can.undo : undefined;
      res.status(done ? 200 : 409).json({
        ok: done,
        message: said,
        undo:
          after && back
            ? {
                expect: after.state,
                amount: String(back.amountCents),
                people: String(back.people),
                version: String(after.version),
              }
            : null,
        list: paidListAnswer(input).value,
      });
    } catch {
      // The press itself is decided: never answer that it was not saved.
      res.status(done ? 200 : 409).json({
        ok: done,
        message: done ? `${said}. Reload the page to see it.` : refused,
      });
    }
  }) as RequestHandler);

  router.post('/fee/paid/off-home', hostsInAudience, (async (
    req,
    res,
    next,
  ) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const loaded = await loadPaid(body.event, res, next);
    if (!loaded) {
      return;
    }
    const { session, eventId, store, fee } = loaded;
    try {
      // On Home only once it is over: before that nothing is taken off.
      const { after } = await paidInput(loaded);
      if (after?.state === 'open') {
        const at = now().getTime();
        const seen = /^[0-9]{1,15}$/.test(String(body.seen))
          ? Math.min(Number(body.seen), at)
          : at;
        await store.takeOffHome(fee.id, session.userId, new Date(seen));
      }
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    res.redirect(303, pageLink(FEE_PAID_PAGE, { event: eventId }).href);
  }) as RequestHandler);

  // Their own profile: no event is needed, only to know where to go back to.
  router.post('/fee/handles/delete', hostsInAudience, (async (req, res) => {
    const { session } = hostLocals(res);
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      await (await deps.fees()).deleteHandles(session.userId);
    } catch (error: unknown) {
      storeDown(res, error);
      return;
    }
    const back =
      typeof body.event === 'string' && EVENT_ID.test(body.event)
        ? pageLink(FEE_PAGE, { event: body.event, handles: 'deleted' })
        : pageLink(HOST_BASE);
    res.redirect(303, back.href);
  }) as RequestHandler);
}

/** What event fees add to a host's Home. */
export interface FeesOnHome {
  /** The line under an event they host. */
  line: (event: HostEvent) => SafeHtml | '';
  /** "Event money" in "Needs you": one row an event. */
  rows: SafeHtml[];
  /** False when a fee, or the switch, could not be read: no rows is then no answer. */
  read: boolean;
}

/** The longest Home waits for who is going to one event. */
export const HOME_RSVP_DEADLINE_MS = 3_000;
/** Kept back from the time Home gives, for our own store: Meetup gets the rest. */
const HOME_STORE_MS = 500;

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

interface FeeOnHome {
  standing?: FeeStanding;
  row?: SafeHtml;
  /** Without Meetup's answer nobody can say that nothing is left. */
  unsure?: boolean;
}

/**
 * One of this host's own fees, as Home shows it. An event Meetup no longer
 * has, or no longer lists them for, has no list to open: no row.
 */
async function feeOnHome(
  deps: Pick<FeeRouteDeps, 'rsvps'>,
  store: FeeStore,
  fee: EventFee,
  event: HostEvent | undefined,
  now: Date,
  rsvpMs: number,
): Promise<FeeOnHome> {
  let rsvps: EventRsvps | undefined;
  try {
    rsvps = await withDeadline(rsvpMs, () => deps.rsvps(fee.meetupEventId));
  } catch (error: unknown) {
    if (error instanceof EventNotFoundError) {
      return {};
    }
    logger.warn(`Fees on Home without RSVPs: ${nameOf(error)}`);
  }
  if (rsvps && !rsvps.hostIds.includes(fee.hostMemberId)) {
    return {};
  }
  if (rsvps && rsvps.startsAt.getTime() !== fee.eventStart.getTime()) {
    await store
      .refreshEventStart(fee.id, rsvps.startsAt)
      .catch(() => undefined);
  }
  const payments = await store.paymentsOf(fee.id);
  const list = buildPaidList(fee, payments, rsvps);
  const saysPaid = list.groups['says-paid'].length;
  const standing = {
    paid: list.peoplePaid,
    asked: rsvps ? list.peopleAsked : undefined,
    saysPaid,
  };
  const title = rsvps?.title ?? event?.title ?? 'Your event';
  const after = afterEvent({ fee, payments, rsvps, list, now });
  if (after) {
    const day = localDay(rsvps?.startsAt ?? fee.eventStart);
    return after.state === 'open'
      ? {
          standing,
          row: settleUpRow(fee.meetupEventId, { title, day }, after),
        }
      : { standing };
  }
  // Also when it started and Meetup's upcoming list let go of it early: its
  // card, and with it the way to the list, is gone.
  const isOn = rsvps !== undefined && rsvps.startsAt <= now;
  if ((event || isOn) && saysPaid > 0) {
    return { standing, row: saysPaidRow(fee, title, saysPaid) };
  }
  // It started and left their upcoming list, and Meetup cannot say whether
  // it is over: what is stored is all there is, and the only way to the list.
  if (
    rsvps === undefined &&
    saysPaid > 0 &&
    fee.eventStart <= now &&
    !takenOffHome(fee, payments)
  ) {
    const day = localDay(fee.eventStart);
    return {
      standing,
      row: settleUpRow(
        fee.meetupEventId,
        { title, day },
        { saysPaid, notPaid: null, toRefund: 0, cancelled: false },
      ),
      unsure: true,
    };
  }
  return { standing, unsure: rsvps === undefined };
}

/**
 * Event fees on Home: the line under each event this person hosts, and a
 * row in "Needs you" for each of their own fees with something to check or
 * settle. Undefined when fees are hidden from them; with a switch that
 * cannot be read nothing shows, and `read` is false. Never rejects: a failed
 * read never breaks Home. Takes no longer than `limitMs` (at least
 * HOME_STORE_MS); what is known by then is shown, and `read` is false.
 */
export async function feesOnHome(
  deps: Pick<FeeRouteDeps, 'fees' | 'features' | 'rsvps' | 'now'>,
  res: Response,
  hosting: HostEvent[],
  limitMs = HOME_RSVP_DEADLINE_MS + HOME_STORE_MS,
): Promise<FeesOnHome | undefined> {
  const { session } = hostLocals(res);
  const limit = Math.max(limitMs, HOME_STORE_MS);
  const until = Date.now() + limit;
  const now = (deps.now ?? (() => new Date()))();
  const events = new Map(
    hosting
      .filter((e) => e.hosts.some((host) => host.id === session.userId))
      .map((e) => [e.id, e]),
  );
  if (session.role !== 'host') {
    return undefined;
  }
  /** Undefined until the switch has answered. */
  let visible: boolean | undefined;
  let read = false;
  let fees: EventFee[] | undefined;
  /** By event, soonest first; filled in as answers arrive. */
  const found = new Map<string, FeeOnHome>();
  try {
    await withDeadline(limit, async () => {
      visible = await deps.features.decide('event-fees', audienceOf(session));
      if (!visible) {
        return;
      }
      const store = await deps.fees();
      const [forEvents, own] = await Promise.all([
        store.feesForEvents(hosting.map((e) => e.id)),
        store.feesToSettle(session.userId),
      ]);
      const toSettle = own.filter(
        (fee) =>
          events.has(fee.meetupEventId) || homeUntil(fee.eventStart) > now,
      );
      toSettle.forEach((fee) => found.set(fee.meetupEventId, {}));
      fees = forEvents;
      const rsvpMs = Math.min(
        HOME_RSVP_DEADLINE_MS,
        Math.max(0, until - Date.now() - HOME_STORE_MS),
      );
      const known = await Promise.all(
        toSettle.map(async (fee) => {
          const event = events.get(fee.meetupEventId);
          try {
            const one = await feeOnHome(deps, store, fee, event, now, rsvpMs);
            found.set(fee.meetupEventId, one);
            return one.unsure !== true;
          } catch (error: unknown) {
            logger.warn(`Fee on Home read failed: ${nameOf(error)}`);
            return false;
          }
        }),
      );
      read = known.every(Boolean);
    });
  } catch (error: unknown) {
    logger.warn(`Fees on Home read failed: ${nameOf(error)}`);
  }
  if (visible === false) {
    return undefined;
  }
  if (fees === undefined) {
    return { line: () => '', rows: [], read: false };
  }
  // As it is now: an answer that comes too late changes nothing on the page.
  const shown = new Map(found);
  const byEvent = new Map(fees.map((fee) => [fee.meetupEventId, fee]));
  return {
    read,
    rows: [...shown.values()]
      .map(({ row }) => row)
      .filter((row) => row !== undefined),
    line: (event) => {
      if (!events.has(event.id)) {
        return '';
      }
      const fee = byEvent.get(event.id);
      const mine = fee === undefined || fee.hostMemberId === session.userId;
      if (fee?.state !== 'active') {
        // No fee now. Only the host who may set one is offered to: a fee a
        // co-host removed is still theirs to bring back. Their own removed
        // one keeps its list while somebody paid for it.
        const kept = shown.has(event.id) ? fee : undefined;
        return mine ? homeFeeLine(event.id, kept, true) : '';
      }
      return homeFeeLine(event.id, fee, mine, shown.get(event.id)?.standing);
    },
  };
}

/**
 * My hosting: the events whose paid list this person can still open. From
 * the store alone; empty when fees are hidden, or cannot be read in time.
 */
export async function paidListLinks(
  deps: Pick<FeeRouteDeps, 'fees' | 'features' | 'now'>,
  res: Response,
): Promise<ReadonlySet<string>> {
  const { session } = hostLocals(res);
  if (session.role !== 'host' || !(await visibleTo(deps, session))) {
    return new Set();
  }
  const now = (deps.now ?? (() => new Date()))();
  try {
    const own = await withDeadline(HOME_RSVP_DEADLINE_MS, async () =>
      (await deps.fees()).feesToSettle(session.userId),
    );
    return new Set(
      own
        .filter((fee) => listUntil(fee.eventStart) > now)
        .map((fee) => fee.meetupEventId),
    );
  } catch (error: unknown) {
    logger.warn(`Paid list links read failed: ${nameOf(error)}`);
    return new Set();
  }
}
