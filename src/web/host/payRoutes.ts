import express, {
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { Logger } from 'tslog';

import type { DecidingFeatureService } from '../../lib/features/service.js';
import {
  HANDLES_SHOWN_DAYS,
  PAY_METHODS,
  PayMethod,
  dollars,
} from '../../lib/fees/feeRules.js';
import { isSlug } from '../../lib/fees/payCode.js';
import {
  PayView,
  PayViewDeps,
  PayViewer,
  payView,
} from '../../lib/fees/payView.js';
import type { EventRsvps } from '../../lib/fees/rsvpRead.js';
import type { PostgresEventFeeRepository } from '../../lib/repositories/postgresEventFeeRepository.js';
import { SafeHtml, html, pageLink } from '../html.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { hostLayout } from './hostLayout.js';
import { HostPublicTools, hostLocals } from './hostRouter.js';
import { FEE_COPY_SCRIPT } from './hostScripts.js';
import {
  recheckHref,
  recheckTarget,
  sendBackToPay,
  takeRecheckGuard,
} from './payRecheck.js';
import { HostSession } from './hostSession.js';
import {
  PAY_PAGE,
  PAGE_UNAVAILABLE,
  RSVP_UNAVAILABLE,
  payNotFoundBody,
  payPageBody,
} from './payPage.js';

const logger = new Logger({ name: 'hostDashboard' });

export type PayStore = Pick<
  PostgresEventFeeRepository,
  'feeBySlug' | 'handlesOf' | 'openPayment' | 'paymentOf' | 'sayPaid' | 'unsay'
>;

export interface PayRouteDeps {
  fees: () => Promise<PayStore>;
  /** Live RSVPs. Rejects when it cannot tell. */
  rsvps: (meetupEventId: string) => Promise<EventRsvps>;
  /**
   * `decide`, not `enabled`: a flag that cannot be read is "try again"
   * (503), never "No pay page here" (404).
   */
  features: Pick<DecidingFeatureService, 'decide'>;
  /** As PayViewDeps.hostCannotSettle. */
  hostCannotSettle: PayViewDeps['hostCannotSettle'];
  /** Page views per person; default 60 a minute. */
  limiter?: FixedWindowLimiter;
  /** The clock for "14 days after the event"; Date.now when left out. */
  now?: () => number;
}

/**
 * Views a minute: per member for a signed-in view (people at one venue
 * share its Wi-Fi address), per IP for a signed-out one.
 */
export const PAY_VIEWS_PER_MINUTE = 60;

/** The two POSTs under /pay. Never slugs, and never the public page's. */
export const PAY_ACTIONS: readonly string[] = ['said', 'unsay'];

/**
 * `roleIsCurrent` false is a session the gate has not re-checked inside
 * its ten minutes (the public page is outside the gate): its leadership
 * role may have been taken away since, so it does not count for the flag.
 */
const viewerOf = (session: HostSession, roleIsCurrent: boolean): PayViewer => ({
  meetupMemberId: session.userId,
  leadership:
    roleIsCurrent && session.staffRoles?.includes('leadership') === true,
});

/**
 * Event fees are on for a pay page when they are on for the person looking
 * or for the host whose fee it is: someone going to a beta host's event
 * need not be in the beta themselves.
 */
export function payVisibility(
  features: Pick<DecidingFeatureService, 'decide'>,
): PayViewDeps['visible'] {
  return async (viewer, hostId) =>
    (viewer !== undefined && (await features.decide('event-fees', viewer))) ||
    features.decide('event-fees', {
      meetupMemberId: hostId,
      leadership: false,
    });
}

async function viewFor(
  deps: PayRouteDeps,
  slug: string,
  viewer: PayViewer | undefined,
): Promise<PayView & { store?: PayStore }> {
  let store: PayStore;
  try {
    store = await deps.fees();
  } catch (error: unknown) {
    logger.warn(
      `Pay page store unavailable: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { kind: 'unavailable' };
  }
  const view = await payView(
    {
      fees: store,
      rsvps: deps.rsvps,
      visible: payVisibility(deps.features),
      hostCannotSettle: async (hostMemberId) => {
        try {
          return await deps.hostCannotSettle(hostMemberId);
        } catch (error: unknown) {
          logger.warn('Pay page check failed');
          throw error;
        }
      },
      now: deps.now,
    },
    slug,
    viewer,
  );
  return { ...view, store };
}

/** One count of page views per set of routes, whichever door is used. */
const limiters = new WeakMap<PayRouteDeps, FixedWindowLimiter>();
function limiterOf(deps: PayRouteDeps): FixedWindowLimiter {
  let limiter = deps.limiter ?? limiters.get(deps);
  if (!limiter) {
    limiter = new FixedWindowLimiter(PAY_VIEWS_PER_MINUTE, 60_000);
    limiters.set(deps, limiter);
  }
  return limiter;
}

interface PayAsk {
  slug: string;
  nonce: string;
  session: HostSession | undefined;
  /** False: the session's leadership role does not count (see viewerOf). */
  roleIsCurrent: boolean;
  /** Whether a stale leadership session may be sent to be re-checked. */
  mayBounce: boolean;
  /** The pay page's query: `app` and `again` are read, the rest ignored. */
  query: Request['query'];
}

/**
 * Answers with the pay page for `ask.slug`. Every answer is no-store and
 * noindex. Referrer-Policy is no-referrer for a visitor with no session; a
 * signed-in page keeps the site's same-origin (which also sends nothing to
 * another site) because its forms need a real Origin for the POST guard,
 * and every link off the site is rel=noreferrer.
 */
async function showPayPage(
  deps: PayRouteDeps,
  req: Request,
  res: Response,
  ask: PayAsk,
): Promise<void> {
  const { slug, session, roleIsCurrent } = ask;
  const page = (
    status: number,
    title: string,
    body: SafeHtml,
    script?: SafeHtml,
  ) => {
    res
      .status(status)
      .type('html')
      .send(hostLayout({ title, nonce: ask.nonce, body, script }));
  };
  res.set({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
  // Before anything can answer early: the mark of the way back is one-shot.
  const justBack = takeRecheckGuard(req, res);
  if (
    !limiterOf(deps).take(
      session ? `member:${session.userId}` : `ip:${req.ip ?? 'unknown'}`,
    )
  ) {
    res.set('Retry-After', '60');
    page(
      429,
      'Too many requests',
      html`<div class="card">
        <h1>Too many requests</h1>
        <p>Please wait a minute, then open the link again.</p>
      </div>`,
    );
    return;
  }
  if (!isSlug(slug)) {
    page(404, 'Event fee', payNotFoundBody());
    return;
  }
  if (session) {
    res.set('Referrer-Policy', 'same-origin');
  }
  const view = await viewFor(
    deps,
    slug,
    session ? viewerOf(session, roleIsCurrent) : undefined,
  );
  // A leadership role the gate has not re-checked in ten minutes does
  // not count above. When it is the only thing between them and the page
  // (the answer is "no page", and the flag says yes with the role and no
  // without it), send them through a page behind the gate, which
  // re-checks the role and sends them straight back (payRecheck.ts). Not
  // when they have just come back: then the role could not be re-checked,
  // and stays uncounted.
  if (
    view.kind === 'not-found' &&
    session &&
    ask.mayBounce &&
    !justBack &&
    !roleIsCurrent &&
    session.role !== 'attendee' &&
    session.staffRoles?.includes('leadership') === true
  ) {
    const flag = (counted: boolean) =>
      deps.features.decide('event-fees', viewerOf(session, counted));
    const roleDecides = await Promise.all([flag(true), flag(false)])
      .then(([withRole, without]) => withRole && !without)
      .catch(() => false);
    if (roleDecides) {
      res.redirect(302, recheckHref(`${PAY_PAGE}/${slug}`, ask.query));
      return;
    }
  }
  if (view.kind === 'not-found') {
    page(404, 'Event fee', payNotFoundBody());
    return;
  }
  const body = payPageBody({
    slug,
    view,
    viewer: session
      ? {
          name: session.username,
          csrfToken: session.csrfToken,
          hasDashboard: session.role !== 'attendee',
        }
      : undefined,
    now: new Date((deps.now ?? Date.now)()),
    app: typeof ask.query.app === 'string' ? ask.query.app : undefined,
    signedOutAgain: ask.query.again === '1',
  });
  page(
    view.kind === 'unavailable' ? 503 : 200,
    'Event fee',
    body,
    (view.kind === 'pay' || view.kind === 'host-preview') &&
      !view.event.askOrganizers
      ? FEE_COPY_SCRIPT
      : undefined,
  );
}

/**
 * The pay page, at /host/pay/<slug>, for anyone: mounted outside the
 * session gate (HostRouterDeps.publicPages). It reads the session when
 * there is one and decides everything from payView, so a signed-out
 * visitor, someone not going and someone on the waitlist get a page with
 * no handle anywhere in it, and no code unless they paid before (theirs).
 */
export function registerPayPage(
  router: express.Router,
  tools: HostPublicTools,
  deps: PayRouteDeps,
): void {
  router.get('/pay/:slug', (async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const { slug } = req.params;
    if (PAY_ACTIONS.includes(slug)) {
      // Not this page's: whatever is registered for it behind the gate
      // answers (today nothing does, and the gate refuses).
      next('route');
      return;
    }
    const session = await tools.session(req);
    await showPayPage(deps, req, res, {
      slug,
      nonce: tools.nonce(res),
      session,
      roleIsCurrent: session ? tools.roleIsCurrent(session) : false,
      mayBounce: true,
      query: req.query,
    });
  }) as RequestHandler);
}

/**
 * "I've paid" and taking it back: behind the session gate and its guard
 * (CSRF, Origin, rate limit). The slug travels in the body. Each asks
 * payView again, so only someone whose live RSVP is yes, for a fee that is
 * on, changes anything; and only their own row.
 */
export function registerPayActions(
  router: express.Router,
  deps: PayRouteDeps,
): void {
  const act = (which: 'said' | 'unsay'): RequestHandler =>
    (async (req, res, next) => {
      const { session, nonce } = hostLocals(res);
      const refuse = (status: number, message: string) => {
        res
          .status(status)
          .type('html')
          .send(
            hostLayout({
              title: 'Event fee',
              nonce,
              body: html`<div class="card">
                <h1>Event fee</h1>
                <p class="note attn">${message}</p>
              </div>`,
            }),
          );
      };
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { slug } = body;
      if (typeof slug !== 'string' || !isSlug(slug)) {
        next('route');
        return;
      }
      // Behind the gate: this session's role was re-checked for this request.
      const view = await viewFor(deps, slug, viewerOf(session, true));
      if (view.kind === 'not-found') {
        next('route');
        return;
      }
      if (view.kind === 'unavailable' || !view.store) {
        refuse(
          503,
          view.kind === 'unavailable' && view.cannotOpen
            ? `${PAGE_UNAVAILABLE}. Please try again in a few minutes. Nothing was changed.`
            : `${RSVP_UNAVAILABLE}. Nothing was changed.`,
        );
        return;
      }
      if (view.kind === 'cancelled' || view.kind === 'cancelled-public') {
        refuse(
          409,
          'This event was cancelled, so this can no longer be changed here.',
        );
        return;
      }
      if (view.kind === 'closed') {
        refuse(
          409,
          `This event was ${HANDLES_SHOWN_DAYS} or more days ago, so this can no longer be changed here. ` +
            (view.event.askOrganizers
              ? "Message the group's organizers on Meetup about the fee."
              : 'Message your host about the fee.'),
        );
        return;
      }
      if (view.kind !== 'pay') {
        refuse(403, 'Only people going to this event can do that.');
        return;
      }
      const amountChanged = (nowCents: number) => {
        refuse(
          409,
          `The amount is now ${dollars(nowCents)}. Nothing was saved. ` +
            'Open the pay page again to check it, then try again.',
        );
      };
      const method = PAY_METHODS.find((m) => m === body.method);
      let outcome: string;
      try {
        if (which === 'said') {
          // Also one whose detail the host deleted since: they may have paid.
          if (method === undefined || !view.fee.methods.includes(method)) {
            refuse(422, 'Pick how you paid, then try again.');
            return;
          }
          // Only what their page showed is recorded as paid.
          if (
            view.payment.state !== 'paid' &&
            body.amount !== undefined &&
            body.amount !== String(view.totalCents)
          ) {
            amountChanged(view.totalCents);
            return;
          }
          outcome = await view.store.sayPaid(
            view.fee.id,
            session.userId,
            method satisfies PayMethod,
            view.people,
            view.totalCents,
          );
          if (outcome === 'changed') {
            // The fee was changed after the check above.
            const now = await view.store.feeBySlug(slug);
            amountChanged((now ?? view.fee).amountCents * view.people);
            return;
          }
        } else {
          outcome = await view.store.unsay(view.fee.id, session.userId);
        }
      } catch (error: unknown) {
        logger.warn(
          `Pay action failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        refuse(503, 'That could not be saved right now. Nothing was changed.');
        return;
      }
      if (outcome === 'settled') {
        refuse(
          409,
          'The host has already settled your payment, so this can no longer be changed here.',
        );
        return;
      }
      res.redirect(303, pageLink(`${PAY_PAGE}/${slug}`).href);
    }) as RequestHandler;

  // Where the pay page sends a stale leadership session (payRecheck.ts).
  // Being behind the gate is the whole point: the gate has re-checked the
  // role by the time this runs. It goes back to a pay page and nowhere
  // else, and like every fee address it does not exist for someone event
  // fees are off for.
  router.get('/recheck', (async (req, res, next) => {
    const target = recheckTarget(req.query);
    if (!target) {
      next('route');
      return;
    }
    const { session, nonce, roleUnchecked } = hostLocals(res);
    if (roleUnchecked) {
      // The role check is down. The pay page's own answer, here and now,
      // with the role uncounted: a redirect back could come round again.
      await showPayPage(deps, req, res, {
        slug: target.path.slice(PAY_PAGE.length + 1),
        nonce,
        session,
        roleIsCurrent: false,
        mayBounce: false,
        query: target.query,
      });
      return;
    }
    const on = await deps.features
      .decide('event-fees', viewerOf(session, true))
      // The flag cannot be read: the pay page says so, not this.
      .catch(() => true);
    if (!on) {
      next('route');
      return;
    }
    sendBackToPay(res, target);
  }) as RequestHandler);

  router.post('/pay/said', act('said'));
  router.post('/pay/unsay', act('unsay'));
}
