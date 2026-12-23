import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import type { FeatureService } from '../../lib/features/service.js';
import {
  PAY_METHODS,
  dollars,
  parseFeeForm,
  payByDate,
} from '../../lib/fees/feeRules.js';
import { EventNotFoundError, EventRsvps } from '../../lib/fees/rsvpRead.js';
import type { LogEntry } from '../../lib/helpers/discordLogger.js';
import type { HostEvent } from '../../lib/hosts/hostEvents.js';
import {
  EventFee,
  FeeOwnerError,
  PostgresEventFeeRepository,
} from '../../lib/repositories/postgresEventFeeRepository.js';
import { tz } from '../../util/timezone.js';
import { SafeHtml, html, pageLink } from '../html.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import {
  FEE_PAGE,
  FEE_TELL_PAGE,
  CANCELLED,
  OWNER_ONLY,
  STARTED,
  feeTemplates,
  homeFeeLine,
  savedView,
  setFeeBody,
  tellBody,
  typedView,
} from './feePages.js';
import { dayLabel, hostPage, unavailable } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { FEE_COPY_SCRIPT, FEE_PREVIEW_SCRIPT } from './hostScripts.js';
import { HOST_BASE, HostSession } from './hostSession.js';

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
>;

/** Fee pages one host may open in a minute. Each can cost Meetup reads. */
export const FEE_VIEWS_PER_MINUTE = 30;

export interface FeeRouteDeps {
  fees: () => Promise<FeeStore>;
  /**
   * Who hosts the event and who is going. Rejects with EventNotFoundError
   * when there is no such event of this group, and with anything else when
   * it cannot tell.
   */
  rsvps: (meetupEventId: string) => Promise<EventRsvps>;
  features: Pick<FeatureService, 'enabled'>;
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

const visibleTo = (deps: FeeRouteDeps, session: HostSession) =>
  // Never rejects: a flag that cannot be read hides the feature.
  deps.features.enabled('event-fees', {
    meetupMemberId: session.userId,
    leadership: isLeader(session),
  });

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
 * choosing (kept 60 seconds per event). The two GETs are limited per host
 * here; the two POSTs by the router's action limit.
 *
 *   GET  /fee?event=<id>          the set-fee page
 *   POST /fee                     save; 303 to /fee/tell?event=<id>
 *   POST /fee/remove              remove
 *   GET  /fee/tell?event=<id>     the text for the event description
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

  /** After hostsInAudience, on the GETs. */
  const limited: RequestHandler = (_req, res, next) => {
    if (viewLimiter.take(hostLocals(res).session.userId)) {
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
      return { session, eventId, rsvps, store, active, mine, handles };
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
      </p>`;
    } else if (req.query.handles === 'deleted') {
      notice = html`<p class="note info">
        Your saved payment details are deleted.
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
    if ('errors' in parsed) {
      setFeePage(res, loaded, {
        status: 422,
        view: typedView(body, parsed.errors),
        notice: html`<p class="note attn">
          Nothing was saved yet. Check the fields marked below.
        </p>`,
      });
      return;
    }
    const { form } = parsed;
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
        form.handles,
      );
    } catch (error: unknown) {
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

/**
 * Home's fee line for each event this person hosts; undefined when fees
 * are hidden from them, or the store cannot answer (the rest of Home still
 * shows).
 */
export async function feeHomeLine(
  deps: Pick<FeeRouteDeps, 'fees' | 'features'>,
  res: Response,
  hosting: HostEvent[],
): Promise<((event: HostEvent) => SafeHtml | '') | undefined> {
  const { session } = hostLocals(res);
  if (
    session.role !== 'host' ||
    !(await visibleTo(deps as FeeRouteDeps, session))
  ) {
    return undefined;
  }
  let fees: EventFee[];
  try {
    fees = await (await deps.fees()).feesForEvents(hosting.map((e) => e.id));
  } catch (error: unknown) {
    logger.warn(
      `Fee line read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
  const byEvent = new Map(fees.map((fee) => [fee.meetupEventId, fee]));
  return (event) => {
    if (!event.hosts.some((host) => host.id === session.userId)) {
      return '';
    }
    const fee = byEvent.get(event.id);
    const mine = fee === undefined || fee.hostMemberId === session.userId;
    if (fee?.state !== 'active') {
      // No fee now. Only the host who may set one is offered to: a fee a
      // co-host removed is still theirs to bring back.
      return mine ? homeFeeLine(event.id, undefined, true) : '';
    }
    return homeFeeLine(event.id, fee, mine);
  };
}
