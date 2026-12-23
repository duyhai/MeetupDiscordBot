import express, {
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { Logger } from 'tslog';

import type { DecidingFeatureService } from '../../lib/features/service.js';
import { PAY_METHODS, PayMethod } from '../../lib/fees/feeRules.js';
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
import { isPayPath } from './returnTo.js';
import { HOST_BASE, HostSession } from './hostSession.js';
import {
  PAY_PAGE,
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
  /** Page views per person; default 60 a minute. */
  limiter?: FixedWindowLimiter;
}

/**
 * Views a minute: per member for a signed-in view (people at one venue
 * share its Wi-Fi address), per IP for a signed-out one.
 */
export const PAY_VIEWS_PER_MINUTE = 60;

/** The gated page a stale leadership session is sent through, once. */
export const PAY_RECHECK_PAGE = `${HOST_BASE}/recheck`;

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
    { fees: store, rsvps: deps.rsvps, visible: payVisibility(deps.features) },
    slug,
    viewer,
  );
  return { ...view, store };
}

/**
 * The pay page, at /host/pay/<slug>, for anyone: mounted outside the
 * session gate (HostRouterDeps.publicPages). It reads the session when
 * there is one and decides everything from payView, so a signed-out
 * visitor, someone not going and someone on the waitlist get a page with
 * no handle and no code anywhere in it.
 *
 * Every answer is no-store and noindex. Referrer-Policy is no-referrer for
 * a visitor with no session; a signed-in page keeps the site's same-origin
 * (which also sends nothing to another site) because its forms need a real
 * Origin for the POST guard, and every link off the site is rel=noreferrer.
 */
export function registerPayPage(
  router: express.Router,
  tools: HostPublicTools,
  deps: PayRouteDeps,
): void {
  const limiter =
    deps.limiter ?? new FixedWindowLimiter(PAY_VIEWS_PER_MINUTE, 60_000);

  function page(
    res: Response,
    status: number,
    title: string,
    body: SafeHtml,
    script?: SafeHtml,
  ) {
    res
      .status(status)
      .type('html')
      .send(hostLayout({ title, nonce: tools.nonce(res), body, script }));
  }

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
    res.set({
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    });
    const session = await tools.session(req);
    if (
      !limiter.take(
        session ? `member:${session.userId}` : `ip:${req.ip ?? 'unknown'}`,
      )
    ) {
      res.set('Retry-After', '60');
      page(
        res,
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
      page(res, 404, 'Event fee', payNotFoundBody());
      return;
    }
    if (session) {
      res.set('Referrer-Policy', 'same-origin');
    }
    // A leadership role the gate has not re-checked in ten minutes does
    // not count here. Rather than answer as if they had none (a 404 at the
    // Leadership stage), send them once through a page behind the gate,
    // which re-checks the role and sends them straight back. `rc=1` marks
    // the way back: with it nobody is sent again, so there is no loop, and
    // a role still stale then is simply not counted.
    if (
      session &&
      session.role !== 'attendee' &&
      session.staffRoles?.includes('leadership') === true &&
      !tools.roleIsCurrent(session) &&
      req.query.rc !== '1'
    ) {
      res.redirect(
        302,
        pageLink(PAY_RECHECK_PAGE, { next: `${PAY_PAGE}/${slug}` }).href,
      );
      return;
    }
    const view = await viewFor(
      deps,
      slug,
      session ? viewerOf(session, tools.roleIsCurrent(session)) : undefined,
    );
    if (view.kind === 'not-found') {
      page(res, 404, 'Event fee', payNotFoundBody());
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
      app: typeof req.query.app === 'string' ? req.query.app : undefined,
      signedOutAgain: req.query.again === '1',
    });
    page(
      res,
      view.kind === 'unavailable' ? 503 : 200,
      'Event fee',
      body,
      view.kind === 'pay' || view.kind === 'host-preview'
        ? FEE_COPY_SCRIPT
        : undefined,
    );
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
        refuse(503, `${RSVP_UNAVAILABLE}. Nothing was changed.`);
        return;
      }
      if (view.kind === 'cancelled') {
        refuse(
          409,
          'This event was cancelled, so this can no longer be changed here. Ask your host about a refund.',
        );
        return;
      }
      if (view.kind !== 'pay') {
        refuse(403, 'Only people going to this event can do that.');
        return;
      }
      const method = PAY_METHODS.find((m) => m === body.method);
      let outcome: string;
      try {
        if (which === 'said') {
          if (method === undefined || view.handles[method] === undefined) {
            refuse(422, 'Pick how you paid, then try again.');
            return;
          }
          outcome = await view.store.sayPaid(
            view.fee.id,
            session.userId,
            method satisfies PayMethod,
          );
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

  // Where the pay page sends a stale leadership session (see above). Being
  // behind the gate is the whole point: the gate has re-checked the role by
  // the time this runs. It goes back to a pay page and nowhere else.
  router.get('/recheck', (req, res, next) => {
    const to = req.query.next;
    if (typeof to !== 'string' || !isPayPath(to)) {
      next('route');
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.redirect(303, pageLink(to, { rc: '1' }).href);
  });

  router.post('/pay/said', act('said'));
  router.post('/pay/unsay', act('unsay'));
}
