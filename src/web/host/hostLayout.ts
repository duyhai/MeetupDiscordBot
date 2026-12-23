import type { HostTier, StaffRole } from '../../lib/hosts/eligibility.js';
import { DASHBOARD_BASE } from '../../lib/reports/dashboardPaths.js';
import { SafeHtml, SafeUrl, html, localUrl, memberText } from '../html.js';
import { hostBadges } from '../roleBadges.js';
import { PRELOAD_RULES } from '../navPolish.js';
import { siteStyleHref } from '../siteStyle.js';
import { THEME_SCRIPT, themeToggle as themeToggleMarkup } from '../theme.js';
import { CALENDAR_VIEW_SCRIPT } from './hostScripts.js';
import { HOST_BASE, HostRole } from './hostSession.js';

/** The host site's pages, in order. Links and labels are fixed. */
const HOST_NAV_ITEMS = [
  { key: 'home', path: HOST_BASE, label: 'Home', member: true },
  {
    key: 'path',
    path: `${HOST_BASE}/path`,
    label: 'Become a host',
    member: true,
    audience: true,
  },
  {
    key: 'cohost',
    path: `${HOST_BASE}/path/cohost`,
    label: 'Co-host',
    member: true,
    audience: true,
  },
  { key: 'calendar', path: `${HOST_BASE}/calendar`, label: 'Calendar' },
  { key: 'history', path: `${HOST_BASE}/history`, label: 'My history' },
  {
    key: 'leaderboard',
    path: `${HOST_BASE}/leaderboard`,
    label: 'Leaderboard',
  },
  {
    key: 'wrapped',
    path: `${HOST_BASE}/wrapped`,
    label: 'Wrapped',
    member: true,
  },
] as const;

export type HostNavKey = (typeof HOST_NAV_ITEMS)[number]['key'];

/**
 * A member (never hosted) sees only the pages they may reach, and Become
 * a host and Co-host show only to the people the hosting-path flag includes.
 */
function hostNav(
  current: HostNavKey | undefined,
  role: HostRole,
  showPath: boolean,
): SafeHtml {
  const shown = HOST_NAV_ITEMS.filter(
    (item) =>
      (role === 'host' || ('member' in item && item.member)) &&
      (!('audience' in item) || showPath),
  );
  const links = shown.map((item) => {
    const href = localUrl(item.path);
    return item.key === current
      ? html`<a href="${href}" aria-current="page">${item.label}</a>`
      : html`<a href="${href}">${item.label}</a>`;
  });
  return html`<nav class="site" aria-label="Host pages">
    <div class="tabs">${links}</div>
  </nav>`;
}

/**
 * The way to the staff dashboard, for a session that carries the leadership
 * role. A convenience, never a permission: the dashboard has its own session,
 * sign-in and live role check, and a stale role here opens nothing.
 */
function leadershipLink(staffRoles: readonly StaffRole[] = []): SafeHtml {
  return staffRoles.includes('leadership')
    ? html`<a class="button ghost" href="${localUrl(DASHBOARD_BASE)}"
        >Leadership dashboard</a
      >`
    : html``;
}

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
  showPath = false,
  body,
  script,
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
  /** The Become a host and Co-host nav items. */
  showPath?: boolean;
  body: SafeHtml;
  /** staticRaw constants, each its own script: the page's progressive enhancement. */
  script?: SafeHtml | readonly SafeHtml[];
  /** Our own stylesheet and script files (the map library), before `script`. */
  assets?: { stylesheets: SafeUrl[]; scripts: SafeUrl[] };
}): string {
  const account = user
    ? html`<div class="account">
        <span>Signed in as <strong>${memberText(user.username)}</strong></span>
        ${hostBadges(user)} ${leadershipLink(user.staffRoles)}
        <form method="post" action="/host/logout">
          <input type="hidden" name="_csrf" value="${user.csrfToken}" />
          <button type="submit" class="ghost">Sign out</button>
        </form>
      </div>`
    : '';
  const nav = user ? hostNav(current, user.role ?? 'host', showPath) : '';
  const themeToggle = themeToggleMarkup();
  const pageScripts: readonly SafeHtml[] =
    script === undefined ? [] : Array.isArray(script) ? script : [script];
  // Signed in: links to the calendar carry its remembered view.
  const scripts = user ? [...pageScripts, CALENDAR_VIEW_SCRIPT] : pageScripts;
  // prettier-ignore
  const scriptTag = scripts.map((s) => html`<script nonce="${nonce}">${s}</script>`);
  const sheetTags = (assets?.stylesheets ?? []).map(
    (href) => html`<link rel="stylesheet" href="${href}" nonce="${nonce}" />`,
  );
  // prettier-ignore
  const preload = user ? html`<script type="speculationrules" nonce="${nonce}">${PRELOAD_RULES}</script>` : '';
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
<script nonce="${nonce}">${THEME_SCRIPT}</script>
${sheetTags}
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header class="site"><div class="bar"><strong class="brand">1.5 Gen Asians</strong>${themeToggle}${account}</div></header>
${nav}
<main id="main" tabindex="-1">${body}</main>
${assetScripts}${scriptTag}${preload}
</body>
</html>`.value;
}

export function hostLoginPage(
  nonce: string,
  notice?: SafeHtml | string,
): string {
  return hostLayout({
    title: 'Sign in',
    nonce,
    body: html`<div class="card">
      <h1>Host sign-in</h1>
      <p>
        For members who have hosted an event with us, and for linked members to
        see their 1.5 Gen Wrapped.
      </p>
      ${notice ? html`<p class="note">${notice}</p>` : ''}
      <div class="actions">
        <a class="button" href="/host/auth/discord/start"
          >Sign in with Discord</a
        >
        <a class="button" href="/host/auth/meetup/start">Sign in with Meetup</a>
      </div>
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

/** Shown instead of the 403 text when a Meetup sign-in has no Discord link. */
export const NOT_LINKED_MEETUP_MESSAGE =
  'Your Meetup account is not linked to Discord yet. Press Verify (Link Meetup ' +
  'Account) in our Discord server to link it, then sign in again.';

/** Shown instead of the 403 text when a Discord sign-in has no Meetup link. */
export const NOT_LINKED_MESSAGE =
  'Your Discord account is not linked to Meetup yet. Sign in with Meetup instead, or press Verify in our Discord server to link it.';

export function hostErrorPage(
  status: HostErrorStatus,
  nonce: string,
  message: string = HOST_ERROR_MESSAGES[status],
): string {
  return hostLayout({
    title: 'Error',
    nonce,
    body: html`<div class="card">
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
