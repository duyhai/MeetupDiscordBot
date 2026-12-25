/**
 * "Check-in reminders" in the account menu: whether the "check-in is open"
 * message comes on Discord, and the one button that changes it. For hosts
 * and first-time hosts the check-in switch includes; for anyone else there
 * is no menu line and no page. The same choice as the button under the
 * message itself (src/buttonMenu/checkinReminders.ts).
 */
import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import type { CheckinAsked } from '../../lib/checkin/entry.js';
import {
  REMINDERS_ON,
  STOP_REMINDERS,
} from '../../lib/checkin/reminderWords.js';
import type { DecidingFeatureService } from '../../lib/features/service.js';
import { withDeadline } from '../../util/deadline.js';
import { SafeHtml, html, localUrl, pageLink } from '../html.js';
import { checkinWho } from './checkinHome.js';
import { REMINDERS_PAGE, REMINDERS_TITLE } from './checkinKit.js';
import { hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE, HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

/** The longest the page waits for its reads together, or for the save. */
const DEADLINE_MS = 3_000;

export interface CheckinReminderDeps {
  /** `decide`, not `enabled`: the page's own question. */
  features: Pick<DecidingFeatureService, 'decide'>;
  store: () => Promise<{
    stopped(meetupMemberId: string): Promise<boolean>;
    choose(meetupMemberId: string, stopped: boolean): Promise<void>;
  }>;
  /** The Discord account linked to a member now; a session may be older. */
  linkedDiscordId: (meetupMemberId: string) => Promise<string | undefined>;
  deadlineMs?: number;
}

/** `fn`'s answer, or undefined, and one line in the log, when it fails. */
async function tried<T>(
  deps: Pick<CheckinReminderDeps, 'deadlineMs'>,
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await withDeadline(deps.deadlineMs ?? DEADLINE_MS, fn);
  } catch (error: unknown) {
    logger.warn(
      `Check-in reminders, ${what}: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

type State = 'on' | 'off' | 'unlinked';

/** What just happened, as the address after a press says it. */
const DONE = { stopped: 'off', on: 'on' } as const;
const FAILED = 'error';

function notice(
  { saved, choice }: Request['query'],
  state: State | undefined,
): SafeHtml | '' {
  // A save that was given up on may still have landed: only the other state,
  // read now, says that it did not.
  if (
    saved === FAILED &&
    ((choice === 'stop' && state === 'on') ||
      (choice === 'on' && state === 'off'))
  ) {
    return html`<div class="note attn">
      That did not save, so nothing changed. Please try again.
    </div>`;
  }
  // Said only while it is so: the address may be an old one.
  if (saved === 'stopped' && state === DONE.stopped) {
    return html`<div class="note">Reminders stopped.</div>`;
  }
  if (saved === 'on' && state === DONE.on) {
    return html`<div class="note">Reminders are back on.</div>`;
  }
  return '';
}

const csrf = (session: HostSession) =>
  html`<input type="hidden" name="_csrf" value="${session.csrfToken}" />`;

const ONLY_CHECKIN = html`<p class="muted small">
  This is only for check-in. Messages about your host and co-host requests keep
  coming.
</p>`;

function setting(state: State, session: HostSession): SafeHtml {
  if (state === 'unlinked') {
    // As on Home: only a Meetup sign-in with no Discord account can start it.
    const verify =
      session.via === 'meetup' && session.discordUserId === null
        ? html`<form
            method="post"
            action="${localUrl(`${HOST_BASE}/link/discord`)}"
          >
            ${csrf(session)}
            <button type="submit">Link your Discord account</button>
          </form>`
        : '';
    return html`<p>
        These reminders come on Discord. Your Meetup account is not linked to
        Discord yet, so you do not get them.
      </p>
      <p>Check-in still shows on Home.</p>
      ${verify}`;
  }
  const action = localUrl(REMINDERS_PAGE);
  return state === 'on'
    ? html`<p><span class="badge ok">On</span></p>
        <p>
          One hour before an event you host or co-host starts, we send you a
          private Discord message with a button to open check-in.
        </p>
        <form method="post" action="${action}">
          ${csrf(session)}
          <button type="submit" class="ghost" name="choice" value="stop">
            ${STOP_REMINDERS}
          </button>
        </form>
        ${ONLY_CHECKIN}`
    : html`<p><span class="badge neutral">Off</span></p>
        <p>
          We do not send you a Discord message when check-in opens. Check-in
          still shows on Home.
        </p>
        <form method="post" action="${action}">
          ${csrf(session)}
          <button type="submit" name="choice" value="on">
            ${REMINDERS_ON}
          </button>
        </form>
        ${ONLY_CHECKIN}`;
}

function showPage(
  res: Response,
  state: State | undefined,
  query: Request['query'],
) {
  const { session } = hostLocals(res);
  hostPage(res, {
    title: REMINDERS_TITLE,
    current: 'reminders',
    status: state === undefined ? 503 : 200,
    body: html`<div class="card">
      <h1>${REMINDERS_TITLE}</h1>
      ${notice(query, state)}
      ${
        state === undefined
          ? html`<p>
              We cannot see your choice right now. Please try again in a few
              minutes.
            </p>`
          : setting(state, session)
      }
    </div>`,
  });
}

/**
 * What the menu on every page after this one asks: whether to show the
 * line. Register it before every page that shows the menu.
 */
export function askCheckin(
  router: express.Router,
  deps: Pick<CheckinReminderDeps, 'features' | 'deadlineMs'>,
): void {
  router.use((async (_req, res, next) => {
    const { session } = hostLocals(res);
    // Once per request, kept for the menu and for Home. Unreadable shows
    // nothing, and Home is told that it is not a "no".
    const from = Date.now();
    const answer =
      session.role === 'attendee'
        ? false
        : await tried(deps, 'switch not read', () =>
            deps.features.decide('check-in', checkinWho(session)),
          );
    const asked: CheckinAsked = {
      on: answer === true,
      unread: answer === undefined,
      tookMs: Date.now() - from,
    };
    res.locals.checkinAsked = asked;
    next();
  }) as RequestHandler);
}

/** The page itself. Needs askCheckin before it: without it there is no page. */
export function registerCheckinReminders(
  router: express.Router,
  deps: CheckinReminderDeps,
): void {
  /** For anyone check-in is Off for, this address does not exist. */
  const included: RequestHandler = (_req, res, next) => {
    next(hostLocals(res).showCheckin ? undefined : 'route');
  };
  const PATH = REMINDERS_PAGE.slice(HOST_BASE.length);

  router.get(PATH, included, (async (req, res) => {
    const { session } = hostLocals(res);
    const state = await tried(
      deps,
      'choice not read',
      async (): Promise<State> => {
        const [linked, stopped] = await Promise.all([
          deps.linkedDiscordId(session.userId),
          deps.store().then((store) => store.stopped(session.userId)),
        ]);
        if (linked === undefined) {
          return 'unlinked';
        }
        return stopped ? 'off' : 'on';
      },
    );
    showPage(res, state, req.query);
  }) as RequestHandler);

  router.post(PATH, included, (async (req, res) => {
    const { session } = hostLocals(res);
    const choice = (req.body as { choice?: unknown } | undefined)?.choice;
    if (choice !== 'stop' && choice !== 'on') {
      res.redirect(303, REMINDERS_PAGE);
      return;
    }
    const saved = await tried(deps, 'choice not saved', async () => {
      await (await deps.store()).choose(session.userId, choice === 'stop');
      return choice === 'stop' ? 'stopped' : 'on';
    });
    res.redirect(
      303,
      pageLink(
        REMINDERS_PAGE,
        saved === undefined ? { saved: FAILED, choice } : { saved },
      ).href,
    );
  }) as RequestHandler);
}
