import type { HostTier, StaffRole } from '../../lib/hosts/eligibility.js';
import { DASHBOARD_BASE } from '../../lib/reports/dashboardPaths.js';
import {
  ACCOUNT_MENU_SCRIPT,
  APPEARANCE_READY_SCRIPT,
  accountMenu,
  appearanceMenu,
} from '../accountMenu.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import { hostBadges } from '../roleBadges.js';
import { PRELOAD_RULES } from '../navPolish.js';
import { siteStyleHref } from '../siteStyle.js';
import { dumpling } from '../ui/dumpling.js';
import { icon } from '../ui/icons.js';
import { SIGNIN_FOOTER } from '../ui/signinFooter.js';
import { THEME_SCRIPT } from '../theme.js';
import { REMINDERS_PAGE, REMINDERS_TITLE } from './checkinKit.js';
import { CALENDAR_VIEW_SCRIPT } from './hostScripts.js';
import { HOST_BASE, HostRole } from './hostSession.js';
import { isPayPath, safeReturnPath } from './returnTo.js';

/** The host site's pages, in order. Links and labels are fixed. */
export const HOST_NAV_ITEMS = [
  { key: 'home', path: HOST_BASE, label: 'Home', icon: 'home', member: true },
  {
    key: 'path',
    path: `${HOST_BASE}/path`,
    label: 'Become a host',
    icon: 'star',
    member: true,
    audience: true,
    offHostNav: true,
  },
  {
    key: 'calendar',
    path: `${HOST_BASE}/calendar`,
    label: 'Calendar',
    icon: 'calendar',
  },
  {
    key: 'cohost',
    path: `${HOST_BASE}/path/cohost`,
    label: 'Co-host',
    icon: 'people',
    member: true,
    audience: true,
  },
  {
    key: 'history',
    path: `${HOST_BASE}/history`,
    label: 'My hosting',
    icon: 'clock',
  },
  {
    key: 'leaderboard',
    path: `${HOST_BASE}/leaderboard`,
    label: 'Leaderboard',
    icon: 'trophy',
  },
  {
    key: 'wrapped',
    path: `${HOST_BASE}/wrapped`,
    label: 'Wrapped',
    icon: 'gift',
    member: true,
    offHostNav: true,
  },
] as const;

export type HostNavKey =
  (typeof HOST_NAV_ITEMS)[number]['key'] | 'reminders' | 'payment-details';

/** Where a host changes or deletes where they are paid (paymentDetails.ts). */
export const PAYMENT_DETAILS_PAGE = `${HOST_BASE}/payment-details`;
export const PAYMENT_DETAILS_TITLE = 'My payment details';

/**
 * A member (never hosted) sees only the pages they may reach, and Become
 * a host and Co-host show only to the people the hosting-path flag includes.
 */
function shownTo(role: HostRole, showPath: boolean) {
  return HOST_NAV_ITEMS.filter(
    (item) =>
      role !== 'leader' &&
      (role === 'host' || ('member' in item && item.member)) &&
      (!('audience' in item) || showPath),
  );
}

/** A host's bar holds at most five pages; the rest are in the account menu. */
const offNav = (item: (typeof HOST_NAV_ITEMS)[number], role: HostRole) =>
  role === 'host' && 'offHostNav' in item;

function hostNav(
  current: HostNavKey | undefined,
  role: HostRole,
  showPath: boolean,
  homeCount = 0,
): SafeHtml {
  // Home knows what waits for the host; other pages do not read it, so only Home shows the count.
  // A badge has room for two digits: past that it says "99+".
  const shown = homeCount > 99 ? '99+' : homeCount;
  const count =
    homeCount > 0
      ? html`<span class="count"
          >${shown}<span class="sr-only"> waiting for you</span></span
        >`
      : '';
  const links = shownTo(role, showPath)
    .filter((item) => !offNav(item, role))
    .map((item) => {
      const href = localUrl(item.path);
      return item.key === current
        ? html`<a href="${href}" aria-current="page"
            >${icon(item.icon)}${item.label}${
              item.key === 'home' ? count : ''
            }</a
          >`
        : html`<a href="${href}">${icon(item.icon)}${item.label}</a>`;
    });
  return html`<nav class="site" aria-label="Host pages">
    <div class="tabs">${links}</div>
  </nav>`;
}

/** The pages a host can reach that are not on the bar, as account-menu links. */
function menuPages(
  role: HostRole,
  showPath: boolean,
  current: HostNavKey | undefined,
) {
  return shownTo(role, showPath)
    .filter((item) => offNav(item, role))
    .map((item) => ({
      href: localUrl(item.path),
      label: item.label,
      current: item.key === current,
    }));
}

/**
 * The way to the staff dashboard, for a session that carries the leadership
 * role. A convenience, never a permission: the dashboard has its own session,
 * sign-in and live role check, and a stale role here opens nothing.
 */
function leadershipLink(staffRoles: readonly StaffRole[] = []) {
  return staffRoles.includes('leadership')
    ? [{ href: localUrl(DASHBOARD_BASE), label: 'Staff dashboard' }]
    : [];
}

/** Never on the bar, and only while check-in is on for them. */
const remindersLink = (current: HostNavKey | undefined) => ({
  href: localUrl(REMINDERS_PAGE),
  label: REMINDERS_TITLE,
  current: current === 'reminders',
});

/** Only for those who may use it (askPaymentDetails). */
const paymentDetailsLink = (current: HostNavKey | undefined) => ({
  href: localUrl(PAYMENT_DETAILS_PAGE),
  label: PAYMENT_DETAILS_TITLE,
  current: current === 'payment-details',
});

/**
 * The host site's page shell: the staff dashboard's stylesheet and
 * structure (skip link, header, tab bar, main), its own brand, nav and
 * sign-out path. Kept apart from the staff `layout` so neither site's page
 * nav or sign-out can point at the other. The deliberate links across are
 * the two header buttons: Leadership dashboard here (leadershipLink), Host
 * dashboard on the staff side.
 */
export function hostLayout({
  title,
  nonce,
  user,
  current,
  homeCount,
  mayPreload = false,
  showPath = false,
  showCheckin = false,
  showPaymentDetails = false,
  centered = false,
  body,
  script,
  headScript,
  assets,
}: {
  title: string;
  nonce: string;
  /** No role (an error page's user, or a test) reads as a host. */
  user?: {
    username: string;
    csrfToken: string;
    role?: HostRole;
    tier?: HostTier;
    /** The badges and the Leadership dashboard button; absent when unknown. */
    staffRoles?: readonly StaffRole[];
  };
  current?: HostNavKey;
  /** Things waiting for the host, shown by Home in the menu; Home passes it. */
  homeCount?: number;
  /** The hover preload rules (navPolish); hostPage decides per request. Off unless asked for. */
  mayPreload?: boolean;
  /** The Become a host and Co-host nav items. */
  showPath?: boolean;
  /** The Check-in reminders line in the account menu. */
  showCheckin?: boolean;
  /** The My payment details line in the account menu. */
  showPaymentDetails?: boolean;
  /** One card in the middle and a footer line: the sign-in pages. Signed out only. */
  centered?: boolean;
  body: SafeHtml;
  /** staticRaw constants, each its own script: the page's progressive enhancement. */
  script?: SafeHtml | readonly SafeHtml[];
  /**
   * A staticRaw constant run in the head, before the body is drawn and
   * before any script file loads: for a class the first paint depends on.
   */
  headScript?: SafeHtml;
  /** Our own stylesheet and script files (the map library), before `script`. */
  assets?: { stylesheets: SafeUrl[]; scripts: SafeUrl[] };
}): string {
  const role = user?.role ?? 'host';
  const account = user
    ? accountMenu({
        username: user.username,
        badges: hostBadges(user),
        links: [
          ...menuPages(role, showPath, current),
          ...(showPaymentDetails ? [paymentDetailsLink(current)] : []),
          ...leadershipLink(user.staffRoles),
          // A leader session is refused there: it opens check-in only.
          ...(showCheckin && role !== 'leader' ? [remindersLink(current)] : []),
        ],
        logoutAction: localUrl(`${HOST_BASE}/logout`),
        csrfToken: user.csrfToken,
      })
    : appearanceMenu();
  // A leader session has one page: no bar to go elsewhere with.
  const hasNav = user !== undefined && role !== 'leader';
  const nav = hasNav ? hostNav(current, role, showPath, homeCount) : '';
  const headerClass = hasNav ? 'site with-nav' : 'site';
  const pageScripts: readonly SafeHtml[] =
    script === undefined ? [] : Array.isArray(script) ? script : [script];
  // Signed in: links to the calendar carry its remembered view.
  // Signed out: the same script closes the Appearance menu.
  const scripts = user
    ? [...pageScripts, CALENDAR_VIEW_SCRIPT, ACCOUNT_MENU_SCRIPT]
    : [...pageScripts, ACCOUNT_MENU_SCRIPT];
  const isCentered = centered && !user;
  // The Appearance button is hidden until this runs: without scripts it
  // could open nothing.
  // prettier-ignore
  const ready = user ? '' : html`<script nonce="${nonce}">${APPEARANCE_READY_SCRIPT}</script>`;
  const footer = isCentered ? SIGNIN_FOOTER : '';
  // prettier-ignore
  const scriptTag = scripts.map((s) => html`<script nonce="${nonce}">${s}</script>`);
  const sheetTags = (assets?.stylesheets ?? []).map(
    (href) => html`<link rel="stylesheet" href="${href}" nonce="${nonce}" />`,
  );
  // Hosts only: a member cannot reach the pages the rules name.
  const preloads = mayPreload && user !== undefined && role === 'host';
  // prettier-ignore
  const preload = preloads ? html`<script type="speculationrules" nonce="${nonce}">${PRELOAD_RULES}</script>` : '';
  // prettier-ignore
  const assetScripts = (assets?.scripts ?? []).map((src) => html`<script nonce="${nonce}" src="${src}"></script>`);
  // prettier-ignore
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} · 1.5 Gen Asians hosts</title>
<link rel="stylesheet" href="${siteStyleHref()}" nonce="${nonce}">
<script nonce="${nonce}">${THEME_SCRIPT}</script>${ready}${
    headScript ? html`<script nonce="${nonce}">${headScript}</script>` : ''
  }
${sheetTags}
</head>
${hasNav ? html`<body class="has-bar">` : isCentered ? html`<body class="signin-page">` : html`<body>`}
<a class="skip" href="#main">Skip to main content</a>
<header class="${headerClass}"><div class="bar"><strong class="brand">1.5 Gen Asians</strong>${nav}${account}</div></header>
<main id="main" tabindex="-1">${body}</main>
${footer}${assetScripts}${scriptTag}${preload}
</body>
</html>`.value;
}

export function hostLoginPage(
  nonce: string,
  notice?: SafeHtml | string,
  /** Where the sign-in should end; anything safeReturnPath refuses is dropped. */
  next?: string,
  /** `next` is a check-in page, and check-in is on: the words say so. */
  fromCheckin = false,
): string {
  const safeNext = safeReturnPath(next);
  // Meetup only: Discord is linked after signing in, or from our server.
  const start = pageLink('/host/auth/meetup/start', { next: safeNext });
  // From a pay link: someone paying for an event, who may never have
  // hosted and is known by their Meetup account only.
  const paying = safeNext !== undefined && isPayPath(safeNext);
  // Every sign-in page has its dumpling, the one from a pay link too
  // (Hai's call, D39 and D66): it points at the button there.
  const words = paying
    ? {
        pose: 'point' as const,
        heading: 'Sign in to see how to pay',
        lede: 'Sign in with Meetup to see how to pay for this event.',
        small: html`<strong
            >You will go straight to the payment page after you sign in.</strong
          >
          We ask so that only people going to the event see the payment details.`,
      }
    : fromCheckin
      ? {
          pose: 'hello' as const,
          heading: 'Sign in to open check-in',
          lede: 'For the hosts of this event and the Leadership Team.',
          small: html`We use your Meetup account, the one you RSVP with. You
          will go straight to check-in after you sign in.`,
        }
      : {
          pose: 'hello' as const,
          heading: 'Welcome back',
          lede: 'For members who have hosted with us, and for linked members to see their 1.5 Gen Wrapped.',
          small: html`We use your Meetup account, the one you RSVP with. If your
          accounts are not linked yet, you can link them after you sign in.`,
        };
  return hostLayout({
    title: 'Sign in',
    nonce,
    centered: true,
    body: html`<div class="card signin-card">
      ${dumpling(words.pose)}
      <h1>${words.heading}</h1>
      <p class="lede">${words.lede}</p>
      ${notice ? html`<p class="note">${notice}</p>` : ''}
      <a class="button go" href="${start}">Sign in with Meetup</a>
      <p class="small">${words.small}</p>
    </div>`,
  });
}

/**
 * A logout whose server-side delete timed out: the cookie is cleared, but
 * the session may live on in Redis until its 7-day idle limit.
 */
export function hostLogoutUnconfirmedPage(nonce: string): string {
  return hostLayout({
    title: 'Sign-out not confirmed',
    nonce,
    body: html`<div class="card">
      <h1>Sign-out not confirmed</h1>
      <p>
        This browser is signed out, but the sign-out may not have completed on
        the server. If you are on a shared computer, sign in again and sign out
        once more in a minute.
      </p>
      <p><a href="${localUrl('/host/login')}">Sign in</a></p>
    </div>`,
  });
}

export const HOST_ERROR_MESSAGES = {
  400: 'This sign-in link expired or was already used. Please sign in again.',
  403: 'The host dashboard is for members who have hosted an event with us.',
  404: 'There is nothing at this address.',
  429: 'Too many requests. Please wait a minute and try again.',
  500: 'Something went wrong on our end. Please try again.',
  502: 'The sign-in did not complete. Please try again.',
  503: 'The host dashboard cannot check your access right now. Please try again in a minute.',
} as const;

export type HostErrorStatus = keyof typeof HOST_ERROR_MESSAGES;

/**
 * Shown when a sign-in from a pay link is not admitted. One text for every
 * reason (no RSVP, no such fee, cancelled, or a check that could not
 * answer), true for each, so it says nothing about the event or the person.
 */
export const PAY_LINK_REFUSED_MESSAGE =
  "We can't open this pay link for you right now. If you are going to the event, check that " +
  "you signed in with the Meetup account you RSVP'd with, then open the link again. " +
  "If you have already paid, message the host or the group's organizers on Meetup.";

export function hostErrorPage(
  status: HostErrorStatus,
  nonce: string,
  message: string = HOST_ERROR_MESSAGES[status],
  plain = false,
): string {
  // Only for a dead end or our own fault, with the usual words. A refusal
  // (403), a limit (429) or a page with its own message stays plain: it may
  // be about a suspension or a ban. `plain`: the address is about money
  // owed, where the drawing never goes.
  const usual = !plain && message === HOST_ERROR_MESSAGES[status];
  let friendly: SafeHtml | '' = '';
  if (usual && status === 404) {
    friendly = dumpling('lost', 96);
  } else if (usual && status === 500) {
    friendly = dumpling('oops', 96);
  }
  return hostLayout({
    title: 'Error',
    nonce,
    body: html`<div class="${friendly ? 'card dumpling-top' : 'card'}">
      ${friendly}
      <h1>${status === 500 ? 'Something went wrong' : 'Unable to continue'}</h1>
      <p>${message}</p>
      <p><a href="${localUrl('/host/login')}">Back to sign-in</a></p>
    </div>`,
  });
}

/**
 * A request post's Dashboard button, for a browser signed in neither as
 * staff nor as the request's host: the request number and two ways on,
 * each of which handles its own sign-in. Nothing about the request itself:
 * the page is the same for an id that does not exist.
 */
export function requestChooserPage(
  nonce: string,
  id: string,
  targets: { host: string; leadership: string },
): string {
  return hostLayout({
    title: `Request #${id}`,
    nonce,
    body: html`<div class="card">
      <h1>Request #${id}</h1>
      <p>Sign in to see this event request.</p>
      <div class="actions">
        <a class="button" href="${localUrl(targets.host)}">I'm the host</a>
        <a class="button" href="${localUrl(targets.leadership)}">Leadership</a>
      </div>
    </div>`,
  });
}
