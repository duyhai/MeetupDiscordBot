import crypto from 'crypto';
import express, {
  ErrorRequestHandler,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from 'express';
import { generateCodeVerifier, generateState } from 'arctic';
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import { Logger } from 'tslog';
import type { CheckinAsked } from '../../lib/checkin/entry.js';
import { REQUEST_ID_ONLY } from '../../lib/hosts/requestPost.js';
import {
  REQUEST_LINK_PATH,
  hostRequestTarget,
  queueRequestTarget,
} from '../requestLink.js';

import { GUEST_HOST_BLACKLIST } from '../../constants.js';
import { KeyValueCache } from '../../lib/cache/base.js';
import type {
  HostIdentity,
  HostResolution,
  HostResolveDeps,
} from '../../lib/hosts/eligibility.js';
import { Tokens } from '../../lib/client/discord/types.js';
import { LogEntry } from '../../lib/helpers/discordLogger.js';
import { MeetupTokenOwner } from '../../lib/helpers/meetupTokens.js';
import { DuplicateMeetupAccountError } from '../../lib/helpers/memberLink.js';
import { NonMemberError } from '../../lib/helpers/onboardUser.js';
import { VerificationSummary } from '../../lib/helpers/verificationSummary.js';
import { WebLinkStore, linkDiscordFromWeb } from '../../lib/hosts/webLink.js';
import { MEETUP_PHOTO_HOST } from '../../lib/helpers/meetupPhotoUrl.js';
import {
  clearCookie,
  parseCookieValues,
  parseCookies,
  serializeCookie,
} from '../cookies.js';
import {
  DashboardOAuth,
  baseSecurityHeaders,
  httpsRedirectTarget,
} from '../dashboardRouter.js';
import { html, localUrl, safeHref } from '../html.js';
import type { LinkMeetupResult } from '../../lib/hosts/linkMeetup.js';
import {
  CLEAR_PRELOADS,
  clearPreloadsOnPost,
  refuseOtherPreloads,
} from '../navPolish.js';
import { openOAuthCookie, sealOAuthCookie } from '../oauthCookie.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import {
  ROLE_RECHECK_MS,
  SESSION_MAX_SEC,
  SessionStore,
  safeEqual,
  signSessionId,
  verifySignedSessionId,
} from '../session.js';
import { CacheTimeoutError } from '../timedCache.js';
import { attendeeLandingPage } from './attendeePage.js';
import { atPersonRow, isCheckinPage } from './checkinReturn.js';
import {
  HostErrorStatus,
  PAYMENT_DETAILS_PAGE,
  PAY_LINK_REFUSED_MESSAGE,
  hostErrorPage,
  hostLayout,
  hostLoginPage,
  requestChooserPage,
  hostLogoutUnconfirmedPage,
} from './hostLayout.js';
import {
  HOST_BASE,
  HOST_OAUTH_DOMAIN,
  HOST_SESSION_COOKIE,
  HOST_SESSION_OPTIONS,
  HOST_SID_DOMAIN,
  HostSession,
} from './hostSession.js';
import type { LeaderCheck, MeetupProof } from './leaderSignIn.js';
import {
  HOST_LEADER_COOKIE,
  LEADER_ONLY_MESSAGE,
  checkLeader,
  isLeaderState,
  leaderStepPage,
  newLeaderState,
  openMeetupProof,
  sealMeetupProof,
} from './leaderSignIn.js';
import {
  hostLinkedPage,
  hostNotLinkedPage,
  linkDiscordPage,
  linkMeetupPage,
  linkedSignInPage,
} from './linkPages.js';
import {
  HOST_LINK_COOKIE,
  linkProofCookie,
  openLinkProof,
} from './linkProof.js';
import { isHostState, newHostState } from './meetupSignIn.js';
import { PAY_RECHECK_PAGE, recheckTarget } from './payRecheck.js';
import {
  HOST_NEXT_COOKIE,
  NEXT_MAX_AGE_SEC,
  isMoneyAddress,
  isPayPath,
  openNext,
  safeReturnPath,
  sealNext,
} from './returnTo.js';
import {
  ServerJoinResult,
  VERIFY_MARK,
  VerifyResult,
  joinFlags,
  joinOf,
  verifyResultPage,
} from './verifyPage.js';

const logger = new Logger({ name: 'hostDashboard' });

/** One cookie per provider, so neither callback can consume the other's. */
export const HOST_DISCORD_OAUTH_COOKIE = 'host_oauth_discord';
export const HOST_MEETUP_OAUTH_COOKIE = 'host_oauth_meetup';
const OAUTH_COOKIE_PATH = '/host/auth';
const OAUTH_TTL_SEC = 10 * 60;
/** The Meetup flow has no PKCE verifier; the sealed cookie needs a non-empty one. */
const MEETUP_NO_VERIFIER = 'meetup';
const MAX_SESSION_COOKIES = 3;
const MAX_SESSION_COOKIE_CANDIDATES = 20;
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const DISCORD_ID = /^[0-9]{17,20}$/;
/**
 * A Discord sign-in started by "Link Discord": the same
 * redirect URI and cookie as a sign-in, told apart by this prefix (a
 * sign-in state is base64url, so it never has a dot). It ends with a tag of
 * the session that started it, so a callback reaching a different session
 * (someone else signed in on that browser meanwhile) links nothing.
 */
const LINK_STATE = /^link\.[A-Za-z0-9_-]{16,128}\.([A-Za-z0-9_-]{22})$/;

/** Every `?link=` code the home page can show; fixed texts only. */
export const HOST_LINK_RESULTS = [
  'linked',
  'already',
  'cancelled',
  'meetup-taken',
  'discord-taken',
  'error',
] as const;
export type HostLinkResult = (typeof HOST_LINK_RESULTS)[number];

/**
 * Inside the gate, what a member (linked, never hosted) may reach: home,
 * Wrapped, the hosting path (404 without its flag), the Verify refresh the home page offers (a Meetup sign-in's
 * "Refresh roles and badges": /link/discord re-resolves them, and
 * /verify/finish is its retry), and sign-out. Every other path is a
 * host's and answers 403.
 */
export const MEMBER_PATHS: readonly string[] = [
  '/',
  '/path',
  '/path/cohost',
  '/path/cohost/volunteer',
  '/path/cohost/request',
  '/path/cohost/withdraw',
  '/path/cohost/comment',
  '/path/cohost/step-down',
  '/path/feedback',
  '/path/guide',
  '/path/quiz',
  '/path/quiz/results',
  '/wrapped',
  '/checkin-reminders',
  '/link/discord',
  '/verify/finish',
  '/logout',
  // "I've paid" and taking it back, on a pay page (event fees).
  '/pay/said',
  '/pay/unsay',
  // Where the pay page sends a leadership session to have its role
  // re-checked. It redirects back to a pay page, or, when the role check
  // is down, answers with that pay page in place (payRecheck.ts).
  '/recheck',
];

/**
 * Where a member may still have payment details saved, from when they were
 * a host here (paymentDetails.ts). Those pages open for them only then, and
 * answer any other member with refuseMember. Not in MEMBER_PATHS: a sign-in
 * never lands a member there.
 */
const OWN_DETAILS_PATHS: readonly string[] = [
  PAYMENT_DETAILS_PAGE,
  `${PAYMENT_DETAILS_PAGE}/delete`,
].map((page) => page.slice(HOST_BASE.length));

/** A form or address field that asks for a copy, in any spelling a parser may hand over. */
const COPY_FIELD = /^copy(\[\])?$/i;

/** Their own request's page: the id as the request store writes it. */
const OWN_REQUEST = /^\/requests\/[1-9][0-9]{0,17}$/;

/**
 * The only requests a member who has done the hosting path's first three
 * steps may make beyond MEMBER_PATHS: the event request form (read and
 * send, a new event only: copying is a host's) and the page of a request
 * (which shows nobody's but their own). Everything else stays a host's.
 */
function firstRequestRoute(req: express.Request): boolean {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  if (req.path === '/create') {
    const body = req.body as Record<string, unknown> | undefined;
    // No copy, wherever and however it is written.
    const names = [...Object.keys(req.query), ...Object.keys(body ?? {})];
    return (
      (method === 'GET' || method === 'POST') &&
      !names.some((name) => COPY_FIELD.test(name))
    );
  }
  return method === 'GET' && OWN_REQUEST.test(req.path);
}

/**
 * A member may be sent back to the request form or a request's page after
 * signing in. Only where to land: the gate still decides when they arrive.
 */
const firstRequestPath = (path: string): boolean =>
  path === '/create' || OWN_REQUEST.test(path);

/**
 * The check-in routes (checkinKit.ts), as the gates see them. With the
 * check-in flag on for them, a member session may reach these and nothing
 * else of a host's: the event may be the first one they host or co-host,
 * and leadership can open any check-in, having hosted or not. The gate is
 * not the permission: the routes ask the event who hosts it, or Discord
 * who is leadership, and answer any other member with refuseMember.
 */
const CHECKIN_ROUTE =
  /^\/events\/[1-9][0-9]{0,19}\/checkin(\/(mark|note|finish|forgive|photo\/[1-9][0-9]{0,19}))?$/;
/** The check-in page itself, the only one of them to come back to. */
const CHECKIN_PAGE = /^\/events\/[1-9][0-9]{0,19}\/checkin$/;
/** Marking one person at one event: the event id is the first group. */
const CHECKIN_MARK = /^\/events\/([1-9][0-9]{0,19})\/checkin\/mark$/;
/**
 * Marks one person may send for one event in a minute. A host at the door
 * of a 60-person event marks everyone within a minute or two, and corrects
 * some, so the general action limit (30) would refuse them halfway.
 */
export const CHECKIN_MARKS_PER_MINUTE = 240;

/** A press on a fee's paid list (feeRoutes.ts). */
const FEE_PRESS_PATH = '/fee/paid/tick';
/**
 * Presses on paid lists one host may send in a minute, and views of them:
 * without scripts each press is followed by one. A host settling a long
 * list after the event passes the general action limit (30).
 */
export const FEE_PRESSES_PER_MINUTE = 120;

/** PAY_RECHECK_PAGE, as the gate sees it. */
const RECHECK_PATH = PAY_RECHECK_PAGE.slice(HOST_BASE.length);

/** The pay page's two POSTs, which carry the page's slug in their body. */
const PAY_ACTION_PATHS: readonly string[] = ['/pay/said', '/pay/unsay'];

/**
 * How long an open session goes on after a ban is recorded on one of its
 * accounts, at most. The ban list is asked this often per signed-in person,
 * not on every request: a page with many pictures costs one read.
 */
export const BAN_CHECK_MS = 60_000;

/** The ban list could not be read: answer "try again", and keep the session. */
class BanListUnreadableError extends Error {}

/** How long an attendee admission that could not answer is not asked again. */
export const ADMISSION_BACKOFF_MS = 5_000;

/**
 * Inside the gate, all an attendee (a plain Meetup member who signed in
 * from a pay link) may reach: the landing page, sign-out, and the two
 * buttons of a pay page. Exact matches only. Home redirects to the landing
 * page; every other path is a host's or a member's and answers 403. The pay
 * page itself is outside the gate (HostRouterDeps.publicPages).
 */
export const ATTENDEE_ROUTES: ReadonlyArray<{
  method: 'GET' | 'POST';
  path: string;
}> = [
  { method: 'GET', path: '/attendee' },
  { method: 'POST', path: '/logout' },
  { method: 'POST', path: '/pay/said' },
  { method: 'POST', path: '/pay/unsay' },
];
/** The same, as paths. A path is theirs by its one method only. */
export const ATTENDEE_PATHS: readonly string[] = ATTENDEE_ROUTES.map(
  (route) => route.path,
);

/**
 * Where a new session goes: the place the sign-in was started for, when
 * that role can open it, and otherwise its own front page. A member sent
 * to a host page would meet a 403 straight after signing in. `checkin`: the
 * check-in flag is on for them, so a check-in page can be a member's too.
 */
export function landingFor(
  role: HostSession['role'],
  next: string | undefined,
  checkin = false,
): string {
  const home = role === 'attendee' ? `${HOST_BASE}/attendee` : HOST_BASE;
  if (next === undefined) {
    return home;
  }
  if (role === 'host') {
    return checkin ? atPersonRow(next) : next;
  }
  if (role === 'leader') {
    return isCheckinPage(next) ? atPersonRow(next) : home;
  }
  // The owner's words: "when we are coming from a payment link, then we
  // should automatically forward to the payment link after signing in".
  // The pay page is outside the gate and does its own checks, so every
  // role may be sent there.
  if (isPayPath(next)) {
    return next;
  }
  const [address, query = ''] = next.split('?');
  const path = address.slice(HOST_BASE.length) || '/';
  const own = role === 'member' ? MEMBER_PATHS : ATTENDEE_PATHS;
  if (own.includes(path)) {
    return next;
  }
  // Someone hosting for the first time. The page still asks who hosts.
  if (role === 'member' && checkin && CHECKIN_PAGE.test(path)) {
    return atPersonRow(next);
  }
  // A member's first request: the form or a request's page. Never with a
  // copy, which the gate always refuses.
  const copies = [...new URLSearchParams(query).keys()].some((name) =>
    COPY_FIELD.test(name),
  );
  return role === 'member' && firstRequestPath(path) && !copies ? next : home;
}

/**
 * Whether a Meetup member the host dashboard refuses may hold an attendee
 * session, having signed in from this pay path. The router's whole
 * knowledge of who may be an attendee: flags, fees and whichever RSVP
 * source backs them (Meetup today, our own site later) sit behind it.
 * Asked at sign-in, and again at every 10-minute re-check, so a "no" (the
 * flag turned off, a name taken off a list) ends the session. Rejecting
 * means it cannot tell: nobody is admitted at sign-in, and a session
 * already held waits (503) rather than ends.
 */
export type AttendeeAdmission = (
  meetupMemberId: string,
  payPath: string,
) => Promise<boolean>;

export interface HostMeetupOAuth {
  buildAuthUrl(state: string): string;
  /**
   * The member's token set (access and refresh). The access token reads
   * who they are; the set is kept in the member token store, for the
   * Verify steps only (see meetupTokens).
   */
  exchangeCode(code: string): Promise<Tokens>;
  fetchSelf(accessToken: string): Promise<{ id: string; name: string }>;
}

export interface HostRouterDeps {
  /**
   * Whether a member (linked, not a host yet) may open the event request
   * page: the hosting path's steps 1 to 3, read on every request. Never
   * rejects. Absent: closed.
   */
  firstRequest?: (
    session: HostSession,
  ) => Promise<'off' | 'closed' | 'unavailable' | 'open'>;
  /** Sessions only: nothing writes here before a host has authenticated. */
  cache: () => Promise<KeyValueCache>;
  /** Throws when Discord, Postgres or Meetup cannot answer. */
  resolve: (who: HostIdentity) => Promise<HostResolution>;
  /** The same ban look-up `resolve` makes, for sessions already open. */
  isBanned: HostResolveDeps['isBanned'];
  /** The staff dashboard's Discord OAuth, on the host redirect URI. */
  discord: DashboardOAuth;
  meetup: HostMeetupOAuth;
  sessionSecret: string;
  /** Where plain HTTP is sent, and an Origin a POST may carry. */
  origin: string;
  /** Other Origins a POST may carry (the herokuapp address). */
  allowedOrigins?: readonly string[];
  requireHttps?: boolean;
  audit: (entry: LogEntry) => Promise<unknown>;
  /**
   * Attendee sessions for refused Meetup members who sign in from a pay
   * link. Absent: never, and every refusal is as it always was.
   */
  attendees?: AttendeeAdmission;
  /** #meetup-bot-alerts, plain (no mentions); falls back to `audit`. */
  alert?: (entry: LogEntry) => Promise<unknown>;
  /**
   * The member links, for "Link Discord". Without it the
   * link routes answer 404. Rejects when Postgres cannot answer.
   */
  members?: () => Promise<WebLinkStore>;
  /**
   * "Link Discord"'s authorize URL: identify plus guilds.join, so the
   * member can be added to our server. Falls back to discord.buildLoginUrl.
   */
  discordVerifyUrl?: (state: string, codeVerifier: string) => string;
  /**
   * Adds the member to our server with their own OAuth access token when
   * they are not in it. Throws when Discord cannot answer or refuses.
   */
  joinServer?: (
    discordUserId: string,
    accessToken: string,
  ) => Promise<{ joined: boolean; pending: boolean }>;
  /**
   * Whether the Discord account is in our server, asked with the bot. A
   * refresh for a member needs no Discord sign-in. Throws when Discord
   * cannot answer. Without it every refresh goes through Discord.
   */
  isServerMember?: (discordUserId: string) => Promise<boolean>;
  /** The Discord username for an id, asked with the bot; undefined if unknown. */
  discordUsername?: (discordUserId: string) => Promise<string | undefined>;
  /**
   * The Verify button's steps (link, nickname, lounge, roles, badges) for
   * this Discord account, with the member's fresh Meetup access token, used
   * once. Throws NonMemberError, DuplicateMeetupAccountError, or anything
   * Discord or Meetup throws. Without it the link ends at the home page.
   */
  runVerify?: (
    meetupAccessToken: string,
    discordUserId: string,
  ) => Promise<VerificationSummary>;
  /**
   * The bot's member Meetup token store (30-day sliding TTL, silent
   * refresh): a host Meetup sign-in keeps its set here, so "Link
   * Discord" can run without a second Meetup step. Owners as in
   * meetupTokens: a Discord id, or { meetup } before a Discord link.
   */
  meetupTokens?: {
    keep: (owner: MeetupTokenOwner, tokens: Tokens) => Promise<void>;
    usable: (owner: MeetupTokenOwner) => Promise<Tokens | undefined>;
    move: (from: MeetupTokenOwner, to: MeetupTokenOwner) => Promise<void>;
    forget: (owner: MeetupTokenOwner) => Promise<void>;
  };
  now?: () => number;
  loginLimiter?: FixedWindowLimiter; // default 10 per minute per IP, each step its own
  linkLimiter?: FixedWindowLimiter; // default 5 finished links per hour per Discord account
  /**
   * Links a Discord account this browser has proven to the Meetup account
   * behind `code`, and runs the Verify steps (linkMeetup.ts).
   */
  linkMeetup: (input: {
    discordUserId: string;
    code: string;
  }) => Promise<LinkMeetupResult>;
  actionLimiter?: FixedWindowLimiter; // default 30 per minute per host
  /**
   * Host check-in, as the gates need to know it: whether its flag is on
   * for this session. Absent, false or failing is "off", and then nothing
   * here treats a check-in path differently from any other, but for one
   * case: a mark from leadership who never hosted, while this rejects, is
   * told to try again (503) so a phone does not take it for refused.
   */
  checkin?: (session: HostSession) => Promise<boolean>;
  /**
   * The live Leadership Team check, by Discord user id; no for someone not
   * in our server, and rejects when Discord cannot answer. For leadership
   * whose accounts are not linked (leaderSignIn.ts); absent, they are
   * refused as everyone not linked is.
   */
  isLeadership?: (discordUserId: string) => Promise<boolean>;
  /** Marks per minute, per person and event; default CHECKIN_MARKS_PER_MINUTE. */
  checkinMarkLimiter?: FixedWindowLimiter;
  /**
   * Whether event fees are on for this session. Absent, false or failing,
   * a press on a paid list is counted like any other action.
   */
  feePresses?: (session: HostSession) => Promise<boolean>;
  /** Caps "sign-in refused" audit posts; default 1 per hour per person. */
  refusedAuditLimiter?: FixedWindowLimiter;
  /**
   * The Meetup id of a request's host, for the request post's Dashboard
   * button; undefined when there is no such request. Rejects when Postgres
   * cannot answer. Without it every visitor gets the chooser.
   */
  requestHost?: (id: string) => Promise<string | undefined>;
  /**
   * The host pages. Mounted AFTER the session gate and AFTER the
   * unsafe-method guard (rate limit, Origin, Sec-Fetch-Site, CSRF).
   */
  pages?: (router: express.Router) => void;
  /**
   * Pages anyone can open, signed in or not (the pay page). Mounted BEFORE
   * the session gate: no session is required, none is re-checked, and
   * hostLocals throws here. GET only; a page that needs a POST puts it in
   * `pages`, behind the gate and its guard.
   */
  publicPages?: (router: express.Router, tools: HostPublicTools) => void;
}

/** What a public page may ask the router. */
export interface HostPublicTools {
  /**
   * The live session this request carries, if any; none once its person is
   * banned (BAN_CHECK_MS). Not re-checked against the 10-minute rule: a
   * public page decides what to show from its own live reads, never from
   * the session's role alone.
   */
  session: (req: Request) => Promise<HostSession | undefined>;
  /** The CSP nonce of this response. */
  nonce: (res: Response) => string;
  /**
   * Whether the gate re-checked this session's role within its usual ten
   * minutes. When not, a public page must not act on a role that may have
   * been taken away since (leadership, for a flag).
   */
  roleIsCurrent: (session: HostSession) => boolean;
}

interface Locals {
  nonce: string;
  /** When the request reached this router, before anything was read. */
  arrivedAt?: number;
  session?: HostSession;
  sid?: string;
  /** Set by registerPathPages: this person is in the hosting path's audience. */
  showPath?: boolean;
  /** Set by askCheckin: check-in is on for this person. */
  checkinAsked?: CheckinAsked;
  /** Set by askPaymentDetails: the menu shows My payment details. */
  showPaymentDetails?: boolean;
  /**
   * Set by the gate for GET PAY_RECHECK_PAGE alone, when the role re-check
   * could not answer: the session's role is NOT current.
   */
  roleUnchecked?: boolean;
}

const locals = (res: Response) => res.locals as Locals;

/**
 * Ends the session in the browser: the cookie goes, and so does any page the
 * browser preloaded while it was signed in (navPolish), on a GET as on a POST.
 */
function forgetSession(res: Response): void {
  res.append('Set-Cookie', clearCookie(HOST_SESSION_COOKIE, HOST_BASE));
  res.set('Clear-Site-Data', CLEAR_PRELOADS);
}

/** What the gate leaves for a host page; throws outside the gate (fails closed). */
export function hostLocals(res: Response): {
  session: HostSession;
  sid: string;
  nonce: string;
  showPath: boolean;
  showCheckin: boolean;
  showPaymentDetails: boolean;
  /** Undefined where nothing asked (a test of one page alone). */
  checkinAsked: CheckinAsked | undefined;
  roleUnchecked: boolean;
  arrivedAt: number;
} {
  const {
    session,
    sid,
    nonce,
    showPath = false,
    checkinAsked,
    showPaymentDetails = false,
    roleUnchecked = false,
    arrivedAt = Date.now(),
  } = locals(res);
  if (!session || !sid) {
    throw new Error('hostLocals read outside the host session gate');
  }
  return {
    session,
    sid,
    nonce,
    showPath,
    showCheckin: checkinAsked?.on === true,
    showPaymentDetails,
    checkinAsked,
    roleUnchecked,
    arrivedAt,
  };
}

function send(res: Response, status: number, body: string) {
  res.status(status).type('html').send(body);
}

function fail(res: Response, status: HostErrorStatus, message?: string) {
  if (!locals(res).nonce) {
    locals(res).nonce = crypto.randomBytes(16).toString('base64');
  }
  // Never the dumpling on an address about money, whatever is refused there.
  const plain = isMoneyAddress(res.req?.originalUrl ?? '');
  send(res, status, hostErrorPage(status, locals(res).nonce, message, plain));
}

/** What a member gets for any host page: the member gate's own answer. */
export function refuseMember(res: Response): void {
  fail(res, 403);
}

/** The session fields an admitted resolution decides: a member is a regular-tier non-host. */
function roleOf(
  resolution: Exclude<HostResolution, { kind: 'refused' }>,
): Pick<HostSession, 'tier' | 'role' | 'staffRoles'> {
  // Always set, undefined included, so a re-check replaces the old badges:
  // with none when they hold none, or with "unknown" when the read failed.
  const { staffRoles } = resolution;
  return resolution.kind === 'host'
    ? { tier: resolution.tier, role: 'host', staffRoles }
    : { tier: 'regular', role: 'member', staffRoles };
}

/**
 * The host site's CSP options: Meetup's photo host for the calendar's
 * thumbnails, and same-origin fetch for the history list's Older chunks;
 * nothing else. Map pages add the tile host (hostPageKit).
 */
export const HOST_CSP_OPTIONS: Parameters<typeof baseSecurityHeaders>[1] = {
  imgHosts: [MEETUP_PHOTO_HOST],
  connectSelf: true,
};

/** Who a refused sign-in was, for the audit line: ids only, never a name. */
function who(identity: HostIdentity): string {
  return 'discordUserId' in identity
    ? `<@${identity.discordUserId}>`
    : `Meetup member ${identity.meetupMemberId}`;
}

export function createHostRouter(deps: HostRouterDeps): express.Router {
  const now = deps.now ?? Date.now;
  const postOrigins = new Set([deps.origin, ...(deps.allowedOrigins ?? [])]);
  // Each step of the two sign-ins on its own, so several people on one
  // Wi-Fi can sign in, or link (which is both), at the same time.
  const loginLimit = () =>
    limit(deps.loginLimiter ?? new FixedWindowLimiter(10, 60_000), byIp);
  // Finishing a link, per Discord account and not per connection: the
  // browser has proven the account by then.
  const linkLimiter =
    deps.linkLimiter ?? new FixedWindowLimiter(5, 60 * 60 * 1000);
  const actionLimiter =
    deps.actionLimiter ?? new FixedWindowLimiter(30, 60_000);
  const checkinMarkLimiter =
    deps.checkinMarkLimiter ??
    new FixedWindowLimiter(CHECKIN_MARKS_PER_MINUTE, 60_000);
  const feePressLimiter = new FixedWindowLimiter(
    FEE_PRESSES_PER_MINUTE,
    60_000,
  );
  /** deps.feePresses; false when it cannot say. */
  const feePressesOn = async (session: HostSession): Promise<boolean> => {
    try {
      return (await deps.feePresses?.(session)) === true;
    } catch {
      return false;
    }
  };
  /** deps.checkin; "unknown" when it cannot say, which opens nothing. */
  const checkinFlag = async (
    session: HostSession,
  ): Promise<'on' | 'off' | 'unknown'> => {
    try {
      return (await deps.checkin?.(session)) === true ? 'on' : 'off';
    } catch {
      return 'unknown';
    }
  };
  /**
   * Whether check-in is on for leadership, so that someone not linked who
   * asked for a check-in page is offered the Discord step.
   */
  const leadersMayAsk = async (userId = ''): Promise<boolean> =>
    deps.isLeadership !== undefined &&
    (await checkinFlag({
      userId,
      username: '',
      csrfToken: '',
      createdAt: 0,
      roleCheckedAt: 0,
      discordUserId: null,
      tier: 'regular',
      role: 'leader',
      staffRoles: ['leadership'],
      via: 'meetup',
    })) === 'on';
  /**
   * Whether this address is a check-in page while check-in is on. Off, or
   * when that cannot be read, a check-in address is like any other.
   */
  const toOpenCheckin = async (address?: string): Promise<boolean> =>
    address !== undefined && isCheckinPage(address) && (await leadersMayAsk());
  const loginPage = async (res: Response, notice?: string, next?: string) =>
    hostLoginPage(locals(res).nonce, notice, next, await toOpenCheckin(next));
  const refusedAuditLimiter =
    deps.refusedAuditLimiter ?? new FixedWindowLimiter(1, 60 * 60 * 1000);
  // One duplicate-link alert per host and kind an hour: retries add nothing.
  // In-memory per dyno, like refusedAuditLimiter: a few extra alerts at most.
  const linkAlertLimiter = new FixedWindowLimiter(1, 60 * 60 * 1000);
  // One Verify run at a time per host (Meetup id), so a double click on
  // "Finish verification" never grants roles twice. In-memory per dyno.
  // A second request (a double click) waits for the run in flight and shows
  // its result, rather than guessing.
  const verifyInFlight = new Map<string, Promise<VerifyResult>>();
  // "Refresh roles and badges": one per host every 10 minutes (a first link
  // is not limited). In-memory per dyno, like the other limiters.
  const verifyRefreshLimiter = new FixedWindowLimiter(1, 10 * 60 * 1000);
  /** The session tag a link state carries: a keyed hash, never the sid. */
  const sessionTag = (sid: string) =>
    crypto
      .createHmac('sha256', deps.sessionSecret)
      .update(`host-link:${sid}`)
      .digest('base64url')
      .slice(0, 22);
  const sessions = async () =>
    new SessionStore<HostSession>(
      await deps.cache(),
      now,
      HOST_SESSION_OPTIONS,
    );
  const byIp = (req: Request) => req.ip ?? 'unknown';

  // Fire-and-forget: a slow Discord post never holds up a sign-in.
  const audit = (entry: LogEntry) => {
    Promise.resolve()
      .then(() => deps.audit(entry))
      .catch((error: unknown) =>
        logger.warn(`Host dashboard audit post failed: ${String(error)}`),
      );
  };

  const alert = (entry: LogEntry) => {
    Promise.resolve()
      .then(() => (deps.alert ?? deps.audit)(entry))
      .catch((error: unknown) =>
        logger.warn(`Host dashboard alert post failed: ${String(error)}`),
      );
  };

  async function liveSession(sid: string): Promise<HostSession | undefined> {
    const store = await sessions();
    const session = await store.get(sid);
    if (!session) {
      return undefined;
    }
    if (await store.isRevoked(session)) {
      await store.destroy(sid);
      return undefined;
    }
    // Written before roles existed: only hosts were admitted then.
    return { ...session, role: session.role ?? 'host' };
  }

  const banChecks = new Map<string, { at: number; banned: Promise<boolean> }>();
  /**
   * Whether a ban records one of this session's accounts; if so, every
   * session of the person has been ended. Read at most once per
   * BAN_CHECK_MS for the same accounts, and shared by requests that arrive
   * together. An answer is never used for a session made after it, whose
   * sign-in asked for itself, nor is a failed read ever kept. The
   * look-up follows the link they have now, also one made since.
   */
  function endedByBan(session: HostSession): Promise<boolean> {
    const at = now();
    for (const [key, check] of banChecks) {
      if (at - check.at >= BAN_CHECK_MS) {
        banChecks.delete(key);
      }
    }
    const { userId, discordUserId } = session;
    const key = `${userId}:${discordUserId ?? ''}`;
    const known = banChecks.get(key);
    if (known && session.createdAt <= known.at) {
      return known.banned;
    }
    const banned = (async () => {
      let listed: boolean;
      try {
        listed = await deps.isBanned({
          meetupIds: [userId],
          discordIds: discordUserId === null ? [] : [discordUserId],
        });
      } catch (error: unknown) {
        logger.warn(
          `Ban check of an open session failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        throw new BanListUnreadableError();
      }
      if (listed) {
        await endSessions(userId, 'banned');
      }
      return listed;
    })();
    const check = { at, banned };
    banChecks.set(key, check);
    banned.catch(() => {
      if (banChecks.get(key) === check) {
        banChecks.delete(key);
      }
    });
    return banned;
  }

  /**
   * As the staff dashboard's readSession, on host_sid and the host MAC
   * domain, and never the session of someone banned: every way a session is
   * used, inside the gate or outside it, reads it here. Signing out is let
   * through unasked, since it can only end the session.
   */
  async function readSession(req: Request): Promise<
    | {
        sid: string;
        session: HostSession;
        stale?: undefined;
        banned?: undefined;
      }
    | {
        sid?: undefined;
        session?: undefined;
        stale: boolean;
        banned: boolean;
      }
  > {
    let stale = false;
    let banned = false;
    const signingOut = req.method === 'POST' && req.path === '/logout';
    const verified = [
      ...new Set(parseCookieValues(req.headers.cookie, HOST_SESSION_COOKIE)),
    ]
      .slice(0, MAX_SESSION_COOKIE_CANDIDATES)
      .map((signed) =>
        verifySignedSessionId(signed, deps.sessionSecret, HOST_SID_DOMAIN),
      )
      .filter((sid): sid is string => Boolean(sid))
      .slice(0, MAX_SESSION_COOKIES);
    for (const sid of verified) {
      // eslint-disable-next-line no-await-in-loop
      const session = await liveSession(sid);
      // eslint-disable-next-line no-await-in-loop
      if (session && (signingOut || !(await endedByBan(session)))) {
        return { sid, session };
      }
      banned ||= session !== undefined;
      stale = true;
    }
    return { stale, banned };
  }

  function limit(
    limiter: FixedWindowLimiter,
    keyOf: (req: Request) => string,
  ): RequestHandler {
    return (req, res, next) => {
      const key = keyOf(req);
      if (limiter.take(key)) {
        next();
        return;
      }
      res.set('Retry-After', String(limiter.retryAfterSec(key)));
      fail(res, 429);
    };
  }

  function sealedStart(
    res: Response,
    cookie: string,
    state: string,
    verifier: string,
  ) {
    const sealed = sealOAuthCookie(
      { state, verifier, expiresAt: now() + OAUTH_TTL_SEC * 1000 },
      deps.sessionSecret,
      HOST_OAUTH_DOMAIN,
    );
    res.append(
      'Set-Cookie',
      serializeCookie(cookie, sealed, {
        path: OAUTH_COOKIE_PATH,
        maxAgeSec: OAUTH_TTL_SEC,
      }),
    );
  }

  /**
   * The verifier of the browser that started this sign-in, or undefined.
   * The cookie is cleared on every callback, so each is good for one try.
   */
  function boundStart(
    req: Request,
    res: Response,
    cookie: string,
  ): { state: string; verifier: string } | undefined {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const sealed = parseCookies(req.headers.cookie).get(cookie) ?? '';
    res.append('Set-Cookie', clearCookie(cookie, OAUTH_COOKIE_PATH));
    const bound = openOAuthCookie(
      sealed,
      deps.sessionSecret,
      now(),
      HOST_OAUTH_DOMAIN,
    );
    if (!state || !bound || !safeEqual(state, bound.state)) {
      return undefined;
    }
    return { state, verifier: bound.verifier };
  }

  /**
   * Remembers where this sign-in should end, when the start names a place
   * safeReturnPath accepts: in its own cookie, sealed with this sign-in's
   * state. Anything else is dropped without a word.
   */
  function rememberNext(req: Request, res: Response, state: string) {
    const next = safeReturnPath(req.query.next);
    if (next === undefined) {
      return;
    }
    res.append(
      'Set-Cookie',
      serializeCookie(
        HOST_NEXT_COOKIE,
        sealNext(next, state, deps.sessionSecret),
        { path: OAUTH_COOKIE_PATH, maxAgeSec: NEXT_MAX_AGE_SEC },
      ),
    );
  }

  /**
   * The place the sign-in carrying `state` was started for, or undefined.
   * Read from the sealed cookie only (never the callback's query), and the
   * cookie is cleared whatever it held, so it is good for one try.
   */
  function takeNext(
    req: Request,
    res: Response,
    state: string,
  ): string | undefined {
    const sealed = parseCookies(req.headers.cookie).get(HOST_NEXT_COOKIE);
    if (sealed === undefined) {
      return undefined;
    }
    res.append('Set-Cookie', clearCookie(HOST_NEXT_COOKIE, OAUTH_COOKIE_PATH));
    return openNext(sealed, state, deps.sessionSecret);
  }

  function setSessionCookie(res: Response, sid: string) {
    res.append(
      'Set-Cookie',
      serializeCookie(
        HOST_SESSION_COOKIE,
        signSessionId(sid, deps.sessionSecret, HOST_SID_DOMAIN),
        { path: HOST_BASE, maxAgeSec: SESSION_MAX_SEC },
      ),
    );
  }

  /** deps.attendees, failing closed: absent, false or an outage is "no". */
  async function admitsAttendee(
    meetupMemberId: string,
    payPath: string,
  ): Promise<boolean> {
    if (
      !deps.attendees ||
      !HOST_SESSION_OPTIONS.userIdPattern.test(meetupMemberId)
    ) {
      return false;
    }
    try {
      return (await deps.attendees(meetupMemberId, payPath)) === true;
    } catch (error: unknown) {
      logger.warn(
        `Attendee admission check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return false;
    }
  }

  /** The bot must know who they are to link them: no page without a real id. */
  function sendLinkMeetupPage(
    res: Response,
    discord: { id: string; name: string },
    next: string | undefined,
  ) {
    const state = newHostState();
    // Only Meetup's authorize endpoint passes safeHref; anything else is a
    // wiring fault, refused rather than linked.
    const href = safeHref(deps.meetup.buildAuthUrl(state));
    if (!href || !DISCORD_ID.test(discord.id)) {
      logger.error('Host link page could not be made');
      fail(res, 500);
      return;
    }
    res.append(
      'Set-Cookie',
      linkProofCookie(
        { state, discordUserId: discord.id, discordName: discord.name, next },
        deps.sessionSecret,
        now(),
      ),
    );
    send(res, 403, linkMeetupPage(locals(res).nonce, discord.name, href, next));
  }

  /**
   * Starts a session for someone resolveHost let in, and says where it goes:
   * the checked place this sign-in was started for, when there was one and
   * they may open it.
   */
  async function startSession(
    res: Response,
    resolution: Exclude<HostResolution, { kind: 'refused' }>,
    displayName: string,
    via: HostSession['via'],
    next: string | undefined,
  ): Promise<{ session: HostSession; landing: string }> {
    const { sid, session } = await (
      await sessions()
    ).create({
      userId: resolution.meetupMemberId,
      username: displayName,
      // A malformed id would make a session isExtra can never read back.
      discordUserId: DISCORD_ID.test(resolution.discordUserId ?? '')
        ? resolution.discordUserId
        : null,
      ...roleOf(resolution),
      via,
    });
    setSessionCookie(res, sid);
    audit({
      title: 'Host dashboard sign-in',
      description: `${
        resolution.discordUserId
          ? `<@${resolution.discordUserId}>`
          : `Meetup member ${resolution.meetupMemberId}`
      } signed in to the host dashboard with ${via === 'discord' ? 'Discord' : 'Meetup'}.`,
    });
    const checkin =
      next !== undefined &&
      CHECKIN_PAGE.test(next.split('?')[0].slice(HOST_BASE.length)) &&
      (await checkinFlag(session)) === 'on';
    return { session, landing: landingFor(session.role, next, checkin) };
  }

  /**
   * Resolves the person, then either refuses or starts a session. `next` is
   * the checked place this sign-in was started for, when there was one.
   */
  async function admit(
    res: Response,
    identity: HostIdentity,
    displayName: string,
    via: HostSession['via'],
    meetupTokens?: Tokens,
    next?: string,
  ) {
    let resolution: HostResolution;
    try {
      resolution = await deps.resolve(identity);
    } catch (error: unknown) {
      logger.warn(
        `Host eligibility check failed at sign-in: ${error instanceof Error ? error.name : 'Error'}`,
      );
      fail(res, 503);
      return;
    }
    if (resolution.kind === 'refused') {
      if ('meetupMemberId' in identity) {
        // Whatever comes next, the tokens of this sign-in are not kept.
        await forgetSignInTokens(identity.meetupMemberId);
        // Not a host or member, but they came from a pay link: an attendee
        // session, when deps.attendees says so. Never from the login page,
        // never for a Discord identity (an attendee is known by Meetup id),
        // and for any refusal reason but a ban: the blacklist is about
        // hosting, a ban about everything.
        if (
          resolution.reason !== 'banned' &&
          next !== undefined &&
          isPayPath(next) &&
          (await admitsAttendee(identity.meetupMemberId, next))
        ) {
          const { sid } = await (
            await sessions()
          ).create({
            userId: identity.meetupMemberId,
            username: displayName,
            discordUserId: null,
            tier: 'regular',
            role: 'attendee',
            staffRoles: [],
            via: 'meetup',
            payPath: next,
          });
          setSessionCookie(res, sid);
          // One log line, the id only. No post to the staff audit channel
          // per attendee: thousands of members would drown it.
          logger.info(
            `Attendee sign-in: Meetup member ${identity.meetupMemberId}`,
          );
          res.redirect(302, landingFor('attendee', next));
          return;
        }
      }
      // Not linked. The same for someone who may not host, so nothing on the
      // page tells them apart.
      const mayLink =
        resolution.reason === 'not-linked' ||
        (resolution.reason === 'blacklisted' && !resolution.linked);
      // On the way to check-in, leadership may go on with Discord. Nobody is
      // refused yet: leaderCallback logs it when they are.
      if (
        mayLink &&
        'meetupMemberId' in identity &&
        next !== undefined &&
        isCheckinPage(next) &&
        (await leadersMayAsk(identity.meetupMemberId))
      ) {
        leaderStep(
          res,
          { meetupMemberId: identity.meetupMemberId, name: displayName },
          next,
        );
        return;
      }
      const key = who(identity);
      if (refusedAuditLimiter.take(key)) {
        audit({
          title: 'Host dashboard sign-in refused',
          description: `${key} tried to sign in to the host dashboard (${resolution.reason}).`,
        });
      }
      // From a pay link and not admitted: say what to do about it. The
      // same words whatever the reason (no RSVP, no such fee, or a check
      // that could not answer), so nothing about the event is revealed.
      if (
        'meetupMemberId' in identity &&
        next !== undefined &&
        isPayPath(next)
      ) {
        fail(res, 403, PAY_LINK_REFUSED_MESSAGE);
        return;
      }
      // Not linked yet: link here.
      if (mayLink) {
        if ('meetupMemberId' in identity) {
          send(res, 403, linkDiscordPage(locals(res).nonce, displayName, next));
        } else {
          sendLinkMeetupPage(
            res,
            { id: identity.discordUserId, name: displayName },
            next,
          );
        }
        return;
      }
      // The same text for banned, blacklisted and not-a-host: a refusal
      // never reveals a ban or a blacklist.
      fail(res, 403);
      return;
    }
    const { landing } = await startSession(
      res,
      resolution,
      displayName,
      via,
      next,
    );
    if (meetupTokens && deps.meetupTokens) {
      // Kept for "Link Discord" (and the bot's Verify, under the
      // Discord id when already linked). Sign-out does not forget them:
      // retention is the store's TTL, as for the bot.
      const owner: MeetupTokenOwner = DISCORD_ID.test(
        resolution.discordUserId ?? '',
      )
        ? resolution.discordUserId
        : { meetup: resolution.meetupMemberId };
      try {
        await deps.meetupTokens.keep(owner, meetupTokens);
      } catch (error: unknown) {
        logger.warn(
          `Host Meetup tokens could not be kept: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }
    res.redirect(302, landing);
  }

  /**
   * The Discord step for leadership not linked yet: a page that links to
   * Discord's sign-in, with the Meetup account just signed in with and the
   * check-in page asked for sealed to that sign-in.
   */
  function leaderStep(res: Response, proof: MeetupProof, next: string) {
    const state = newLeaderState();
    const verifier = generateCodeVerifier();
    const href = safeHref(deps.discord.buildLoginUrl(state, verifier));
    if (!href) {
      logger.error('Host leader step built a sign-in URL safeHref refused');
      fail(res, 500);
      return;
    }
    sealedStart(res, HOST_DISCORD_OAUTH_COOKIE, state, verifier);
    const options = { path: OAUTH_COOKIE_PATH, maxAgeSec: OAUTH_TTL_SEC };
    res.append('Set-Cookie', [
      serializeCookie(
        HOST_LEADER_COOKIE,
        sealMeetupProof(
          proof,
          state,
          now() + OAUTH_TTL_SEC * 1000,
          deps.sessionSecret,
        ),
        options,
      ),
      serializeCookie(
        HOST_NEXT_COOKIE,
        sealNext(next, state, deps.sessionSecret),
        options,
      ),
    ]);
    send(res, 403, leaderStepPage(locals(res).nonce, href, next));
  }

  /**
   * Back from that step's Discord sign-in: a leader session when checkLeader
   * says so, and otherwise what these two accounts get without it: the page
   * that links them, or the plain refusal.
   */
  async function leaderCallback(
    req: Request,
    res: Response,
    state: string,
    verifier: string,
  ) {
    const next = takeNext(req, res, state);
    const sealed = parseCookies(req.headers.cookie).get(HOST_LEADER_COOKIE);
    res.append(
      'Set-Cookie',
      clearCookie(HOST_LEADER_COOKIE, OAUTH_COOKIE_PATH),
    );
    const proof = openMeetupProof(
      sealed ?? '',
      state,
      now(),
      deps.sessionSecret,
    );
    if (!proof || !deps.isLeadership) {
      fail(res, 400);
      return;
    }
    if (req.query.error || typeof req.query.code !== 'string') {
      send(res, 400, await loginPage(res, 'Sign-in was cancelled.', next));
      return;
    }
    let discordUserId: string;
    try {
      const accessToken = await deps.discord.exchangeCode(
        req.query.code,
        verifier,
      );
      discordUserId = (await deps.discord.fetchIdentity(accessToken)).id;
    } catch (error: unknown) {
      logger.warn(
        `Host leader sign-in exchange failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      fail(res, 502);
      return;
    }
    const { meetupMemberId, name } = proof;
    let checked: LeaderCheck;
    try {
      checked = await checkLeader(
        { resolve: deps.resolve, isLeadership: deps.isLeadership },
        { meetupMemberId, discordUserId },
      );
    } catch (error: unknown) {
      logger.warn(
        `Host leader check failed at sign-in: ${error instanceof Error ? error.name : 'Error'}`,
      );
      fail(res, 503);
      return;
    }
    if (checked.kind === 'known') {
      // Linked, or became a host, since the Meetup step.
      await admit(res, { meetupMemberId }, name, 'meetup', undefined, next);
      return;
    }
    const pair = `<@${discordUserId}> and Meetup member ${meetupMemberId}`;
    if (checked.kind === 'refused') {
      if (refusedAuditLimiter.take(`leader:${pair}`)) {
        audit({
          title: 'Host dashboard sign-in refused',
          description: `${pair} (not linked) tried to open check-in as leadership (${checked.reason}).`,
        });
      }
      // As in admit(): what the page says never tells a blocklist entry from
      // an account that is only not linked.
      if (checked.reason === 'banned' || checked.linked) {
        fail(res, 403);
      } else {
        send(res, 403, linkDiscordPage(locals(res).nonce, name, next));
      }
      return;
    }
    const { sid } = await (
      await sessions()
    ).create({
      userId: meetupMemberId,
      username: name,
      discordUserId,
      tier: 'regular',
      role: 'leader',
      staffRoles: ['leadership'],
      via: 'meetup',
    });
    setSessionCookie(res, sid);
    // Marks are logged under the Meetup id: these say whose it is. The first
    // is kept when the post fails. Ids only.
    logger.info(
      `Leader sign-in: Discord user ${discordUserId}, Meetup member ${meetupMemberId}`,
    );
    audit({
      title: 'Check-in sign-in, leadership',
      description:
        `<@${discordUserId}> signed in to check-in with Meetup member ` +
        `${meetupMemberId}. The two accounts are not linked.`,
    });
    res.redirect(302, landingFor('leader', next));
  }

  /**
   * A usable member token set for Verify, and only one for THIS host's
   * Meetup account: under the Discord id first (the bot keeps whatever
   * account the member last connected there), then under the Meetup id (a
   * sign-in from before the link), which then moves to the Discord id. Each
   * is checked with Meetup's own answer to "who is this" before use; one
   * for another account is skipped, never used or moved. undefined when
   * there is none, or the store or Meetup cannot answer: Meetup's sign-in
   * then gets a fresh one.
   */
  async function storedMeetupToken(
    discordUserId: string,
    meetupId: string,
  ): Promise<string | undefined> {
    const store = deps.meetupTokens;
    if (!store) {
      return undefined;
    }
    const ownSet = async (owner: MeetupTokenOwner) => {
      const tokens = await store.usable(owner);
      if (!tokens) {
        return undefined;
      }
      const self = await deps.meetup.fetchSelf(tokens.accessToken);
      return self.id === meetupId ? tokens : undefined;
    };
    try {
      const linked = await ownSet(discordUserId);
      if (linked) {
        return linked.accessToken;
      }
      const signedIn = await ownSet({ meetup: meetupId });
      if (signedIn) {
        try {
          await store.move({ meetup: meetupId }, discordUserId);
        } catch (error: unknown) {
          // The token in hand is good: use it whatever the move does.
          logger.warn(
            `Host Meetup token move failed: ${error instanceof Error ? error.name : 'Error'}`,
          );
        }
        return signedIn.accessToken;
      }
    } catch (error: unknown) {
      logger.warn(
        `Host Meetup token read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    return undefined;
  }

  /**
   * No longer a host: the Meetup set kept at their dashboard sign-in goes
   * (one kept under a Discord id is the bot's, and stays). Best-effort.
   */
  async function forgetSignInTokens(meetupId: string) {
    await deps.meetupTokens
      ?.forget({ meetup: meetupId })
      .catch(() => undefined);
  }

  /** A refused host: every session ends, as the gate's re-check does. */
  async function endSessions(meetupId: string, reason: string) {
    await (await sessions()).revokeUser(meetupId);
    await forgetSignInTokens(meetupId);
    audit({
      title: 'Host dashboard session ended',
      description: `Meetup member ${meetupId} is no longer eligible for the host dashboard (${reason}).`,
    });
  }

  /**
   * The Discord step of "Link Discord": the signed-in host proved they
   * own this Discord account, so link it to their Meetup account (the same
   * duplicate rules as Verify), take it into the session, add them to our
   * server, and go on to the Verify steps (onToVerify). A banned or
   * blacklisted Discord account is refused before anything is written (the
   * eligibility check reads the current link, so it cannot see the one
   * about to be made). Eligibility
   * is checked live before the write (this route is outside the session
   * gate) and again after it, to read the tier through the new link; a
   * refusal ends every session of the host, and an outage changes nothing.
   */
  async function linkCallback(
    req: Request,
    res: Response,
    state: string,
    verifier: string,
  ) {
    const back = (code: HostLinkResult) =>
      res.redirect(302, `${HOST_BASE}?link=${code}`);
    const refused = async (meetupId: string, sid: string, reason: string) => {
      await endSessions(meetupId, reason);
      await (await sessions()).destroy(sid);
      forgetSession(res);
      fail(res, 403);
    };
    let read: Awaited<ReturnType<typeof readSession>>;
    try {
      read = await readSession(req);
    } catch (error: unknown) {
      logger.warn(
        `Host Discord link session read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back('error');
      return;
    }
    const { sid, session } = read;
    if (!sid || !session) {
      res.redirect(302, '/host/login');
      return;
    }
    // An attendee cannot start a link (their gate refuses the button's
    // POST); one that arrives here all the same links nothing.
    if (session.role === 'attendee' || session.role === 'leader') {
      fail(res, 403);
      return;
    }
    // Started by a different session: link nothing, change nothing.
    const tag = LINK_STATE.exec(state)?.[1] ?? '';
    if (!safeEqual(tag, sessionTag(sid))) {
      back('error');
      return;
    }
    if (!deps.members) {
      fail(res, 404);
      return;
    }
    // As at the start: the link saves the session's name as the Meetup
    // name, so only a Meetup sign-in may finish one, however it started.
    if (session.via !== 'meetup') {
      fail(res, 403);
      return;
    }
    if (req.query.error || typeof req.query.code !== 'string') {
      back('cancelled');
      return;
    }
    let identity: { id: string; username: string };
    // Used for /users/@me and, once linked, to add them to our server;
    // never stored.
    let accessToken: string;
    try {
      accessToken = await deps.discord.exchangeCode(req.query.code, verifier);
      identity = await deps.discord.fetchIdentity(accessToken);
    } catch (error: unknown) {
      logger.warn(
        `Host Discord link exchange failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back('error');
      return;
    }
    if (!DISCORD_ID.test(identity.id)) {
      back('error');
      return;
    }
    // A host already linked (refreshing roles while out of the server) must
    // come back as THAT Discord account: another one is never linked,
    // joined or verified.
    if (
      session.discordUserId !== null &&
      identity.id !== session.discordUserId
    ) {
      if (linkAlertLimiter.take(`${session.userId}:mismatch`)) {
        alert({
          title: 'Verify on the host dashboard: a different Discord account',
          description:
            `Meetup member ${session.userId}, linked to <@${session.discordUserId}>, ` +
            `came back from Discord as <@${identity.id}>. Nothing was changed.`,
        });
      }
      // Name the linked account, so they know which to sign in with.
      let linkedName: string | undefined;
      try {
        linkedName = await deps.discordUsername?.(session.discordUserId);
      } catch {
        linkedName = undefined;
      }
      send(
        res,
        403,
        verifyResultPage(
          locals(res).nonce,
          session,
          { kind: 'discord-mismatch', linkedName },
          undefined,
        ),
      );
      return;
    }
    const meetupId = session.userId;
    // The eligibility check below reads the member's current link, so it
    // cannot see the Discord account about to be linked: refuse a
    // blacklisted one here, before anything is written.
    if (GUEST_HOST_BLACKLIST.includes(identity.id)) {
      await refused(meetupId, sid, 'blacklisted');
      return;
    }
    // Still a host, right now: the link is a write.
    try {
      // Nor may a banned Discord account be linked, or one whose own Meetup
      // account is banned: resolve, like the blacklist above, would only see
      // the link they have now.
      if (
        await deps.isBanned({
          meetupIds: [meetupId],
          discordIds: [identity.id],
        })
      ) {
        await refused(meetupId, sid, 'banned');
        return;
      }
      const before = await deps.resolve({ meetupMemberId: meetupId });
      if (before.kind === 'refused') {
        await refused(meetupId, sid, before.reason);
        return;
      }
    } catch (error: unknown) {
      logger.warn(
        `Host check before linking failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back('error');
      return;
    }
    let outcome: Awaited<ReturnType<typeof linkDiscordFromWeb>>;
    try {
      outcome = await linkDiscordFromWeb(await deps.members(), {
        meetupId,
        meetupName: session.username,
        discordUserId: identity.id,
      });
    } catch (error: unknown) {
      logger.warn(
        `Host Discord link write failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back('error');
      return;
    }
    if (outcome.kind === 'meetup-taken' || outcome.kind === 'discord-taken') {
      if (linkAlertLimiter.take(`${meetupId}:${outcome.kind}`)) {
        alert(
          outcome.kind === 'meetup-taken'
            ? {
                title: 'Duplicate Meetup link blocked (host dashboard)',
                description:
                  `<@${identity.id}> tried to link Meetup member ${meetupId} on the host dashboard, ` +
                  `but it is already linked to ${outcome.otherDiscordId ? `<@${outcome.otherDiscordId}>` : 'another member'}.`,
              }
            : {
                title: 'Duplicate Discord link blocked (host dashboard)',
                description:
                  `Meetup member ${meetupId} tried to link <@${identity.id}> on the host dashboard, ` +
                  `but that Discord account is already linked to ${
                    outcome.otherMeetupId
                      ? `Meetup member ${outcome.otherMeetupId}`
                      : 'another Meetup account'
                  }.`,
              },
        );
      }
      back(outcome.kind);
      return;
    }
    // Into our server, with their own token (guilds.join), once the link
    // is written. A failure keeps the link: the result page says so.
    let join: ServerJoinResult;
    // Discord's error code when the join failed (30001: they are already in
    // the most servers Discord allows), for the log, the alert and the page.
    let joinFailCode: number | string | undefined;
    if (deps.joinServer) {
      try {
        join = await deps.joinServer(identity.id, accessToken);
      } catch (error: unknown) {
        joinFailCode =
          error instanceof DiscordAPIError ? error.code : undefined;
        logger.warn(
          `Host Discord server join failed: ${error instanceof Error ? error.name : 'Error'}` +
            `${joinFailCode === undefined ? '' : ` (code ${joinFailCode})`}`,
        );
        join = 'failed';
        if (linkAlertLimiter.take(`${meetupId}:join`)) {
          alert({
            title: 'Could not add a member to the server (host dashboard)',
            description:
              `<@${identity.id}> (Meetup member ${meetupId}) verified on the host ` +
              'dashboard, but Discord did not let us add them to the server.',
            fields: [
              {
                name: 'Discord error',
                value:
                  joinFailCode === undefined
                    ? error instanceof Error
                      ? error.name
                      : 'Error'
                    : String(joinFailCode),
                inline: true,
              },
            ],
          });
        }
      }
    }
    const joined = join !== undefined && join !== 'failed' && join.joined;
    if (outcome.kind === 'linked' || joined) {
      audit({
        title:
          outcome.kind === 'linked'
            ? 'Meetup account linked (host dashboard)'
            : 'Joined the server (host dashboard)',
        description: `<@${identity.id}> ↔ Meetup member ${meetupId}`,
        fields: [
          { name: 'Method', value: 'web_link', inline: true },
          ...(joined
            ? [{ name: 'Joined the server', value: 'Yes', inline: true }]
            : []),
        ],
      });
    }
    // What the pages below show: the session, with the re-check's roles once
    // there are any.
    let shown = session;
    /**
     * Verify, as the member, exactly as the Discord button does: with the
     * Meetup token kept from their sign-in when there is a usable one, else
     * through Meetup's sign-in for a fresh one (the sealed cookie carries
     * this session's tag, the Discord account and the join result). Not
     * when they could not be added to the server: every step after the
     * link needs them in it.
     */
    const onToVerify = async () => {
      if (!deps.runVerify) {
        back(outcome.kind === 'linked' ? 'linked' : 'already');
        return;
      }
      if (join === 'failed') {
        send(
          res,
          200,
          verifyResultPage(
            locals(res).nonce,
            shown,
            {
              kind: 'not-in-server',
              maxServers:
                joinFailCode ===
                RESTJSONErrorCodes.MaximumNumberOfGuildsReached,
            },
            join,
          ),
        );
        return;
      }
      // A host already linked before this step is refreshing.
      const refreshing = session.discordUserId !== null;
      const stored = await storedMeetupToken(identity.id, meetupId);
      if (stored) {
        await runAndShow(res, shown, identity.id, stored, join, refreshing);
        return;
      }
      const state = newHostState();
      sealedStart(
        res,
        HOST_MEETUP_OAUTH_COOKIE,
        state,
        `verify.${sessionTag(sid)}.${identity.id}.${joinFlags(join)}${refreshing ? '.r' : ''}`,
      );
      res.redirect(302, deps.meetup.buildAuthUrl(state));
    };
    // Re-checked through the new link (a Discord role can change the tier,
    // a blacklisted Discord account ends it). An outage leaves the session
    // as it was, but for roles it can no longer claim to know: the gate's
    // next re-check reads the link by Meetup id.
    let after: HostResolution;
    try {
      after = await deps.resolve({ meetupMemberId: meetupId });
    } catch (error: unknown) {
      logger.warn(
        `Host check after linking failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      if (session.discordUserId === null) {
        // Signed in unlinked, so the session says "no Discord roles". With a
        // Discord account that is unknown until the re-check, still due when
        // it was.
        shown = { ...session, staffRoles: undefined };
        try {
          await (
            await sessions()
          ).patchUnchecked(sid, session, { staffRoles: undefined });
        } catch (writeError: unknown) {
          logger.warn(
            `Host session write after linking failed: ${writeError instanceof Error ? writeError.name : 'Error'}`,
          );
        }
      }
      await onToVerify();
      return;
    }
    if (after.kind === 'refused') {
      await refused(meetupId, sid, after.reason);
      return;
    }
    const patch = { discordUserId: identity.id, ...roleOf(after) };
    const kept = await (await sessions()).markRoleChecked(sid, session, patch);
    if (!kept) {
      // Past its lifetime: the link is saved, the session is over.
      forgetSession(res);
      res.redirect(302, '/host/login');
      return;
    }
    shown = { ...session, ...patch };
    await onToVerify();
  }

  /**
   * The end of "Link Discord": back from Meetup with the member's own
   * token. It must be the Meetup account this session signed in with; then
   * the Verify button's steps run with it and the page shows their summary.
   * The link itself is already saved, so a failure here never undoes it.
   */
  async function verifyCallback(req: Request, res: Response, mark: string) {
    const parsed = VERIFY_MARK.exec(mark);
    if (!parsed) {
      fail(res, 400);
      return;
    }
    const [, tag, discordUserId, flags, refreshMark] = parsed;
    const join = joinOf(flags);
    let read: Awaited<ReturnType<typeof readSession>>;
    try {
      read = await readSession(req);
    } catch (error: unknown) {
      logger.warn(
        `Host verify session read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      res.redirect(302, `${HOST_BASE}?link=error`);
      return;
    }
    const { sid, session } = read;
    if (!sid || !session) {
      res.redirect(302, '/host/login');
      return;
    }
    // As in linkCallback: Verify is never run for an attendee session.
    if (session.role === 'attendee' || session.role === 'leader') {
      fail(res, 403);
      return;
    }
    if (!safeEqual(tag, sessionTag(sid)) || !deps.runVerify) {
      res.redirect(302, `${HOST_BASE}?link=error`);
      return;
    }
    const page = (result: VerifyResult, status = 200) =>
      send(
        res,
        status,
        verifyResultPage(locals(res).nonce, session, result, join),
      );
    if (req.query.error || typeof req.query.code !== 'string') {
      page({ kind: 'unfinished' });
      return;
    }
    let tokens: Tokens;
    let self: { id: string; name: string };
    try {
      tokens = await deps.meetup.exchangeCode(req.query.code);
      self = await deps.meetup.fetchSelf(tokens.accessToken);
    } catch (error: unknown) {
      logger.warn(
        `Host verify Meetup exchange failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      page({ kind: 'unfinished' });
      return;
    }
    if (self.id !== session.userId) {
      alert({
        title: 'Verify on the host dashboard: a different Meetup account',
        description:
          `Meetup member ${session.userId} (with <@${discordUserId}>) came back from ` +
          `Meetup signed in as Meetup member ${self.id}. Nothing was verified.`,
      });
      page({ kind: 'other-account' }, 403);
      return;
    }
    // Kept under the Discord id, as the bot's Verify keeps it, so the next
    // Verify (here or in Discord) needs no Meetup step.
    if (deps.meetupTokens) {
      try {
        await deps.meetupTokens.keep(discordUserId, tokens);
      } catch (error: unknown) {
        logger.warn(
          `Host verify Meetup tokens could not be kept: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }
    await runAndShow(
      res,
      session,
      discordUserId,
      tokens.accessToken,
      join,
      refreshMark !== undefined,
    );
  }

  /**
   * Runs the Verify steps once for this host (one run in flight per host)
   * and answers with the result page. The link is already saved, so a
   * failure here never undoes it.
   */
  async function runAndShow(
    res: Response,
    session: HostSession,
    discordUserId: string,
    meetupAccessToken: string,
    join: ServerJoinResult,
    /** A "Refresh roles and badges" run: counted against its limit. */
    refresh = false,
  ) {
    const page = (result: VerifyResult, status = 200) =>
      send(
        res,
        status,
        verifyResultPage(locals(res).nonce, session, result, join),
      );
    const run = deps.runVerify;
    if (!run) {
      res.redirect(302, `${HOST_BASE}?link=already`);
      return;
    }
    const inFlight = verifyInFlight.get(session.userId);
    if (inFlight !== undefined) {
      page(await inFlight);
      return;
    }
    // A throttle on the Refresh button (Meetup load, repeat clicks), not a
    // security control: the Verify button in Discord has no limit. It covers
    // that button only; Finish verification and the first link are left
    // uncharged on purpose, so a host retrying after a failed run is never
    // turned away. Counted only here, when Verify really runs: an outage, a
    // step backed out of, or a double click never uses up the refresh. A
    // run that then fails (refused, roles not set) still counts.
    if (refresh && !verifyRefreshLimiter.take(session.userId)) {
      page({ kind: 'too-soon' }, 429);
      return;
    }
    const result = (async (): Promise<VerifyResult> => {
      try {
        return {
          kind: 'verified',
          summary: await run(meetupAccessToken, discordUserId),
        };
      } catch (error: unknown) {
        // Both already alerted where they were thrown.
        if (error instanceof NonMemberError) {
          return { kind: 'refused', message: error.message, retry: true };
        }
        if (error instanceof DuplicateMeetupAccountError) {
          return { kind: 'refused', message: error.message, retry: false };
        }
        logger.warn(
          `Host verify steps failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        alert({
          title: 'Verify on the host dashboard did not finish',
          description:
            `<@${discordUserId}> ↔ Meetup member ${session.userId} is linked, but ` +
            `the roles and badges could not be updated (${error instanceof Error ? error.name : 'Error'}). ` +
            'They were shown a Finish verification button.',
        });
        return { kind: 'roles-failed' };
      }
    })();
    verifyInFlight.set(session.userId, result);
    try {
      page(await result);
    } finally {
      verifyInFlight.delete(session.userId);
    }
  }

  /**
   * The Meetup step of "Link Discord" again, for a host already linked
   * (they backed out at Meetup, or the roles step failed): no new Discord
   * step. Answers with a page that LINKS to Meetup, not a redirect, for the
   * same `form-action 'self'` reason as the Discord start.
   */
  async function finishStart(res: Response) {
    const { session } = hostLocals(res);
    if (!deps.runVerify || session.via !== 'meetup') {
      res.redirect(303, HOST_BASE);
      return;
    }
    // The session learns the link at its next re-check if an outage kept
    // it from being patched; the link store already has it.
    let discordUserId = session.discordUserId;
    if (discordUserId === null && deps.members) {
      try {
        const row = await (await deps.members()).findByMeetupId(session.userId);
        discordUserId =
          row && DISCORD_ID.test(row.discordUserId) ? row.discordUserId : null;
      } catch (error: unknown) {
        logger.warn(
          `Host verify finish link read failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }
    if (discordUserId === null) {
      res.redirect(303, HOST_BASE);
      return;
    }
    const stored = await storedMeetupToken(discordUserId, session.userId);
    if (stored) {
      await runAndShow(res, session, discordUserId, stored, undefined);
      return;
    }
    meetupHopPage(res, discordUserId);
  }

  /**
   * The Meetup step on its own, for a host already linked: a page that
   * LINKS to Meetup (form-action 'self'), with a sealed, session-bound
   * cookie for the Discord account (and whether it is a refresh, counted
   * when Meetup sends them back).
   */
  function meetupHopPage(
    res: Response,
    discordUserId: string,
    refresh = false,
  ) {
    const { session, sid, nonce } = hostLocals(res);
    const state = newHostState();
    const href = safeHref(deps.meetup.buildAuthUrl(state));
    if (!href) {
      logger.error('Host verify finish built a Meetup URL safeHref refused');
      fail(res, 500);
      return;
    }
    sealedStart(
      res,
      HOST_MEETUP_OAUTH_COOKIE,
      state,
      `verify.${sessionTag(sid)}.${discordUserId}.x${refresh ? '.r' : ''}`,
    );
    send(
      res,
      200,
      hostLayout({
        title: 'Finish verification',
        nonce,
        user: session,
        current: 'home',
        body: html`<div class="card">
          <h1>Finish verification</h1>
          <p>
            Your Meetup and Discord accounts are already linked. Meetup will
            confirm your account, and then you get the same roles and badges as
            pressing Verify in our Discord server.
          </p>
          <p><a class="button" href="${href}">Continue to Meetup</a></p>
          <p><a href="${localUrl(HOST_BASE)}">Back to home</a></p>
        </div>`,
      }),
    );
  }

  const router = express.Router({ caseSensitive: true });

  router.use(function hostSecurityHeaders(_req, res, next) {
    locals(res).arrivedAt = Date.now();
    const nonce = crypto.randomBytes(16).toString('base64');
    locals(res).nonce = nonce;
    res.set(baseSecurityHeaders(nonce, HOST_CSP_OPTIONS));
    next();
  });
  router.use(function hostHttpsRedirect(req, res, next) {
    if (!deps.requireHttps || req.secure) {
      next();
      return;
    }
    res.redirect(308, httpsRedirectTarget(deps.origin, req.originalUrl));
  });
  // Before any body parsing, session read or page work.
  router.use(refuseOtherPreloads, clearPreloadsOnPost);
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));

  // ---- Public routes. ----

  router.get('/login', (async (req, res) => {
    const { session } = await readSession(req);
    const next = safeReturnPath(req.query.next);
    // A leader session has no home to go to, and an attendee one does not
    // open check-in: both may sign in again from here.
    const again =
      session?.role === 'leader' ||
      (session?.role === 'attendee' && (await toOpenCheckin(next)));
    if (session && !again) {
      res.redirect(302, HOST_BASE);
      return;
    }
    send(
      res,
      200,
      await loginPage(
        res,
        // "Not you?" on the page after a Meetup sign-in: Meetup may
        // otherwise hand the same account straight back.
        req.query.switch === 'meetup'
          ? 'To use another Meetup account, sign out at meetup.com first.'
          : undefined,
        next,
      ),
    );
  }) as RequestHandler);

  // A request post's Dashboard button, step 3 (src/web/requestLink.ts):
  // the request's own host goes to its page; anyone else, an unknown id,
  // or a lookup that fails gets the same chooser, so no one learns whether
  // a request exists. Only a host session is let through: a member's or an
  // attendee's gate would refuse the host page.
  router.get(REQUEST_LINK_PATH, (async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !REQUEST_ID_ONLY.test(id)) {
      fail(res, 404);
      return;
    }
    let own = false;
    try {
      const { session } = await readSession(req);
      if (session && session.role === 'host' && deps.requestHost) {
        own = (await deps.requestHost(id)) === session.userId;
      }
    } catch (error: unknown) {
      logger.warn(
        `Request link lookup failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
    if (own) {
      res.redirect(302, hostRequestTarget(id));
      return;
    }
    send(
      res,
      200,
      requestChooserPage(locals(res).nonce, id, {
        host: hostRequestTarget(id),
        leadership: queueRequestTarget(id),
      }),
    );
  }) as RequestHandler);

  router.get('/auth/discord/start', loginLimit(), (req, res) => {
    const state = generateState();
    const verifier = generateCodeVerifier();
    sealedStart(res, HOST_DISCORD_OAUTH_COOKIE, state, verifier);
    rememberNext(req, res, state);
    res.redirect(302, deps.discord.buildLoginUrl(state, verifier));
  });

  router.get('/auth/discord/callback', loginLimit(), (async (req, res) => {
    const bound = boundStart(req, res, HOST_DISCORD_OAUTH_COOKIE);
    if (!bound || bound.verifier === MEETUP_NO_VERIFIER) {
      fail(res, 400);
      return;
    }
    if (LINK_STATE.test(bound.state)) {
      await linkCallback(req, res, bound.state, bound.verifier);
      return;
    }
    if (isLeaderState(bound.state)) {
      await leaderCallback(req, res, bound.state, bound.verifier);
      return;
    }
    const next = takeNext(req, res, bound.state);
    if (req.query.error || typeof req.query.code !== 'string') {
      send(res, 400, await loginPage(res, 'Sign-in was cancelled.', next));
      return;
    }
    let identity: { id: string; username: string };
    try {
      const accessToken = await deps.discord.exchangeCode(
        req.query.code,
        bound.verifier,
      );
      identity = await deps.discord.fetchIdentity(accessToken);
    } catch (error: unknown) {
      logger.warn(`Host Discord sign-in exchange failed: ${String(error)}`);
      fail(res, 502);
      return;
    }
    await admit(
      res,
      { discordUserId: identity.id },
      identity.username,
      'discord',
      undefined,
      next,
    );
  }) as RequestHandler);

  router.get('/auth/meetup/start', loginLimit(), (req, res) => {
    const state = newHostState();
    sealedStart(res, HOST_MEETUP_OAUTH_COOKIE, state, MEETUP_NO_VERIFIER);
    rememberNext(req, res, state);
    res.redirect(302, deps.meetup.buildAuthUrl(state));
  });

  /**
   * Back from Meetup for a link started on linkMeetupPage: links the two
   * accounts, signs them in and says how it went. Only with that page's own
   * cookie and the state in it; anything else is a sign-in, below. The
   * cookie goes on every return, so another try starts at the Discord
   * sign-in. Checked before the code is used.
   */
  async function finishLink(req: Request, res: Response, onward: NextFunction) {
    const sealed = parseCookies(req.headers.cookie).get(HOST_LINK_COOKIE);
    if (sealed === undefined) {
      onward();
      return;
    }
    res.append('Set-Cookie', clearCookie(HOST_LINK_COOKIE, '/'));
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const proof = openLinkProof(sealed, deps.sessionSecret, now());
    if (!proof || !isHostState(state) || !safeEqual(state, proof.state)) {
      onward();
      return;
    }
    const { discordUserId, discordName, next } = proof;
    const { nonce } = locals(res);
    const { code, error } = req.query;
    if (error !== undefined || typeof code !== 'string' || !code) {
      const cancelled = hostNotLinkedPage(
        nonce,
        discordName,
        { kind: 'cancelled' },
        next,
      );
      send(res, cancelled.status, cancelled.page);
      return;
    }
    if (!linkLimiter.take(discordUserId)) {
      res.set('Retry-After', String(linkLimiter.retryAfterSec(discordUserId)));
      fail(res, 429, 'Too many tries. Please wait an hour and try again.');
      return;
    }
    const result = await deps.linkMeetup({ discordUserId, code });
    if (!('meetupId' in result)) {
      const refused = hostNotLinkedPage(nonce, discordName, result, next);
      send(res, refused.status, refused.page);
      return;
    }
    // Who they are now, as at any sign-in.
    let resolution: HostResolution;
    try {
      resolution = await deps.resolve({ meetupMemberId: result.meetupId });
    } catch (err: unknown) {
      logger.warn(
        `Host eligibility check failed after a link: ${err instanceof Error ? err.name : 'Error'}`,
      );
      send(res, 200, linkedSignInPage(nonce, next));
      return;
    }
    if (resolution.kind === 'refused') {
      fail(res, 403);
      return;
    }
    const { session, landing } = await startSession(
      res,
      resolution,
      result.meetupName,
      'meetup',
      next,
    );
    send(
      res,
      200,
      hostLinkedPage(nonce, session, discordName, result, landing),
    );
  }

  // Reached through /connect/meetup/callback, which forwards host- states
  // here with only state, code and error.
  router.get(
    '/auth/meetup/complete',
    finishLink as RequestHandler,
    loginLimit(),
    (async (req, res) => {
      const bound = boundStart(req, res, HOST_MEETUP_OAUTH_COOKIE);
      if (
        bound &&
        isHostState(bound.state) &&
        VERIFY_MARK.test(bound.verifier)
      ) {
        await verifyCallback(req, res, bound.verifier);
        return;
      }
      if (
        !bound ||
        bound.verifier !== MEETUP_NO_VERIFIER ||
        !isHostState(bound.state)
      ) {
        fail(res, 400);
        return;
      }
      const next = takeNext(req, res, bound.state);
      if (req.query.error || typeof req.query.code !== 'string') {
        send(res, 400, await loginPage(res, 'Sign-in was cancelled.', next));
        return;
      }
      let self: { id: string; name: string };
      let tokens: Tokens;
      try {
        tokens = await deps.meetup.exchangeCode(req.query.code);
        self = await deps.meetup.fetchSelf(tokens.accessToken);
      } catch (error: unknown) {
        // The name only: exchange errors embed Meetup's response body.
        logger.warn(
          `Host Meetup sign-in exchange failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        fail(res, 502);
        return;
      }
      await admit(
        res,
        { meetupMemberId: self.id },
        self.name,
        'meetup',
        tokens,
        next,
      );
    }) as RequestHandler,
  );

  // ---- Pages for anyone, with or without a session (the pay page). ----
  if (deps.publicPages) {
    const open = express.Router({ caseSensitive: true });
    deps.publicPages(open, {
      // A leader session is for check-in: a pay page sees nobody signed in.
      session: async (req) => {
        const { session } = await readSession(req);
        return session?.role === 'leader' ? undefined : session;
      },
      roleIsCurrent: (session) =>
        now() - session.roleCheckedAt < ROLE_RECHECK_MS,
      nonce: (res) => locals(res).nonce,
    });
    router.use(open);
  }

  // ---- The gate: a live session whose tier check is current. ----

  /**
   * One re-check per host at a time, as the staff gate's recheckRole. Always
   * by Meetup member id, so a Discord link added or removed since sign-in is
   * picked up. Ineligible: every session of the host is revoked. Not so for
   * an attendee session (`attendee`): it was admitted while ineligible, so
   * a refusal changes nothing, and the caller keeps it, unless they are
   * banned, which ends every session of anyone. The two kinds of
   * check are kept apart, so a host's check is never answered by one that
   * revoked nothing.
   *
   * An attendee still refused is asked about again HERE, inside the shared
   * check, so requests that arrive together for one person and pay address
   * cost one admission ask between them, not one each. An ask that could
   * not answer is not repeated for ADMISSION_BACKOFF_MS: during an outage
   * each request would otherwise wait out the admission's own deadline.
   */
  type Recheck =
    { resolution: HostResolution; admitted: boolean } | 'unreachable';
  const checks = new Map<string, Promise<Recheck>>();
  const admissionDownUntil = new Map<string, number>();
  const recheck = (
    memberId: string,
    attendee: false | { payPath: string | undefined },
  ) => {
    const flight = attendee
      ? `attendee:${memberId}:${attendee.payPath ?? ''}`
      : `host:${memberId}`;
    const inFlight = checks.get(flight);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const check = (async (): Promise<Recheck> => {
      if (attendee) {
        const until = admissionDownUntil.get(flight);
        if (until !== undefined) {
          if (now() < until) {
            return 'unreachable';
          }
          admissionDownUntil.delete(flight);
        }
      }
      let resolution: HostResolution;
      try {
        resolution = await deps.resolve({ meetupMemberId: memberId });
      } catch (error: unknown) {
        // Fail closed, but keep the session: an outage is not a demotion.
        logger.warn(
          `Host tier re-check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        return 'unreachable';
      }
      const banned =
        resolution.kind === 'refused' && resolution.reason === 'banned';
      if (resolution.kind === 'refused' && (!attendee || banned)) {
        await endSessions(memberId, resolution.reason);
      }
      if (resolution.kind !== 'refused' || !attendee || banned) {
        return { resolution, admitted: false };
      }
      const { payPath } = attendee;
      try {
        const admitted =
          deps.attendees !== undefined &&
          payPath !== undefined &&
          (await deps.attendees(memberId, payPath)) === true;
        return { resolution, admitted };
      } catch (error: unknown) {
        logger.warn(
          `Attendee admission re-check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        if (admissionDownUntil.size >= 1000) {
          admissionDownUntil.clear();
        }
        admissionDownUntil.set(flight, now() + ADMISSION_BACKOFF_MS);
        return 'unreachable';
      }
    })().finally(() => {
      checks.delete(flight);
    });
    checks.set(flight, check);
    return check;
  };

  /**
   * The same for a leader session: checkLeader over its two accounts, once
   * for requests that arrive together. `admitted`: still a leader.
   */
  const recheckLeader = (session: HostSession): Promise<Recheck> => {
    const { userId: meetupMemberId, discordUserId } = session;
    const flight = `leader:${meetupMemberId}:${discordUserId}`;
    const inFlight = checks.get(flight);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const check = (async (): Promise<Recheck> => {
      const gone: HostResolution = { kind: 'refused', reason: 'not-linked' };
      try {
        const checked: LeaderCheck =
          deps.isLeadership && discordUserId !== null
            ? await checkLeader(
                { resolve: deps.resolve, isLeadership: deps.isLeadership },
                { meetupMemberId, discordUserId },
              )
            : { kind: 'refused', reason: 'not on the Leadership Team' };
        if (checked.kind === 'known') {
          return { resolution: checked.resolution, admitted: false };
        }
        // Any other refusal ends only the session that asked.
        if (checked.kind === 'refused' && checked.reason === 'banned') {
          await endSessions(meetupMemberId, checked.reason);
        }
        return { resolution: gone, admitted: checked.kind === 'leader' };
      } catch (error: unknown) {
        logger.warn(
          `Host leader re-check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        return 'unreachable';
      }
    })().finally(() => {
      checks.delete(flight);
    });
    checks.set(flight, check);
    return check;
  };

  /** The pay page a "said"/"unsay" POST names in its body, if it names one. */
  const payPageOfPost = (req: Request): string | undefined => {
    if (req.method !== 'POST' || !PAY_ACTION_PATHS.includes(req.path)) {
      return undefined;
    }
    const { slug } = (req.body ?? {}) as Record<string, unknown>;
    const path = `${HOST_BASE}/pay/${typeof slug === 'string' ? slug : ''}`;
    return isPayPath(path) ? path : undefined;
  };

  const hostSessionGate = async function hostSessionGate(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    const signedOut = (clear: boolean) => {
      if (clear) {
        forgetSession(res);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        // Remember where they were going, when it is plainly a page of
        // ours; Home needs no remembering.
        // The re-check page is never somewhere to come back to: the pay
        // page it leads to is, or nothing.
        const next =
          req.path === RECHECK_PATH
            ? recheckTarget(req.query)?.path
            : safeReturnPath(req.originalUrl);
        res.redirect(
          302,
          next === undefined || next === HOST_BASE
            ? '/host/login'
            : `/host/login?next=${encodeURIComponent(next)}`,
        );
      } else {
        fail(res, 403);
      }
    };
    const { sid, session, stale, banned } = await readSession(req);
    if (banned) {
      // As the re-check below answers someone no longer eligible.
      forgetSession(res);
      fail(res, 403);
      return;
    }
    if (!session) {
      signedOut(stale);
      return;
    }
    let current = session;
    const attendee = session.role === 'attendee';
    // An attendee signing out is let through without the re-check: the
    // request can only end this session (the guard still wants its CSRF
    // token), and during a flag-store or Meetup outage the re-check would
    // answer 503 and leave them unable to sign out.
    const signingOut =
      attendee && req.method === 'POST' && req.path === '/logout';
    if (!signingOut && now() - session.roleCheckedAt >= ROLE_RECHECK_MS) {
      const checked =
        session.role === 'leader'
          ? await recheckLeader(session)
          : await recheck(
              session.userId,
              attendee ? { payPath: session.payPath } : false,
            );
      if (checked === 'unreachable') {
        // On the way through for a pay page: the role cannot be checked,
        // so that one page answers in place without it (payRecheck.ts),
        // and not with a 503 for a page that may well be open to them
        // anyway. The session goes through as it is, marked; nothing else
        // is let past an unchecked role.
        if (
          !attendee &&
          req.method === 'GET' &&
          req.path === RECHECK_PATH &&
          recheckTarget(req.query)
        ) {
          // Without its staff roles: nothing on the way to that page (the
          // hosting path's flag, the header) can count a role nobody
          // checked. The stored session is not changed.
          locals(res).session = { ...session, staffRoles: undefined };
          locals(res).sid = sid;
          locals(res).roleUnchecked = true;
          next();
          return;
        }
        fail(res, 503);
        return;
      }
      const outcome = checked.resolution;
      const store = await sessions();
      if (outcome.kind === 'refused' && !attendee && !checked.admitted) {
        await store.destroy(sid);
        forgetSession(res);
        fail(res, 403);
        return;
      }
      // An attendee still refused is asked about again: admitted, they
      // stay an attendee for ten more minutes; not any more (the flag
      // turned off, off the list), this session ends. An admission that
      // cannot answer is an outage, as above. One who has become a member
      // or host is upgraded in place.
      if (outcome.kind === 'refused') {
        if (!checked.admitted) {
          await store.destroy(sid);
          res.append('Set-Cookie', clearCookie(HOST_SESSION_COOKIE, HOST_BASE));
          logger.info(
            `Attendee session ended: Meetup member ${session.userId} is no longer admitted`,
          );
          // Pressing a button on a pay page (perhaps another event's than
          // the one they signed in for): back to that page, signed out,
          // where signing in again asks about THAT event. Nothing is
          // written and nobody is re-admitted here: this runs before the
          // CSRF check.
          const again = payPageOfPost(req);
          if (again !== undefined) {
            res.redirect(303, `${again}?again=1`);
            return;
          }
          fail(res, 403);
          return;
        }
      }
      const patch =
        outcome.kind === 'refused'
          ? {}
          : {
              // No longer an attendee: the pay address goes with the role.
              payPath: undefined,
              ...roleOf(outcome),
              discordUserId: DISCORD_ID.test(outcome.discordUserId ?? '')
                ? outcome.discordUserId
                : null,
            };
      if (!(await store.markRoleChecked(sid, session, patch))) {
        signedOut(true);
        return;
      }
      current = { ...session, ...patch, roleCheckedAt: now() };
      if (attendee && outcome.kind !== 'refused') {
        // The sign-in line an attendee's sign-in did not post.
        audit({
          title: 'Host dashboard sign-in',
          description: `Meetup member ${session.userId}, signed in from a pay link, is now a ${current.role} on the host dashboard.`,
        });
        if (SAFE_METHODS.has(req.method) && req.path === '/attendee') {
          res.redirect(303, HOST_BASE);
          return;
        }
      }
    }
    locals(res).session = current;
    locals(res).sid = sid;
    next();
  };

  const protectedRouter = express.Router({ caseSensitive: true });

  /** As the staff dashboard's guard: every check stands alone. */
  protectedRouter.use(async function hostUnsafeMethodGuard(req, res, next) {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const { session } = hostLocals(res);
    // A check-in mark has its own, larger budget, per person and event,
    // and only while check-in is on for them; so has a press on a paid
    // list, per person, while fees are. Everything else, and each of those
    // with its flag off, is counted as it always was.
    const marking = req.method === 'POST' ? CHECKIN_MARK.exec(req.path) : null;
    const [limiter, key] =
      marking && (await checkinFlag(session)) === 'on'
        ? [checkinMarkLimiter, `${session.userId}:${marking[1]}`]
        : req.method === 'POST' &&
            req.path === FEE_PRESS_PATH &&
            (await feePressesOn(session))
          ? [feePressLimiter, session.userId]
          : [actionLimiter, session.userId];
    if (!limiter.take(key)) {
      res.set('Retry-After', String(limiter.retryAfterSec(key)));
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
    next();
  } as RequestHandler);

  /**
   * An attendee's area is smaller still, and checked first: Home sends them
   * to their landing page, and anything not on their own list is refused
   * before the member gate or any page sees the request.
   */
  protectedRouter.use(async function hostAttendeeGate(req, res, next) {
    const { session } = hostLocals(res);
    if (session.role !== 'attendee') {
      next();
      return;
    }
    const safe = SAFE_METHODS.has(req.method);
    if (safe && req.path === '/') {
      res.redirect(303, `${HOST_BASE}/attendee`);
      return;
    }
    // Method and path together: sign-out is theirs as a POST and the
    // landing page as a GET, and neither by any other method.
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    if (
      !ATTENDEE_ROUTES.some(
        (route) => route.method === method && route.path === req.path,
      )
    ) {
      // Leadership who once signed in from a pay link: check-in needs its
      // own sign-in.
      if (
        safe &&
        isCheckinPage(req.originalUrl) &&
        (await leadersMayAsk(session.userId))
      ) {
        const address = encodeURIComponent(req.originalUrl);
        res.redirect(302, `${HOST_BASE}/login?next=${address}`);
        return;
      }
      fail(res, 403);
      return;
    }
    next();
  } as RequestHandler);

  /** A leader session: the check-in routes, which ask Discord again, and sign-out. */
  protectedRouter.use(async function hostLeaderGate(req, res, next) {
    const { session } = hostLocals(res);
    if (
      session.role !== 'leader' ||
      (req.method === 'POST' && req.path === '/logout')
    ) {
      next();
      return;
    }
    const flag = CHECKIN_ROUTE.test(req.path)
      ? await checkinFlag(session)
      : 'off';
    if (flag === 'on') {
      next();
      return;
    }
    // As for a member: a phone keeps a mark answered 503.
    const wait =
      flag === 'unknown' &&
      req.method === 'POST' &&
      CHECKIN_MARK.test(req.path);
    fail(res, wait ? 503 : 403, wait ? undefined : LEADER_ONLY_MESSAGE);
  } as RequestHandler);

  /** A member's area is small: anything else is a host page, refused as today. */
  protectedRouter.use(async function hostMemberGate(req, res, next) {
    const { session } = hostLocals(res);
    if (
      session.role !== 'member' ||
      MEMBER_PATHS.includes(req.path) ||
      OWN_DETAILS_PATHS.includes(req.path)
    ) {
      next();
      return;
    }
    // Someone hosting for the first time, or leadership who never hosted:
    // the check-in routes and nothing more. The routes decide which.
    if (CHECKIN_ROUTE.test(req.path)) {
      const flag = await checkinFlag(session);
      if (flag === 'on') {
        next();
        return;
      }
      if (
        flag === 'unknown' &&
        req.method === 'POST' &&
        CHECKIN_MARK.test(req.path)
      ) {
        fail(res, 503);
        return;
      }
    }
    if (!firstRequestRoute(req) || !deps.firstRequest) {
      fail(res, 403);
      return;
    }
    // Asked on every request and kept nowhere: the steps are the gate.
    let access: 'off' | 'closed' | 'unavailable' | 'open';
    try {
      access = await deps.firstRequest(session);
    } catch {
      access = 'unavailable';
    }
    if (access === 'open') {
      next();
      return;
    }
    // Unread is never open, and never "you may not": try again later.
    fail(res, access === 'unavailable' ? 503 : 403);
  } as RequestHandler);

  protectedRouter.post('/logout', (async (_req, res) => {
    // Clear the cookie first, so the browser forgets it even if the store
    // call below fails.
    forgetSession(res);
    try {
      await (await sessions()).destroy(hostLocals(res).sid);
    } catch (error: unknown) {
      if (!(error instanceof CacheTimeoutError)) {
        throw error;
      }
      // The browser forgot the cookie, but the server may still hold the
      // session: say so, rather than the generic access-check text.
      logger.warn('Host dashboard logout cache timed out');
      send(res, 503, hostLogoutUnconfirmedPage(hostLocals(res).nonce));
      return;
    }
    res.redirect(303, '/host/login');
  }) as RequestHandler);

  protectedRouter.get('/attendee', (_req, res) => {
    const { session, nonce } = hostLocals(res);
    if (session.role !== 'attendee') {
      res.redirect(303, HOST_BASE);
      return;
    }
    send(
      res,
      200,
      attendeeLandingPage(nonce, session.username, session.csrfToken),
    );
  });

  // "Link Discord": a POST (CSRF-checked by the guard), then
  // Discord's sign-in, back to the Discord callback with a link. state.
  // Answers with a page that LINKS to Discord rather than a redirect:
  // browsers apply the host pages' `form-action 'self'` to every redirect
  // after a form POST, so a 303 to discord.com would be blocked.
  protectedRouter.post('/link/discord', (async (_req, res) => {
    if (!deps.members) {
      fail(res, 404);
      return;
    }
    const { session } = hostLocals(res);
    // The link saves the session's username as the Meetup name, so only a
    // Meetup sign-in may start one (a Discord sign-in unlinked since has a
    // Discord name there). The home page shows no button for it either.
    if (session.via !== 'meetup') {
      fail(res, 403);
      return;
    }
    if (session.discordUserId !== null) {
      await refreshStart(res, session.discordUserId);
      return;
    }
    discordContinuePage(res);
  }) as RequestHandler);

  /**
   * "Refresh roles and badges" for a host already linked: Verify again, as
   * the Discord button does. In our server: straight to the Verify steps
   * (kept Meetup token, else the Meetup step). Not in it: Discord's
   * sign-in, which can add them (and must come back as the linked
   * account). At most one refresh per host every 10 minutes.
   */
  async function refreshStart(res: Response, discordUserId: string) {
    const { session } = hostLocals(res);
    if (!deps.runVerify) {
      res.redirect(303, `${HOST_BASE}?link=already`);
      return;
    }
    let inServer: boolean;
    try {
      inServer = deps.isServerMember
        ? await deps.isServerMember(discordUserId)
        : true;
    } catch (error: unknown) {
      logger.warn(
        `Host refresh server check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      res.redirect(303, `${HOST_BASE}?link=error`);
      return;
    }
    if (!inServer) {
      discordContinuePage(res);
      return;
    }
    const stored = await storedMeetupToken(discordUserId, session.userId);
    if (stored) {
      await runAndShow(res, session, discordUserId, stored, undefined, true);
      return;
    }
    meetupHopPage(res, discordUserId, true);
  }

  /** Discord's sign-in for "Link Discord": a page that LINKS to it. */
  function discordContinuePage(res: Response) {
    const { session, sid, nonce } = hostLocals(res);
    const state = `link.${generateState()}.${sessionTag(sid)}`;
    const verifier = generateCodeVerifier();
    // Only Discord's authorize endpoint passes safeHref; anything else is a
    // wiring fault, refused rather than linked.
    const href = safeHref(
      (deps.discordVerifyUrl ?? deps.discord.buildLoginUrl)(state, verifier),
    );
    if (!href) {
      logger.error(
        'Host Discord link start built a sign-in URL safeHref refused',
      );
      fail(res, 500);
      return;
    }
    sealedStart(res, HOST_DISCORD_OAUTH_COOKIE, state, verifier);
    // A linked host comes here from "Refresh roles and badges" when they are
    // not in the server: nothing is left to link.
    const linking = session.discordUserId === null;
    const title = linking
      ? 'Link your Discord account'
      : 'Join our Discord server';
    const steps = linking
      ? html`<ol>
          <li>
            Discord asks you to sign in, and to let us see which account is
            yours and add you to our server.
          </li>
          <li>Meetup confirms your account.</li>
          <li>You come back here, with your roles and badges updated.</li>
        </ol>`
      : html`<p>
          Discord will ask you to sign in, and to let us see which account is
          yours and add you to our server. Then Meetup confirms your account,
          and you get the same roles and badges as pressing Verify in our
          Discord server.
        </p>`;
    send(
      res,
      200,
      hostLayout({
        title,
        nonce,
        user: session,
        current: 'home',
        body: html`<div class="card">
          <h1>${title}</h1>
          ${steps}
          <p><a class="button" href="${href}">Continue to Discord</a></p>
          <p><a href="${localUrl(HOST_BASE)}">Back to home</a></p>
        </div>`,
      }),
    );
  }

  protectedRouter.post('/verify/finish', (async (_req, res) => {
    await finishStart(res);
  }) as RequestHandler);

  deps.pages?.(protectedRouter);

  protectedRouter.use(function hostNotFound(_req, res) {
    fail(res, 404);
  });

  router.use(hostSessionGate as RequestHandler, protectedRouter);

  router.use(function hostErrorHandler(error, _req, res, _next) {
    if (res.headersSent) {
      logger.error(
        `Host dashboard error after the response started: ${String(error)}`,
      );
      res.destroy();
      return;
    }
    if (error instanceof CacheTimeoutError) {
      logger.warn('Host dashboard cache timed out');
      fail(res, 503);
      return;
    }
    if (error instanceof BanListUnreadableError) {
      // Logged where it was read.
      fail(res, 503);
      return;
    }
    const { status, statusCode } = (error ?? {}) as {
      status?: unknown;
      statusCode?: unknown;
    };
    const code = typeof status === 'number' ? status : statusCode;
    if (typeof code === 'number' && code >= 400 && code < 500) {
      logger.warn(`Host dashboard request rejected: ${code}`);
      fail(res, 400);
      return;
    }
    logger.error(
      `Host dashboard route error: ${error instanceof Error ? error.name : 'Error'}`,
    );
    fail(res, 500);
  } as ErrorRequestHandler);

  return router;
}
