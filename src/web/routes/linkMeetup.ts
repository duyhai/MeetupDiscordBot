import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { OAuthStateRecord } from '../../lib/client/oauth/state.js';
import type { LinkMeetupResult } from '../../lib/hosts/linkMeetup.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { dashboardLocals } from '../dashboardRouter.js';
import {
  SafeHtml,
  html,
  localUrl,
  memberText,
  pageLink,
  safeHref,
} from '../html.js';
import {
  LINK_MEETUP,
  NotLinked,
  ROLES_FAILED,
  linkButton,
  linkedFacts,
  nextSteps,
  notLinkedPage,
} from '../linkMeetupParts.js';
import { isPreload } from '../navPolish.js';
import { dashboardPage } from '../pageKit.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { queueRequestTarget } from '../requestLink.js';
import { safeEqual } from '../session.js';
import { sessionHashOf } from './organizerLogin.js';

const logger = new Logger({ name: 'dashboard' });

/**
 * "Link your Meetup account" on the staff dashboard: a staff member links
 * their own Meetup account to the Discord account they are signed in with.
 * Production wiring: linkMeetupDeps.ts.
 */
export interface LinkMeetupRouteDeps {
  createState: (
    discordUserId: string,
    sessionHash: string,
    back: string,
  ) => Promise<string>;
  resolveState: (state: string) => Promise<OAuthStateRecord | undefined>;
  /** True for exactly one caller per state. */
  claimState: (state: string) => Promise<boolean>;
  buildAuthUrl: (state: string) => string;
  link: (input: {
    discordUserId: string;
    code: string;
  }) => Promise<LinkMeetupResult>;
  /** Tests only: starts per person (30 a minute). */
  startLimiter?: FixedWindowLimiter;
}

/** Where the button was pressed: a fixed code, never an address. */
export type LinkBack =
  'home' | 'new-hosts' | 'host-requests' | `request-${string}`;

const REQUEST_BACK = /^request-([1-9][0-9]{0,17})$/;

/** The page a code stands for; anything else is Home. */
function wayBack(back: unknown) {
  const request = typeof back === 'string' ? REQUEST_BACK.exec(back) : null;
  if (request) {
    return {
      code: `request-${request[1]}` as LinkBack,
      href: localUrl(queueRequestTarget(request[1])),
      name: 'this request',
    };
  }
  if (back === 'new-hosts') {
    return {
      code: 'new-hosts' as LinkBack,
      href: localUrl(dashboardPath(DASHBOARD_PATHS.newHosts)),
      name: 'New hosts',
    };
  }
  if (back === 'host-requests') {
    return {
      code: 'host-requests' as LinkBack,
      href: localUrl(dashboardPath(DASHBOARD_PATHS.hostRequests)),
      name: 'Host requests',
    };
  }
  return {
    code: 'home' as LinkBack,
    href: localUrl(DASHBOARD_BASE),
    name: 'Home',
  };
}

/** "Back to New hosts"; the request is not "this" one any more there. */
const backLabel = (name: string) =>
  `Back to ${name === 'this request' ? 'the request' : name}`;

const startUrl = (back: LinkBack) =>
  pageLink(`${DASHBOARD_BASE}${DASHBOARD_PATHS.linkMeetupStart}`, { back });

/** Who is looking, for "Signed in to Discord as". */
export interface LinkViewer {
  username: string;
  csrfToken: string;
}

/** "Not you?" signs out, which is a form; it is drawn as the link it reads as. */
const signedInAsStaff = (viewer: LinkViewer): SafeHtml =>
  html`<form
    class="signed-in-as"
    method="post"
    action="${localUrl(`${DASHBOARD_BASE}/logout`)}"
  >
    <input type="hidden" name="_csrf" value="${viewer.csrfToken}" />
    Signed in to Discord as <strong>${memberText(viewer.username)}</strong>.
    <button type="submit" class="as-link">Not you?</button>
  </form>`;

const stepsTo = (back: LinkBack): SafeHtml =>
  html`<ol>
    <li>Meetup asks you to sign in. Use the account you RSVP with.</li>
    <li>You see that it worked, then go back to ${wayBack(back).name}.</li>
    <li>Your roles and badges are updated. Your nickname may change too.</li>
  </ol>`;

/**
 * Who they are and the button, for a page that needs the viewer's own Meetup
 * account. One press opens Meetup. `steps: false` leaves the fold out.
 */
export function linkMeetupPrompt(
  viewer: LinkViewer,
  back: LinkBack,
  { steps = true }: { steps?: boolean } = {},
): SafeHtml {
  return html`${signedInAsStaff(viewer)}
  ${linkButton(startUrl(back), LINK_MEETUP, steps ? stepsTo(back) : undefined)}`;
}

/**
 * The same parts for a row in a list: the button to put where the other rows
 * have theirs, and what goes under the row.
 */
export function linkMeetupRow(
  viewer: LinkViewer,
  back: LinkBack,
  /** Only one button in a list is filled. */
  filled: boolean,
): { button: SafeHtml; under: SafeHtml } {
  const href = startUrl(back);
  return {
    button: filled
      ? html`<a class="button" href="${href}">${LINK_MEETUP}</a>`
      : html`<a class="button ghost" href="${href}">${LINK_MEETUP}</a>`,
    under: html`${signedInAsStaff(viewer)} ${nextSteps(stepsTo(back))}`,
  };
}

/**
 * Whether the browser itself says this is a press on one of our own pages.
 * Another site, a typed address and a browser that does not say get a page
 * with a button instead.
 */
const pressedHere = (req: Request): boolean =>
  req.get('sec-fetch-site') === 'same-origin' &&
  req.get('sec-fetch-mode') === 'navigate' &&
  req.get('sec-fetch-dest') === 'document';

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

export function registerLinkMeetupRoutes(
  router: express.Router,
  deps: LinkMeetupRouteDeps,
): void {
  const startLimiter = deps.startLimiter ?? new FixedWindowLimiter(30, 60_000);

  const card = (res: Response, status: number, title: string, body: SafeHtml) =>
    dashboardPage(res, {
      title,
      status,
      body: html`<div class="card">${body}</div>`,
    });

  const backTo = (back: ReturnType<typeof wayBack>) =>
    html`<p><a href="${back.href}">${backLabel(back.name)}</a></p>`;

  const notLinked = (
    res: Response,
    result: NotLinked,
    back: ReturnType<typeof wayBack>,
  ) => {
    const { session } = dashboardLocals(res);
    const page = notLinkedPage(result, signedInAsStaff(session));
    card(
      res,
      page.status,
      'Not linked',
      html`${page.body} ${linkButton(startUrl(back.code), 'Try again')}
      ${backTo(back)}`,
    );
  };

  // A GET, so that one press opens Meetup. It changes nothing but a one-time
  // state, and leads to Meetup by itself only from a press on our own page.
  router.get(DASHBOARD_PATHS.linkMeetupStart, (async (req, res) => {
    // Fetched ahead, or only asked about: nobody pressed anything.
    if (
      req.method !== 'GET' ||
      isPreload(req.get('sec-purpose')) ||
      isPreload(req.get('purpose'))
    ) {
      res.status(403).set('Cache-Control', 'no-store').end();
      return;
    }
    const { session, sid } = dashboardLocals(res);
    const back = wayBack(req.query.back);
    if (!startLimiter.take(session.userId)) {
      res.set(
        'Retry-After',
        String(startLimiter.retryAfterSec(session.userId)),
      );
      card(
        res,
        429,
        'Too many tries',
        html`<h1>Too many tries</h1>
          <p>Wait a minute and try again.</p>
          ${backTo(back)}`,
      );
      return;
    }
    let state: string;
    try {
      state = await deps.createState(
        session.userId,
        sessionHashOf(sid),
        back.code,
      );
    } catch (error: unknown) {
      logger.warn(`Meetup link state not saved: ${errorName(error)}`);
      notLinked(res, { kind: 'unavailable' }, back);
      return;
    }
    // Only Meetup's authorize endpoint passes safeHref; anything else is a
    // wiring fault, refused rather than linked.
    const href = safeHref(deps.buildAuthUrl(state));
    if (!href) {
      logger.error('Meetup link start built a sign-in URL safeHref refused');
      notLinked(res, { kind: 'unavailable' }, back);
      return;
    }
    if (pressedHere(req)) {
      res.redirect(302, href.href);
      return;
    }
    card(
      res,
      200,
      'Continue to Meetup',
      html`<h1>Continue to Meetup</h1>
        <p>Use the Meetup account you RSVP with.</p>
        ${signedInAsStaff(session)} ${linkButton(href, 'Continue to Meetup')}
        ${backTo(back)}`,
    );
  }) as RequestHandler);

  /**
   * Back from Meetup, through /connect/meetup/callback. As the organizer
   * login's completion: a GET that cannot carry our form token, protected by
   * the state, which works once, in this session, for this Discord user.
   * Checked before the code is used.
   */
  router.get(DASHBOARD_PATHS.linkMeetupComplete, (async (req, res) => {
    const { session, sid } = dashboardLocals(res);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    let record: OAuthStateRecord | undefined;
    let valid = false;
    try {
      record =
        state && req.method === 'GET'
          ? await deps.resolveState(state)
          : undefined;
      valid =
        record?.purpose === 'staff-link' &&
        typeof record.sessionHash === 'string' &&
        safeEqual(record.sessionHash, sessionHashOf(sid)) &&
        record.discordUserId === session.userId &&
        (await deps.claimState(state));
    } catch (error: unknown) {
      logger.warn(`Meetup link state not read: ${errorName(error)}`);
      notLinked(res, { kind: 'unavailable' }, wayBack(undefined));
      return;
    }
    if (!record || !valid) {
      logger.warn('Meetup link completion refused: state not valid here');
      const home = wayBack(undefined);
      card(
        res,
        400,
        'Not linked',
        html`<h1>Not linked</h1>
          <p>This link expired or was already used. Nothing was changed.</p>
          ${linkButton(startUrl(home.code), 'Try again')} ${backTo(home)}`,
      );
      return;
    }
    const back = wayBack(record.back);
    const { code, error } = req.query;
    if (error !== undefined || typeof code !== 'string' || !code) {
      notLinked(res, { kind: 'cancelled' }, back);
      return;
    }
    const result = await deps.link({ discordUserId: session.userId, code });
    switch (result.kind) {
      case 'linked':
        card(
          res,
          200,
          'Linked',
          html`<h1>Your accounts are linked</h1>
            <p>
              Your roles and badges in our Discord server are up to date. Your
              nickname may have changed too.
            </p>
            ${linkedFacts(result, session.username)}
            ${linkButton(back.href, backLabel(back.name))}`,
        );
        return;
      // Staff are in our server, so "not in it" is Discord being wrong.
      case 'not-in-server':
      case 'roles-failed':
        card(
          res,
          200,
          'Linked',
          html`<h1>${ROLES_FAILED.heading}</h1>
            <p>${ROLES_FAILED.text}</p>
            ${linkedFacts(result, session.username)}
            ${linkButton(startUrl(back.code), 'Finish verification')}
            ${backTo(back)}`,
        );
        return;
      default:
        notLinked(res, result, back);
    }
  }) as RequestHandler);
}
