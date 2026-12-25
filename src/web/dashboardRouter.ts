import crypto from 'crypto';
import express, {
  ErrorRequestHandler,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { generateCodeVerifier, generateState } from 'arctic';
import { Logger } from 'tslog';

import { KeyValueCache } from '../lib/cache/base.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
} from '../lib/reports/dashboardPaths.js';
import type { StaffRole } from '../lib/hosts/eligibility.js';
import { LogEntry } from '../lib/helpers/discordLogger.js';
import {
  clearCookie,
  parseCookieValues,
  parseCookies,
  serializeCookie,
} from './cookies.js';
import { dashboardReturnPath, withDashboardReturn } from './dashboardReturn.js';
import type { SafeHtml } from './html.js';
import { MenuCounts, SharedCounts, UNKNOWN_COUNTS } from './menuCounts.js';
import { openOAuthCookie, sealOAuthCookie } from './oauthCookie.js';
import {
  HomeOrganizerStatus,
  errorPage,
  homePage,
  type HomeReports,
  settingsPage,
  loginPage,
  logoutUnconfirmedPage,
  notStaffPage,
  signInFailedPage,
  type PageUser,
} from './pages.js';
import type { OrganizerCredentialStatus } from './routes/organizerLogin.js';
import { FixedWindowLimiter } from './rateLimit.js';
import { CacheTimeoutError } from './timedCache.js';
import { isStaffRoleList } from './roleBadges.js';
import { AccessCheck } from './roleGate.js';
import {
  REQUEST_LINK_PATH,
  hostRequestHop,
  queueRequestTarget,
} from './requestLink.js';
import { REQUEST_ID_ONLY } from '../lib/hosts/requestPost.js';
import {
  StaffSession,
  ROLE_RECHECK_MS,
  SESSION_COOKIE,
  SESSION_MAX_SEC,
  SessionStore,
  safeEqual,
  signSessionId,
  verifySignedSessionId,
} from './session.js';

const logger = new Logger({ name: 'dashboard' });

export const OAUTH_COOKIE = 'dash_oauth';
export const PUBLIC_ROUTE_PATHS: readonly string[] = [
  '/login',
  '/auth/start',
  '/auth/callback',
  // A request post's Dashboard button: reads the session, never the request.
  REQUEST_LINK_PATH,
];
const OAUTH_COOKIE_PATH = '/dashboard/auth';
const SESSION_COOKIE_PATH = DASHBOARD_BASE;
const OAUTH_TTL_SEC = 10 * 60;
/** Most verified dash_sid values looked up in Redis per request. */
const MAX_SESSION_COOKIES = 3;
/**
 * While the session write (roleCheckedAt plus the idle slide) keeps
 * failing, or the ban list cannot be read, a role check that passed is
 * trusted for this long, per member, so a page of thumbnails does not make
 * one forced Discord fetch per request. Only used on those failure paths: a
 * lost role still ends the session within ROLE_RECHECK_MS plus this.
 */
export const FAILED_WRITE_RECHECK_MS = 60_000;
/** Bounds the map above; past it, expired entries go, then the oldest. */
const MAX_FAILED_WRITE_ENTRIES = 1_000;
/** Most distinct dash_sid values whose signature is checked per request. */
const MAX_SESSION_COOKIE_CANDIDATES = 20;
/** Everything else, OPTIONS included, needs the CSRF token. */
const SAFE_METHODS = new Set(['GET', 'HEAD']);

export interface DashboardOAuth {
  buildLoginUrl(state: string, codeVerifier: string): string;
  exchangeCode(code: string, codeVerifier: string): Promise<string>;
  fetchIdentity(accessToken: string): Promise<{ id: string; username: string }>;
}

export interface DashboardDeps {
  /** Sessions only: nothing writes here before a member has authenticated. */
  cache: () => Promise<KeyValueCache>;
  checkAccess: AccessCheck;
  /**
   * Whether an active ban records one of the member's accounts (see
   * staffBanCheck): asked at sign-in and with every role re-check. Rejects
   * when it cannot be read.
   */
  isBanned: (discordUserId: string) => Promise<boolean>;
  /**
   * The member's staff roles for the header badges, asked right after
   * checkAccess passes (see dashboardRoleChecks). Never decides anything: a
   * failure, or leaving it out, only means no badges.
   */
  staffRoles?: (discordUserId: string) => Promise<StaffRole[]>;
  oauth: DashboardOAuth;
  sessionSecret: string;
  /** e.g. https://1.5genasians.org — where plain HTTP is sent, and an Origin a POST may carry. */
  origin: string;
  /**
   * Other Origins a POST may carry: the app's other public addresses (the
   * herokuapp one), so a form loaded there still submits.
   */
  allowedOrigins?: readonly string[];
  audit: (entry: LogEntry) => Promise<unknown>;
  now?: () => number;
  /**
   * Answer plain-HTTP requests with a 308 to `origin` before anything else
   * runs. Needs `trust proxy` so req.secure reflects X-Forwarded-Proto.
   */
  requireHttps?: boolean;
  loginLimiter?: FixedWindowLimiter; // default 10 per minute per IP
  actionLimiter?: FixedWindowLimiter; // default 30 per minute per user
  /** Caps "sign-in refused" audit posts; default 1 per hour per Discord user. */
  refusedAuditLimiter?: FixedWindowLimiter;
  /**
   * Later PRs add their pages here. Whatever this registers is mounted
   * AFTER the session gate and AFTER the unsafe-method guard (CSRF, Origin,
   * Sec-Fetch-Site, per-user rate limit), so a route cannot be added
   * without them. The unsafe-method guard reads `_csrf` only from a
   * urlencoded form body, so routes that take JSON or multipart bodies must
   * send the token in the `X-CSRF-Token` header.
   */
  protectedRoutes?: (router: express.Router) => void;
  /**
   * The shared organizer login's status for the Settings page. Read-only;
   * never returns tokens. Left out, Settings links to the login page without
   * a status.
   */
  organizerLoginStatus?: () => Promise<OrganizerCredentialStatus | undefined>;
  /**
   * Report cards for the home page (no forms). Must not throw; left out, the
   * home page shows the welcome text only.
   */
  /**
   * Whether hosting-path is on for leadership, for the nav's New hosts
   * item. Never rejects. Absent: the item is hidden.
   */
  hostingPathOn?: () => Promise<boolean>;
  /** The same for photo-checks and the nav's Photo checks item. */
  photoChecksOn?: () => Promise<boolean>;
  /** The same for ban-watch and the nav's New members item. */
  banWatchOn?: () => Promise<boolean>;
  /**
   * The side list's counts, for every page but Home (which counts for
   * itself), and the way to say a form changed something. Must answer fast
   * and never reject; left out, no counts.
   */
  menuCounts?: Pick<SharedCounts, 'all' | 'changed'>;
  homeReports?: (viewer: {
    userId: string;
    /** For "Signed in to Discord as NAME. Not you?". */
    username: string;
    csrfToken: string;
    /** The session's kept roles: a hint only, never an access decision. */
    staffRoles?: readonly StaffRole[];
  }) => Promise<HomeReports | undefined>;
  /**
   * The Settings page's job card (Wrapped backfill), given the session's
   * CSRF token (for the card's own forms) and the `?backfill=` notice code.
   * Must not throw.
   */
  settingsCards?: (view: HomeReportsView) => Promise<SafeHtml>;
}

/** What the Settings page hands its cards (their forms and their POSTs' notices). */
export interface HomeReportsView {
  csrfToken: string;
  /** req.query.backfill, unparsed: fixed text for a known code only. */
  backfillNotice: unknown;
}

interface Locals {
  nonce: string;
  session?: StaffSession;
  sid?: string;
  /** See PageUser.newHostsNav. */
  newHostsNav?: boolean;
  /** See PageUser.photoChecksNav. */
  photoChecksNav?: boolean;
  /** See PageUser.newMembersNav. */
  newMembersNav?: boolean;
  menuCounts?: MenuCounts;
}

const locals = (res: Response) => res.locals as Locals;

/**
 * Whether a request is for a page whose menu shows counts: a browser opening
 * a page or sending a form, not a picture or a file on one. Home reads its
 * own.
 */
function showsMenuCounts(req: Request): boolean {
  return req.path !== '/' && (req.headers.accept ?? '').includes('text/html');
}

async function organizerStatus(
  deps: DashboardDeps,
): Promise<HomeOrganizerStatus | undefined> {
  if (!deps.organizerLoginStatus) {
    return undefined;
  }
  try {
    const status = await deps.organizerLoginStatus();
    if (!status || !status.stored) {
      return { kind: 'not-set-up' };
    }
    return status.failingSince
      ? { kind: 'failing', since: status.failingSince }
      : { kind: 'ok' };
  } catch (error) {
    // The name only: a database error message can carry connection details.
    logger.warn(
      `Dashboard settings organizer status failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return { kind: 'unavailable' };
  }
}

/**
 * What the session gate leaves for a route registered through
 * `protectedRoutes`. Throws when called outside the gate, so a route that
 * somehow ran without a session fails closed instead of acting as nobody.
 */
export function dashboardLocals(res: Response): {
  session: StaffSession;
  sid: string;
  nonce: string;
  /** The session, as the page shell wants it (the nav's New hosts item). */
  pageUser: PageUser;
} {
  const {
    session,
    sid,
    nonce,
    newHostsNav,
    photoChecksNav,
    newMembersNav,
    menuCounts,
  } = locals(res);
  if (!session || !sid) {
    throw new Error('dashboardLocals read outside the dashboard session gate');
  }
  return {
    session,
    sid,
    nonce,
    pageUser: {
      ...session,
      newHostsNav: newHostsNav === true,
      photoChecksNav: photoChecksNav === true,
      newMembersNav: newMembersNav === true,
      menuCounts,
    },
  };
}

function send(res: Response, status: number, body: string) {
  res.status(status).type('html').send(body);
}

function fail(res: Response, status: Parameters<typeof errorPage>[0]) {
  if (!locals(res).nonce) {
    locals(res).nonce = crypto.randomBytes(16).toString('base64');
  }
  send(res, status, errorPage(status, locals(res).nonce));
}

/**
 * Every dashboard response's headers, the not-set-up page included, so no
 * path can be framed, cached or sniffed.
 */
export function baseSecurityHeaders(
  nonce: string,
  options: {
    /** Extra img-src hosts (https origins), e.g. Meetup's photo host. */
    imgHosts?: readonly string[];
    /** connect-src 'self': same-origin fetch (the history page's Older). */
    connectSelf?: boolean;
  } = {},
): Record<string, string> {
  const img = [
    "'self'",
    ...(options.imgHosts ?? []).map((h) => `https://${h}`),
  ];
  const connect = options.connectSelf ? "connect-src 'self'; " : '';
  return {
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Content-Security-Policy':
      `default-src 'none'; style-src 'nonce-${nonce}'; ` +
      `script-src 'nonce-${nonce}'; img-src ${img.join(' ')}; ${connect}` +
      "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'Strict-Transport-Security': 'max-age=15552000',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    // no-referrer makes browsers send `Origin: null` on our own form posts,
    // which the CSRF guard refuses; same-origin keeps the real Origin for our
    // own requests and still sends no referrer off-site.
    'Referrer-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}

const securityHeaders: RequestHandler = function securityHeaders(
  _req,
  res,
  next,
) {
  const nonce = crypto.randomBytes(16).toString('base64');
  locals(res).nonce = nonce;
  res.set(baseSecurityHeaders(nonce));
  next();
};

function limit(
  limiter: FixedWindowLimiter,
  keyOf: (req: Request, res: Response) => string,
): RequestHandler {
  return (req, res, next) => {
    const key = keyOf(req, res);
    if (limiter.take(key)) {
      next();
      return;
    }
    res.set('Retry-After', String(limiter.retryAfterSec(key)));
    fail(res, 429);
  };
}

/** Express 5 layer shape, read only to list routes for tests and PR 3. */
interface StackLayer {
  name: string;
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: StackLayer[] };
}

/**
 * Lists the routes registered through the `protectedRoutes` hook, for tests
 * and PR 3. Routes on sub-routers mounted with `r.use(...)` inside the hook
 * are gated but not listed. Throws if the router has no session gate.
 */
export function protectedRouteList(
  router: express.Router,
): { method: string; path: string }[] {
  const outer = (router as unknown as { stack: StackLayer[] }).stack;
  const gate = outer.findIndex((l) => l.name === 'dashboardSessionGate');
  if (gate === -1) {
    throw new Error('dashboard router has no session gate');
  }
  const inner = outer[gate + 1]?.handle.stack ?? [];
  return inner
    .filter((l) => l.route)
    .flatMap((l) =>
      Object.keys(l.route.methods)
        .filter((method) => l.route.methods[method])
        .map((method) => ({ method, path: l.route.path })),
    );
}

/**
 * Where a plain-HTTP request is sent: the configured origin plus only the
 * request's path and query (an absolute-form target's host is dropped).
 * A target that cannot be parsed goes to the dashboard home.
 */
export function httpsRedirectTarget(
  origin: string,
  originalUrl: string,
): string {
  try {
    const { pathname, search } = new URL(originalUrl, 'http://localhost');
    return `${origin}${pathname}${search}`;
  } catch {
    return `${origin}/dashboard`;
  }
}

/**
 * The one path whose form body may exceed 32 kB: a ban photo upload
 * (D4), case-sensitive like the routers. It gets the larger limit only when
 * the request carries a session cookie whose signature verifies, so a
 * signed-out client cannot make the server buffer more than 32 kB.
 */
export const BAN_PHOTO_BODY_PATH = /^\/bans\/[1-9][0-9]{0,8}\/photo\/?$/;
/** A 150 KB photo is at most 204800 base64url characters, plus _csrf. */
export const BAN_PHOTO_BODY_LIMIT = '220kb';

export function createDashboardRouter(deps: DashboardDeps): express.Router {
  const now = deps.now ?? Date.now;
  const postOrigins = new Set([deps.origin, ...(deps.allowedOrigins ?? [])]);
  const loginLimiter = deps.loginLimiter ?? new FixedWindowLimiter(10, 60_000);
  const actionLimiter =
    deps.actionLimiter ?? new FixedWindowLimiter(30, 60_000);
  const refusedAuditLimiter =
    deps.refusedAuditLimiter ?? new FixedWindowLimiter(1, 60 * 60 * 1000);
  const sessions = async () =>
    new SessionStore<StaffSession>(await deps.cache(), now);
  const byIp = (req: Request) => req.ip ?? 'unknown';

  // Audit posts are fire-and-forget: a slow or failing Discord post must
  // never hold up or break a sign-in.
  const audit = (entry: LogEntry) => {
    Promise.resolve()
      .then(() => deps.audit(entry))
      .catch((error: unknown) =>
        logger.warn(`Dashboard audit post failed: ${String(error)}`),
      );
  };

  /** The badges' roles, or undefined (no badges) when they cannot be read. */
  const badgeRoles = async (
    userId: string,
  ): Promise<StaffRole[] | undefined> => {
    try {
      return await deps.staffRoles?.(userId);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard badge roles read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return undefined;
    }
  };

  /**
   * Member id -> when a role check passed whose session write then failed,
   * or whose ban check could not be read.
   * Never extends a session: expiry and revocation are still read from
   * Redis on every request, before this is consulted.
   */
  const checkedDespiteFailedWrite = new Map<string, number>();
  const rememberCheckDespiteFailedWrite = (userId: string) => {
    checkedDespiteFailedWrite.delete(userId);
    if (checkedDespiteFailedWrite.size >= MAX_FAILED_WRITE_ENTRIES) {
      for (const [id, at] of checkedDespiteFailedWrite) {
        if (now() - at >= FAILED_WRITE_RECHECK_MS) {
          checkedDespiteFailedWrite.delete(id);
        }
      }
    }
    if (checkedDespiteFailedWrite.size >= MAX_FAILED_WRITE_ENTRIES) {
      // Insertion order: the first key is the oldest entry.
      const [oldest] = checkedDespiteFailedWrite.keys();
      checkedDespiteFailedWrite.delete(oldest);
    }
    checkedDespiteFailedWrite.set(userId, now());
  };
  const checkedRecentlyDespiteFailedWrite = (userId: string) => {
    const at = checkedDespiteFailedWrite.get(userId);
    if (at === undefined) {
      return false;
    }
    if (now() - at < FAILED_WRITE_RECHECK_MS) {
      return true;
    }
    checkedDespiteFailedWrite.delete(userId);
    return false;
  };

  /**
   * The session behind `sid`, unless it is gone or its user was revoked
   * after it was created. A revoked session is destroyed: it can never come
   * back, so its cookie is ours to clear.
   */
  async function liveSession(sid: string): Promise<StaffSession | undefined> {
    const store = await sessions();
    const session = await store.get(sid);
    if (!session) {
      return undefined;
    }
    if (await store.isRevoked(session)) {
      checkedDespiteFailedWrite.delete(session.userId);
      await store.destroy(sid);
      return undefined;
    }
    // Labels only, so a stored value that is not a list of known roles is
    // dropped (no badges) rather than ending the session.
    return isStaffRoleList(session.staffRoles)
      ? session
      : { ...session, staffRoles: undefined };
  }

  /**
   * Checks the signature on up to MAX_SESSION_COOKIE_CANDIDATES distinct
   * dash_sid values and looks up at most MAX_SESSION_COOKIES of those that
   * verify, so unsigned values planted ahead of ours cannot hide it and a
   * stuffed header cannot fan out into Redis reads. `stale` is true when a
   * cookie we signed was sent but its session is gone: only then is
   * clearing the cookie ours to do.
   */
  async function readSession(
    req: Request,
  ): Promise<
    | { sid: string; session: StaffSession; stale?: undefined }
    | { sid?: undefined; session?: undefined; stale: boolean }
  > {
    let stale = false;
    // HMAC checks are cheap; the candidate bound only stops pathological
    // headers. The lookup cap applies to verified ids alone.
    const verified = [
      ...new Set(parseCookieValues(req.headers.cookie, SESSION_COOKIE)),
    ]
      .slice(0, MAX_SESSION_COOKIE_CANDIDATES)
      .map((signed) => verifySignedSessionId(signed, deps.sessionSecret))
      .filter((sid): sid is string => Boolean(sid))
      .slice(0, MAX_SESSION_COOKIES);
    for (const sid of verified) {
      // eslint-disable-next-line no-await-in-loop
      const session = await liveSession(sid);
      if (session) {
        return { sid, session };
      }
      stale = true;
    }
    return { stale };
  }

  // Case-sensitive like the cookie paths browsers match against, so
  // /dashboard/Login is not the login route.
  const router = express.Router({ caseSensitive: true });

  // First: every response, the HTTPS redirect included, carries them. It
  // reads no cookie and writes nothing.
  router.use(securityHeaders);
  // Still before any cookie is read, so a plain-HTTP request reads no cookie
  // and writes nothing. The target comes from the configured origin, never
  // the Host header; only the path and query are taken from the request.
  router.use(function dashboardHttpsRedirect(req, res, next) {
    if (!deps.requireHttps || req.secure) {
      next();
      return;
    }
    res.redirect(308, httpsRedirectTarget(deps.origin, req.originalUrl));
  });
  // 32 kB: a 2000-character note of 4-byte characters is about 24 kB once
  // percent-encoded, plus the other fields. Only a ban photo upload gets
  // more (D4). Still before the gate and the unsafe-method guard, which
  // reads _csrf from the parsed body.
  const formBody = express.urlencoded({ extended: false, limit: '32kb' });
  const banPhotoBody = express.urlencoded({
    extended: false,
    limit: BAN_PHOTO_BODY_LIMIT,
  });
  // The signature alone decides (no Redis read): a signed-out or forged
  // cookie keeps 32 kB, and a signed cookie whose session is gone still
  // meets the gate's 403 after the larger parse.
  const hasSignedSessionCookie = (req: Request) =>
    [...new Set(parseCookieValues(req.headers.cookie, SESSION_COOKIE))]
      .slice(0, MAX_SESSION_COOKIE_CANDIDATES)
      .some((signed) =>
        Boolean(verifySignedSessionId(signed, deps.sessionSecret)),
      );
  router.use(function dashboardFormBody(req, res, next) {
    const parser =
      req.method === 'POST' &&
      BAN_PHOTO_BODY_PATH.test(req.path) &&
      hasSignedSessionCookie(req)
        ? banPhotoBody
        : formBody;
    parser(req, res, next);
  });

  // ---- Public routes: the only ones reachable without a session. ----

  router.get('/login', (async (req, res) => {
    const next = dashboardReturnPath(req.query.next);
    if ((await readSession(req)).session) {
      res.redirect(302, next ?? DASHBOARD_BASE);
      return;
    }
    send(res, 200, loginPage(locals(res).nonce, undefined, next));
  }) as RequestHandler);

  // A request post's Dashboard button, step 2 (src/web/requestLink.ts): a
  // staff session goes to the queue (whose gate re-checks the role as on
  // any visit), anything else on to the host site's hop. Nothing here reads
  // the request, so the answer is the same whether or not the id exists.
  // A session that cannot be read (Redis down) is treated as none.
  router.get(REQUEST_LINK_PATH, (async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !REQUEST_ID_ONLY.test(id)) {
      fail(res, 404);
      return;
    }
    let staff = false;
    try {
      staff = (await readSession(req)).session !== undefined;
    } catch (error: unknown) {
      logger.warn(
        `Request link session read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    res.redirect(302, staff ? queueRequestTarget(id) : hostRequestHop(id));
  }) as RequestHandler);

  // Sign-in state lives in a signed cookie, not Redis: nothing a signed-out
  // request does writes to the cache that holds members' Meetup tokens.
  router.get('/auth/start', limit(loginLimiter, byIp), (req, res) => {
    const state = generateState();
    const verifier = generateCodeVerifier();
    const sealed = sealOAuthCookie(
      {
        state,
        verifier,
        expiresAt: now() + OAUTH_TTL_SEC * 1000,
        next: dashboardReturnPath(req.query.next),
      },
      deps.sessionSecret,
    );
    res.append(
      'Set-Cookie',
      serializeCookie(OAUTH_COOKIE, sealed, {
        path: OAUTH_COOKIE_PATH,
        maxAgeSec: OAUTH_TTL_SEC,
      }),
    );
    res.redirect(302, deps.oauth.buildLoginUrl(state, verifier));
  });

  router.get('/auth/callback', limit(loginLimiter, byIp), (async (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const sealed = parseCookies(req.headers.cookie).get(OAUTH_COOKIE) ?? '';
    // Cleared on every callback, so each cookie is good for one attempt.
    res.append('Set-Cookie', clearCookie(OAUTH_COOKIE, OAUTH_COOKIE_PATH));
    // The cookie binds the callback to the browser that started sign-in, so
    // a callback URL lured into another browser cannot log that browser in.
    const bound = openOAuthCookie(sealed, deps.sessionSecret, now());
    if (!state || !bound || !safeEqual(state, bound.state)) {
      fail(res, 400);
      return;
    }
    const { verifier } = bound;
    // From the cookie only: the callback's own query is never read for it.
    const next = dashboardReturnPath(bound.next);
    if (req.query.error || !req.query.code) {
      send(
        res,
        400,
        loginPage(locals(res).nonce, 'Sign-in was cancelled.', next),
      );
      return;
    }
    let identity: { id: string; username: string };
    try {
      const accessToken = await deps.oauth.exchangeCode(
        String(req.query.code),
        verifier,
      );
      identity = await deps.oauth.fetchIdentity(accessToken);
    } catch (error: unknown) {
      logger.warn(`Dashboard sign-in exchange failed: ${String(error)}`);
      send(res, 502, signInFailedPage(locals(res).nonce, next));
      return;
    }
    let allowed: boolean;
    try {
      allowed = await deps.checkAccess(identity.id);
    } catch (error: unknown) {
      logger.warn(`Dashboard role check failed at sign-in: ${String(error)}`);
      fail(res, 503);
      return;
    }
    // Refused with the same page as no role: a refusal never reveals a ban.
    let banned = false;
    try {
      banned = allowed && (await deps.isBanned(identity.id));
    } catch (error: unknown) {
      logger.warn(
        `Dashboard ban check failed at sign-in: ${error instanceof Error ? error.name : 'Error'}`,
      );
      fail(res, 503);
      return;
    }
    if (!allowed || banned) {
      // Once per user per hour, so a non-member cannot flood the channel.
      if (refusedAuditLimiter.take(identity.id)) {
        audit({
          title: 'Dashboard sign-in refused',
          description: banned
            ? `<@${identity.id}> tried to sign in to the staff dashboard (banned).`
            : `<@${identity.id}> tried to sign in without a dashboard role.`,
        });
      }
      send(res, 403, notStaffPage(locals(res).nonce, next));
      return;
    }
    const { sid } = await (
      await sessions()
    ).create({
      userId: identity.id,
      username: identity.username,
      staffRoles: await badgeRoles(identity.id),
    });
    // The browser keeps the cookie, across restarts, until the absolute
    // cap; the Redis key's TTL enforces the 7-day idle limit.
    res.append(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE, signSessionId(sid, deps.sessionSecret), {
        path: SESSION_COOKIE_PATH,
        maxAgeSec: SESSION_MAX_SEC,
      }),
    );
    audit({
      title: 'Dashboard sign-in',
      description: `<@${identity.id}> signed in to the staff dashboard.`,
    });
    res.redirect(302, next ?? DASHBOARD_BASE);
  }) as RequestHandler);

  // ---- The gate: a live session whose role check is current. ----

  /**
   * One role and ban re-check per member at a time. A page with many lazy
   * thumbnails reaches the 10-minute mark with many requests at once; they
   * all await the same answers. On a lost role or a ban the revocation (every
   * session of the member) and the audit post happen once, inside the shared
   * check. Cleared when it settles, so the next stale request checks again.
   */
  type RoleOutcome =
    | {
        allowed: true;
        staffRoles?: StaffRole[];
        /** False: the ban list could not be read. */
        banChecked: boolean;
      }
    | 'denied'
    | 'unreachable';
  const roleChecks = new Map<string, Promise<RoleOutcome>>();
  const recheckRole = (userId: string) => {
    const inFlight = roleChecks.get(userId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const check = (async (): Promise<RoleOutcome> => {
      const [access, ban] = await Promise.allSettled([
        deps.checkAccess(userId),
        deps.isBanned(userId),
      ]);
      if (ban.status === 'rejected') {
        logger.warn(
          `Dashboard ban re-check failed: ${ban.reason instanceof Error ? ban.reason.name : 'Error'}`,
        );
      }
      // Known to be banned: that ends it, whatever Discord says.
      const banned = ban.status === 'fulfilled' && ban.value;
      if (!banned && access.status === 'rejected') {
        // Fail closed, but keep the session: Discord being down is not the
        // member losing their role.
        logger.warn(`Dashboard role re-check failed: ${String(access.reason)}`);
        return 'unreachable';
      }
      if (!banned && access.status === 'fulfilled' && access.value) {
        // An unreadable ban list shuts nobody out who is already in: that
        // would close the dashboard to the whole team.
        return {
          allowed: true,
          staffRoles: await badgeRoles(userId),
          banChecked: ban.status === 'fulfilled',
        };
      }
      checkedDespiteFailedWrite.delete(userId);
      // Every browser this member signed in from, not just this one. A
      // failed write must not turn a lost role into a 500: this request
      // still gets 403, and each other browser re-checks and is refused on
      // its own.
      try {
        await (await sessions()).revokeUser(userId);
      } catch (error: unknown) {
        logger.warn(
          `Dashboard revocation after a refused re-check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
      audit({
        title: 'Dashboard session ended',
        description: banned
          ? `<@${userId}> may no longer use the staff dashboard (banned).`
          : `<@${userId}> no longer holds a dashboard role.`,
      });
      return 'denied';
    })().finally(() => {
      roleChecks.delete(userId);
    });
    roleChecks.set(userId, check);
    return check;
  };

  const dashboardSessionGate = async function dashboardSessionGate(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    // The page they were going to, when it is plainly one of ours. A sent
    // form's address is not a page to come back to.
    const goingTo =
      req.method === 'GET' || req.method === 'HEAD'
        ? dashboardReturnPath(req.originalUrl)
        : undefined;
    // Clears the cookie only when it verified, so a forged cookie or a
    // wrong-case URL (whose request carries no cookie) cannot log anyone out.
    const signedOut = (clear: boolean) => {
      if (clear) {
        res.append(
          'Set-Cookie',
          clearCookie(SESSION_COOKIE, SESSION_COOKIE_PATH),
        );
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.redirect(302, withDashboardReturn('/dashboard/login', goingTo));
      } else {
        fail(res, 403);
      }
    };
    const { sid, session, stale } = await readSession(req);
    if (!session) {
      signedOut(stale);
      return;
    }
    let current = session;
    // readSession has already read expiry and revocation from Redis.
    if (
      now() - session.roleCheckedAt >= ROLE_RECHECK_MS &&
      !checkedRecentlyDespiteFailedWrite(session.userId)
    ) {
      const outcome = await recheckRole(session.userId);
      if (outcome === 'unreachable') {
        fail(res, 503);
        return;
      }
      const store = await sessions();
      if (outcome === 'denied') {
        // A lost role or a ban. recheckRole already revoked every session of
        // this member and audited it once; this request ends its own. The
        // answer is 403 even if Redis cannot delete it.
        try {
          await store.destroy(sid);
        } catch (error: unknown) {
          logger.warn(
            `Dashboard session delete after a refused re-check failed: ${error instanceof Error ? error.name : 'Error'}`,
          );
        }
        res.append(
          'Set-Cookie',
          clearCookie(SESSION_COOKIE, SESSION_COOKIE_PATH),
        );
        send(res, 403, notStaffPage(locals(res).nonce, goingTo));
        return;
      }
      const { staffRoles, banChecked } = outcome;
      current = { ...session, staffRoles };
      // Also slides the 7-day idle window. The role check just passed, so
      // a failed write is no reason to refuse this request: the session
      // keeps its current expiry, and since roleCheckedAt was not written
      // the role is re-checked live, at most once per
      // FAILED_WRITE_RECHECK_MS per member, until a write succeeds.
      // The same without a write when the ban list could not be read: the
      // re-check stays due, so a ban is noticed soon after it can be.
      let kept = true;
      if (!banChecked) {
        rememberCheckDespiteFailedWrite(session.userId);
      } else {
        try {
          kept = await store.markRoleChecked(sid, session, { staffRoles });
          checkedDespiteFailedWrite.delete(session.userId);
        } catch (error: unknown) {
          rememberCheckDespiteFailedWrite(session.userId);
          const errorClass = error instanceof Error ? error.name : 'Error';
          logger.warn(
            `Dashboard session extension failed: ${errorClass}; roles are re-checked live until a write succeeds`,
          );
        }
      }
      if (!kept) {
        signedOut(true);
        return;
      }
    }
    locals(res).session = current;
    locals(res).sid = sid;
    // For the nav only, and asked only for a session that says leadership.
    // enabled() never rejects; a flag that cannot be read hides the item.
    const leader = current.staffRoles?.includes('leadership') === true;
    const navOn = Promise.all(
      [deps.hostingPathOn, deps.photoChecksOn, deps.banWatchOn].map(
        async (on) =>
          leader && on !== undefined && (await on().catch(() => false)),
      ),
    );
    // The menu's counts, at the same time. Without them it says so.
    const menuCounts =
      deps.menuCounts !== undefined && showsMenuCounts(req)
        ? deps.menuCounts.all().catch(() => UNKNOWN_COUNTS)
        : deps.menuCounts && UNKNOWN_COUNTS;
    const [newHostsNav, photoChecksNav, newMembersNav] = await navOn;
    locals(res).newHostsNav = newHostsNav;
    locals(res).photoChecksNav = photoChecksNav;
    locals(res).newMembersNav = newMembersNav;
    locals(res).menuCounts = await menuCounts;
    next();
  };

  // ---- Everything behind the gate lives on this one router. ----

  const protectedRouter = express.Router({ caseSensitive: true });

  /**
   * Every method except GET and HEAD (OPTIONS too, since a hook route could
   * act on it): per-user rate limit, then a
   * same-origin request (Origin, when sent, must be ours; Sec-Fetch-Site
   * must not be cross-site), then the session's CSRF token from the form
   * body or the X-CSRF-Token header. Each check stands alone: a matching
   * Origin never excuses a missing token.
   */
  protectedRouter.use(function dashboardUnsafeMethodGuard(req, res, next) {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const { session } = locals(res);
    if (!actionLimiter.take(session.userId)) {
      res.set(
        'Retry-After',
        String(actionLimiter.retryAfterSec(session.userId)),
      );
      fail(res, 429);
      return;
    }
    const origin = req.headers.origin;
    const body = req.body as Record<string, unknown> | undefined;
    const token =
      typeof body?._csrf === 'string'
        ? body._csrf
        : req.headers['x-csrf-token'];
    if (
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (origin !== undefined && !postOrigins.has(origin)) ||
      typeof token !== 'string' ||
      !safeEqual(token, session.csrfToken)
    ) {
      fail(res, 403);
      return;
    }
    // The form's work is done when its answer goes out. The counts are
    // dropped just before that, so the next page cannot show an old one.
    const { menuCounts } = deps;
    if (menuCounts !== undefined) {
      const end = res.end.bind(res) as (...args: unknown[]) => Response;
      res.end = ((...args: unknown[]) => {
        menuCounts.changed();
        return end(...args);
      }) as typeof res.end;
    }
    next();
  });

  protectedRouter.get('/', (async (req, res) => {
    const { session, nonce } = locals(res);
    let reports: HomeReports | undefined;
    try {
      reports = deps.homeReports
        ? await deps.homeReports({
            userId: session.userId,
            username: session.username,
            csrfToken: session.csrfToken,
            staffRoles: session.staffRoles,
          })
        : undefined;
    } catch (error) {
      logger.warn(
        `Dashboard home reports failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      // The cards are extra: the welcome card still renders without them.
      reports = undefined;
    }
    send(res, 200, homePage(dashboardLocals(res).pageUser, nonce, reports));
  }) as RequestHandler);

  protectedRouter.get(DASHBOARD_PATHS.settings, (async (req, res) => {
    const { session, nonce } = locals(res);
    let cards: SafeHtml | undefined;
    try {
      cards = deps.settingsCards
        ? await deps.settingsCards({
            csrfToken: session.csrfToken,
            backfillNotice: (req.query as Record<string, unknown>).backfill,
          })
        : undefined;
    } catch (error) {
      logger.warn(
        `Dashboard settings cards failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      // The cards are extra: the organizer login card still renders.
      cards = undefined;
    }
    send(
      res,
      200,
      settingsPage(
        dashboardLocals(res).pageUser,
        nonce,
        await organizerStatus(deps),
        cards,
      ),
    );
  }) as RequestHandler);

  protectedRouter.post('/logout', (async (_req, res) => {
    // Clear the cookie first, so the browser forgets it even if the store
    // call below fails.
    res.append('Set-Cookie', clearCookie(SESSION_COOKIE, SESSION_COOKIE_PATH));
    try {
      await (await sessions()).destroy(locals(res).sid);
    } catch (error: unknown) {
      if (!(error instanceof CacheTimeoutError)) {
        throw error;
      }
      // The browser forgot the cookie, but the server may still hold the
      // session: say so, rather than the generic access-check text.
      logger.warn('Dashboard logout cache timed out');
      send(res, 503, logoutUnconfirmedPage(locals(res).nonce));
      return;
    }
    res.redirect(303, '/dashboard/login');
  }) as RequestHandler);

  deps.protectedRoutes?.(protectedRouter);

  // Named so the access matrix can tell it from a use() layer a hook added.
  protectedRouter.use(function dashboardNotFound(_req, res) {
    fail(res, 404);
  });

  router.use(dashboardSessionGate as RequestHandler, protectedRouter);

  router.use(function dashboardErrorHandler(error, _req, res, _next) {
    if (res.headersSent) {
      // A response already under way (e.g. image bytes): no second status
      // line. The client sees a truncated response.
      logger.error(
        `Dashboard error after the response started: ${String(error)}`,
      );
      res.destroy();
      return;
    }
    // Redis did not answer within the dashboard's deadline (timedCache):
    // the same "try again in a minute" page as a Discord outage.
    if (error instanceof CacheTimeoutError) {
      logger.warn('Dashboard cache timed out');
      fail(res, 503);
      return;
    }
    const { status, statusCode } = (error ?? {}) as {
      status?: unknown;
      statusCode?: unknown;
    };
    const code = typeof status === 'number' ? status : statusCode;
    // Body-parser rejections (oversized or malformed bodies) are the
    // client's fault, not ours.
    if (typeof code === 'number' && code >= 400 && code < 500) {
      logger.warn(`Dashboard request rejected: ${code}`);
      fail(res, 400);
      return;
    }
    logger.error(`Dashboard route error: ${String(error)}`);
    fail(res, 500);
  } as ErrorRequestHandler);

  return router;
}
