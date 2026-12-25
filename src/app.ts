import { Client } from 'discord.js';
import { generateCodeVerifier } from 'arctic';
import express, { ErrorRequestHandler, RequestHandler } from 'express';
import { Logger } from 'tslog';

import { logActivity, logAlert } from './lib/helpers/discordLogger.js';
import { storeMeetupTokens } from './lib/helpers/meetupTokens.js';
import {
  dropConnection,
  findConnection,
  isConnectConfirmState,
  parkConnection,
} from './lib/client/oauth/connectConfirm.js';
import {
  buildMeetupAuthUrl,
  exchangeMeetupCode,
} from './lib/client/oauth/providers.js';
import {
  consumeOAuthState,
  resolveOAuthState,
} from './lib/client/oauth/state.js';
import { DASHBOARD_BASE } from './lib/reports/dashboardPaths.js';
import {
  getAuthLandingPage,
  getDiscordConfirmPage,
} from './templates/authLanding.js';
import { ApplicationCache } from './util/cache.js';
import { allowedRedirectTarget } from './util/redirectTarget.js';
import { dashboardRouterFromEnv } from './web/dashboardDeps.js';
import {
  buildDashboardLoginUrl,
  exchangeDashboardCode,
  fetchDiscordIdentity,
  hostRedirectUri,
} from './web/discordOAuth.js';
import { hostRouterFromEnv } from './web/host/hostDeps.js';
import { HOST_BASE } from './web/host/hostSession.js';
import {
  HOST_MEETUP_COMPLETE_PATH,
  isHostState,
} from './web/host/meetupSignIn.js';
import {
  legacyHostRedirect,
  meetupCallbackForwardBase,
  publicRoutes,
} from './web/publicRoutes.js';
import { siteStyleRoutes } from './web/siteStyle.js';

const logger = new Logger({ name: 'MeetupBot' });

const app = express();
// Heroku's router is one hop: req.ip is the client, for the dashboard rate
// limits. A number, never `true`, which would trust a spoofed X-Forwarded-For.
app.set('trust proxy', 1);
// Before every route: the herokuapp address moves to 1.5genasians.org,
// except the OAuth callbacks and the trampoline.
app.use(legacyHostRedirect());

const strings = {
  expiredState:
    'This link expired or was already used. Please go back to Discord and press the button again.',
  providerDenied:
    'The authorization was cancelled or denied. Please go back to Discord and try again.',
  exchangeFailed:
    'Could not complete the connection. Please go back to Discord and try again.',
  meetupSuccess: 'Connected to Meetup. Heading back to Discord…',
  confirmTitle: 'One more step',
  confirm:
    'Meetup is approved. Now sign in with the Discord account you started from, so we connect the right person.',
  confirmCancelled:
    'The Discord sign-in was cancelled, so nothing was connected yet. You can try again.',
  confirmFailed:
    'Discord did not answer, so nothing was connected yet. Please try again.',
  confirmOtherTitle: 'Different Discord account',
  confirmOther: (name: string) =>
    `You are signed in to Discord as ${name}, but this link was made for another Discord account. ` +
    'Nothing was connected. If the other account is yours too, switch to it and try again.',
  unexpected:
    'Something went wrong on our end. Please go back to Discord and try again in a moment.',
  badRedirect:
    'This link is not valid. Please go back to Discord and try again.',
  notFound:
    'There is nothing at this address. Head back to Discord and press the button again.',
};

const errorPage = (
  res: Parameters<RequestHandler>[1],
  status: number,
  message: string,
) => res.status(status).send(getAuthLandingPage('error', message));

// The express app boots before the Discord client logs in, so index.ts hands
// the client over on ready. Until then (and in unit tests) OAuth reporting is
// a no-op rather than a crash.
let alertClient: Client | undefined;

export function setOAuthAlertClient(client: Client | undefined) {
  alertClient = client;
}

interface OAuthReport {
  description: string;
  title: string;
}

/**
 * Genuine faults in the OAuth chain: the member is stuck and somebody should
 * look. These are invisible otherwise -- the callbacks run outside
 * discordCommandWrapper, so nothing else reports them.
 */
async function reportOAuthFault({ description, title }: OAuthReport) {
  if (!alertClient) {
    return;
  }
  await logAlert(alertClient, {
    title: `Meetup OAuth: ${title}`,
    description,
  });
}

/**
 * Expected, self-healing outcomes -- a stale link re-clicked, a crawler
 * hitting a public route. Recorded, but never worth interrupting anyone.
 */
async function reportOAuthNotice({ description, title }: OAuthReport) {
  if (!alertClient) {
    return;
  }
  await logActivity(alertClient, {
    title: `Meetup OAuth: ${title}`,
    description,
  });
}

/** The Discord sign-in button. Never cached: its address is one person's. */
function sendConfirmPage(
  res: Parameters<RequestHandler>[1],
  status: number,
  link: { codeVerifier: string; state: string },
  message: string,
  title: string = strings.confirmTitle,
) {
  const signInUrl = buildDashboardLoginUrl(
    link.state,
    link.codeVerifier,
    hostRedirectUri(),
  );
  return res
    .status(status)
    .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    .send(getDiscordConfirmPage(signInUrl, { message, title }));
}

export const meetupConnectHandler: RequestHandler = (async (req, res) => {
  const state = String(req.query.state ?? '');
  const record = await resolveOAuthState(state);
  if (!record) {
    await reportOAuthNotice({
      title: 'expired or unknown link',
      description: 'Someone opened a start link whose state is no longer live.',
    });
    return errorPage(res, 400, strings.expiredState);
  }
  return res.redirect(302, buildMeetupAuthUrl(state));
}) as RequestHandler;

/**
 * Sends the browser on to a fixed path on the main origin (where the
 * sign-in's cookies live, even when Meetup came back through the herokuapp
 * address) with only the three parameters
 * Meetup's callback carries, each copied only when it is a single string:
 * no other request input reaches the Location.
 */
function forwardMeetupCallback(
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1],
  path: string,
  state: string,
) {
  const forward = new URLSearchParams({ state });
  for (const name of ['code', 'error'] as const) {
    const value = req.query[name];
    if (typeof value === 'string') {
      forward.set(name, value);
    }
  }
  return res.redirect(
    302,
    `${meetupCallbackForwardBase()}${path}?${forward.toString()}`,
  );
}

export const meetupConnectCallbackHandler: RequestHandler = (async (
  req,
  res,
) => {
  const state = String(req.query.state ?? '');
  if (isHostState(state)) {
    // A host dashboard sign-in: its state lives in a signed cookie on
    // /host/auth, not in Redis, so nothing is read or written here. The
    // host router checks the cookie, then exchanges the code.
    return forwardMeetupCallback(req, res, HOST_MEETUP_COMPLETE_PATH, state);
  }
  const record = await resolveOAuthState(state);
  if (!record) {
    await reportOAuthNotice({
      title: 'expired or unknown link',
      description: 'A callback arrived for a state that is no longer live.',
    });
    return errorPage(res, 400, strings.expiredState);
  }
  if (record.purpose === 'organizer-renew') {
    // The staff dashboard's "Renew organizer login": hand the browser to the
    // dashboard, which checks the session binding, claims the state and
    // exchanges the code. Nothing is consumed or exchanged here.
    return forwardMeetupCallback(
      req,
      res,
      '/dashboard/organizer-login/complete',
      state,
    );
  }
  if (record.purpose === 'staff-link') {
    // A staff member linking their own account on the dashboard, which does
    // the same checks as for the renewal. Before anything is stored.
    return forwardMeetupCallback(
      req,
      res,
      '/dashboard/link/meetup/complete',
      state,
    );
  }
  const userId = record.discordUserId;
  if (req.query.error || !req.query.code) {
    logger.warn(`Meetup authorize denied: ${String(req.query.error)}`);
    await consumeOAuthState(state);
    await reportOAuthFault({
      title: 'authorization denied',
      description: `<@${userId}> did not complete the Meetup authorization (${String(
        req.query.error || 'no code returned',
      )}).`,
    });
    return errorPage(res, 400, strings.providerDenied);
  }
  try {
    const tokens = await exchangeMeetupCode(String(req.query.code));
    // Saved once the member confirms with Discord (confirmConnectionHandler).
    const codeVerifier = generateCodeVerifier();
    const confirmState = await parkConnection({
      codeVerifier,
      discordUserId: userId,
      tokens,
    });
    await consumeOAuthState(state);
    return sendConfirmPage(
      res,
      200,
      { codeVerifier, state: confirmState },
      strings.confirm,
    );
  } catch (error) {
    logger.error(`Meetup token exchange failed: ${String(error)}`);
    await reportOAuthFault({
      title: 'token exchange failed',
      description: `Could not exchange the code for <@${userId}>: ${String(error)}`,
    });
    return errorPage(res, 502, strings.exchangeFailed);
  }
}) as RequestHandler;

/**
 * The last hop of "Connect to Meetup": Discord says who is at the browser
 * that approved on Meetup, and the connection is saved only when that is the
 * member the link was made for. It shares the host site's registered Discord
 * redirect URI and leaves every state that is not its own to the host router.
 */
export const confirmConnectionHandler: RequestHandler = (async (
  req,
  res,
  next,
) => {
  const { code, state } = req.query;
  if (!isConnectConfirmState(state)) {
    next();
    return undefined;
  }
  const pending = await findConnection(state);
  if (!pending) {
    await reportOAuthNotice({
      title: 'expired or unknown link',
      description: 'A Discord confirmation arrived that is no longer live.',
    });
    return errorPage(res, 400, strings.expiredState);
  }
  const { codeVerifier, discordUserId } = pending;
  const link = { codeVerifier, state };
  if (req.query.error || typeof code !== 'string') {
    return sendConfirmPage(res, 400, link, strings.confirmCancelled);
  }
  let identity: { id: string; username: string };
  try {
    identity = await fetchDiscordIdentity(
      await exchangeDashboardCode(code, codeVerifier, hostRedirectUri()),
    );
  } catch (error) {
    logger.warn(`Discord confirmation failed: ${String(error)}`);
    return sendConfirmPage(res, 502, link, strings.confirmFailed);
  }
  if (identity.id !== discordUserId) {
    await reportOAuthNotice({
      title: 'different Discord account',
      description:
        `A Meetup connection started by <@${discordUserId}> was not saved: ` +
        `the browser is signed in to Discord as <@${identity.id}>.`,
    });
    return sendConfirmPage(
      res,
      403,
      link,
      strings.confirmOther(identity.username),
      strings.confirmOtherTitle,
    );
  }
  const cache = await ApplicationCache();
  await storeMeetupTokens(cache, discordUserId, pending.tokens);
  await dropConnection(state);
  return res.send(getAuthLandingPage('success', strings.meetupSuccess));
}) as RequestHandler;

app.get('/connect/meetup', meetupConnectHandler);
app.get('/connect/meetup/callback', meetupConnectCallbackHandler);
// Before the host router, which owns this path for its own sign-ins.
app.get(`${HOST_BASE}/auth/discord/callback`, confirmConnectionHandler);

app.get('/redirect/:url', (req, res) => {
  const decoded = Buffer.from(req.params.url ?? '', 'base64').toString('utf-8');
  const target = allowedRedirectTarget(decoded);
  if (!target) {
    // Never log the decoded value: it is attacker-chosen text.
    logger.warn('Refused /redirect to a target outside the allow-list');
    return errorPage(res, 400, strings.badRedirect);
  }
  Object.entries(req.query).forEach(([key, value]) => {
    target.searchParams.append(key, String(value));
  });
  logger.info(
    `Redirecting to ${target.origin}${target.pathname} [query redacted]`,
  );
  return res.redirect(307, target.toString());
});

app.use(publicRoutes());
// The stylesheet both sites link: public, no session, cached by its hash.
app.use(siteStyleRoutes());
app.use(DASHBOARD_BASE, dashboardRouterFromEnv());
app.use(HOST_BASE, hostRouterFromEnv());

// Any stale or mistyped bot URL should still land the user on a page that
// points back to Discord, never on Express's default 404.
app.use((_req, res) => {
  res.status(404).send(getAuthLandingPage('error', strings.notFound));
});

// Express 5 forwards rejected async handler promises here. Anything that
// escapes a handler (e.g. the cache being unreachable) must still land the
// user on the branded page with a way back to Discord, never on Express's
// stack-trace page.
export const appErrorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  _next,
) => {
  if (res.headersSent) {
    // A response already under way: no second status line.
    logger.error(
      `Unhandled route error after the response started: ${String(error)}`,
    );
    res.destroy();
    return;
  }
  logger.error(`Unhandled OAuth route error: ${String(error)}`);
  void reportOAuthFault({
    title: 'unhandled route error',
    description: `An OAuth route threw before it could report a specific cause: ${String(error)}`,
  });
  res.status(500).send(getAuthLandingPage('error', strings.unexpected));
};
app.use(appErrorHandler);

export default app;
