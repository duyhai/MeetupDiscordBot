import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  DASHBOARD_PATHS,
  monthPath,
  workspaceRowPath,
} from '../../lib/reports/dashboardPaths.js';
import { pacificToday } from '../../lib/helpers/suspensionList.js';
import { Period } from '../../lib/reports/period.js';
import {
  LeadershipRefusal,
  WorkspaceActionCode,
  WorkspaceActionResult,
  WorkspaceSyncCode,
  leadershipRefusalEntry,
  postWithoutWaiting,
  validateActionFields,
} from '../../lib/workspace/service.js';
import {
  TRANSITION_RULES,
  isLeadershipOnly,
  normalizeNote,
} from '../../lib/workspace/transitions.js';
import {
  WORKSPACE_ACTIONS,
  WorkspaceAction,
} from '../../lib/workspace/types.js';
import { WorkspaceDeadlineError, withDeadline } from '../../util/deadline.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import {
  dashboardPage,
  notFound,
  parseRowId,
  parseWorkspaceMonth,
} from '../pageKit.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { suspensionRefusal } from '../suspensionNow.js';
import type { AccessCheck } from '../roleGate.js';
import { PAGE_SIZE } from '../paging.js';
import type { DashboardPageDeps } from './dashboardPages.js';

const logger = new Logger({ name: 'dashboard' });

/**
 * At most one Leadership refusal post per user per this window, like the
 * router's refusedAuditLimiter: a Moderator (or a script) repeating a
 * refused POST cannot flood the moderation log. Every refusal still
 * answers with its redirect. In-process, so per dyno.
 */
export const WORKSPACE_REFUSAL_POST_WINDOW_MS = 60_000;

/**
 * How long an action's service call or a sync may run before the route
 * answers 'error'. With the Leadership check's deadline it stays inside
 * Heroku's 30 s router timeout (H12). A call still running is left to
 * finish or fail unobserved: its transaction commits or rolls back whole,
 * and a retry after a late commit is refused as stale.
 */
export const WORKSPACE_REQUEST_DEADLINE_MS = 20_000;

/** How long the live Leadership check may take; past it, Discord counts as unreachable. */
export const LEADERSHIP_CHECK_DEADLINE_MS = 5_000;

export { WorkspaceDeadlineError, withDeadline };

/** The live Leadership check's answer for a page (see leadershipOf). */
export type LeadershipAnswer = 'leader' | 'not-leader' | 'unreachable';

/**
 * The live 1.5 Leadership Team check for a GET page, under
 * LEADERSHIP_CHECK_DEADLINE_MS. A failure or timeout is 'unreachable', which
 * pages treat as "not Leadership" (fail closed). It only decides what a
 * page shows; each POST runs its own check, which is the authority.
 */
export async function leadershipOf(
  isLeadership: AccessCheck,
  userId: string,
): Promise<LeadershipAnswer> {
  try {
    return (await withDeadline(LEADERSHIP_CHECK_DEADLINE_MS, () =>
      isLeadership(userId),
    )) === true
      ? 'leader'
      : 'not-leader';
  } catch (error: unknown) {
    logger.warn(
      `Dashboard Leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return 'unreachable';
  }
}

/**
 * Every code a workspace POST can send back in `?result=`. 'stale' and
 * 'not-found' are answered in place (409, 404) and never redirect.
 * 'suspension-overlap' is the service's 'already-suspended' without a
 * record to link; 'out-of-order' goes back to the confirm page, which reads
 * the member's records and sets its earliest date; 'not-leadership' and
 * 'leadership-unavailable' are the live Leadership check's refusals.
 */
export type WorkspaceResultCode =
  | Exclude<WorkspaceActionCode, 'stale' | 'not-found'>
  | 'suspension-overlap'
  | 'not-leadership'
  | 'leadership-unavailable'
  | 'error'
  | 'day-changed'
  | 'marks-changed'
  | 'needs-answer'
  | WorkspaceSyncCode;

/** Fixed text per code. Nothing from the request or the database is ever shown. */
export const WORKSPACE_RESULT_MESSAGES = {
  done: 'Saved.',
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'not-allowed':
    'That action is not available for this card right now. Reload the page.',
  'wrong-classification': 'That action does not apply to this kind of case.',
  'not-in-report':
    'This member is no longer in the latest report, so they cannot be warned or suspended from here.',
  'note-required': 'Add a note saying why, then try again.',
  'note-too-long':
    'That note is too long (notes up to 2000 characters, void reasons up to 500).',
  'no-earlier-status': 'This card has no earlier status to go back to.',
  'already-suspended':
    'This member already has a suspension dated in this month or the next. Link it from the card instead of recording another.',
  'suspension-overlap':
    'This member already has a live suspension covering some of those days. Nothing was recorded.',
  // The confirm page names the date from the member's own records.
  'out-of-order':
    "This member already has a later suspension. A new one can't be dated before it. Nothing was recorded.",
  'record-unavailable':
    "That suspension record cannot be linked or voided here (voided, someone else's, or already on another card).",
  'bad-date':
    'Pick a suspension date from the first of the month through today.',
  banned: 'This member is banned.',
  'not-leadership':
    'Only the 1.5 Leadership Team can record, link or void a suspension. Nothing was changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
  error: 'That did not save. Please try again in a minute.',
  'day-changed':
    'The day changed since you opened this; check the length for today. Nothing was recorded.',
  'marks-changed':
    'Too few no-shows count now for a suspension from this month: one was forgiven or decided since this report. ' +
    'Nothing was recorded. The card updates in about 15 minutes.',
  'needs-answer':
    'Our site and Meetup disagree about a no-show this suspension depends on. ' +
    'The Leadership Team needs to answer that first. Nothing was recorded.',
  synced: 'The workspace was updated from the stored report.',
  current: 'The workspace already matches the stored report.',
  older: 'A newer report is already in the workspace.',
  'no-report':
    'This month has no stored no-show report yet. Use "Refresh from Meetup" first.',
  malformed:
    'The stored report could not be read. The build alerts have the details.',
  'not-eligible': 'This month has no workspace.',
} as const satisfies Record<WorkspaceResultCode, string>;

const isResultCode = (code: unknown): code is WorkspaceResultCode =>
  typeof code === 'string' && Object.hasOwn(WORKSPACE_RESULT_MESSAGES, code);

/** The codes that report something done or already in order: a blurple notice; every other code needs a person (coral). */
const WORKSPACE_RESULT_INFO: ReadonlySet<WorkspaceResultCode> = new Set([
  'done',
  'synced',
  'current',
  'older',
]);

/**
 * Fixed text for a known code; anything else in the query renders nothing
 * (never echoed). `answerUrl`: where the reader can answer a no-show that
 * 'needs-answer' is about, for leadership only.
 */
export function workspaceResultNotice(
  code: unknown,
  answerUrl?: string,
): SafeHtml | '' {
  if (!isResultCode(code)) {
    return '';
  }
  if (code === 'needs-answer' && answerUrl !== undefined) {
    return html`<p class="note attn">
      ${WORKSPACE_RESULT_MESSAGES[code]}
      <a href="${localUrl(answerUrl)}">See marks that differ</a>
    </p>`;
  }
  return WORKSPACE_RESULT_INFO.has(code)
    ? html`<p class="note info">${WORKSPACE_RESULT_MESSAGES[code]}</p>`
    : html`<p class="note attn">${WORKSPACE_RESULT_MESSAGES[code]}</p>`;
}

/** One form field as a string; a missing or repeated field (an array) is undefined. */
function field(
  body: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const value = body?.[name];
  return typeof value === 'string' ? value : undefined;
}

const isAction = (value: unknown): value is WorkspaceAction =>
  typeof value === 'string' &&
  (WORKSPACE_ACTIONS as readonly string[]).includes(value);

/**
 * The form checks that need no database: a code to refuse with, or
 * undefined when the service may run. Version, date and record id are the
 * service's own validator; the service runs it again.
 */
function formRefusal(
  action: WorkspaceAction,
  body: Record<string, unknown> | undefined,
  period: Period,
  now: Date,
): WorkspaceResultCode | undefined {
  const checked = validateActionFields(
    action,
    {
      version: field(body, 'version'),
      date: field(body, 'date'),
      recordId: field(body, 'recordId'),
    },
    period,
    now,
  );
  if (checked.ok === false) {
    return checked.code;
  }
  const rule = TRANSITION_RULES[action];
  const note = field(body, 'note');
  if (
    rule.note !== 'ignored' &&
    note !== undefined &&
    Array.from(normalizeNote(note)).length > rule.noteMax
  ) {
    return 'note-too-long';
  }
  return undefined;
}

/** What the service's answer redirects as. */
function resultCode(result: WorkspaceActionResult): WorkspaceResultCode {
  if (result.code === 'already-suspended') {
    // With a record to link: the card offers it. Without: an overlap.
    return result.existing ? 'already-suspended' : 'suspension-overlap';
  }
  return isResultCode(result.code) ? result.code : 'error';
}

/** How long a redirect waits for the card's page before leaving it out. */
export const ROW_PAGE_DEADLINE_MS = 2_000;

/**
 * Which page of its month a card is on now (listRows' order, PAGE_SIZE a
 * page): 'unknown' when the month has no such row, 'failed' when the read
 * failed or ran past ROW_PAGE_DEADLINE_MS. Never rejects.
 */
export async function actedCardPage(
  workspace: DashboardPageDeps['workspace'],
  period: Period,
  rowId: number,
): Promise<number | 'unknown' | 'failed'> {
  try {
    const pos = await withDeadline(ROW_PAGE_DEADLINE_MS, async () =>
      (await workspace()).rowPosition(period, rowId),
    );
    if (pos === undefined) {
      return 'unknown';
    }
    return Number.isSafeInteger(pos) && pos > 0
      ? Math.ceil(pos / PAGE_SIZE)
      : 'failed';
  } catch (error: unknown) {
    logger.warn(
      `Workspace card position failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return 'failed';
  }
}

/** The month URL for one card on a known page: `row` opens its section and marks it, and #acted. */
export function actedCardUrl(
  period: Period,
  rowId: number,
  page: number,
  result?: unknown,
): string {
  const query = [
    isResultCode(result) ? `result=${result}` : '',
    page > 1 ? `page=${page}` : '',
    `row=${rowId}`,
  ]
    .filter(Boolean)
    .join('&');
  return `${monthPath(DASHBOARD_PATHS.workspaceMonth, period)}?${query}#acted`;
}

/**
 * The month URL that lands on one card: its current page, `row` and
 * #acted. Without the position (unknown, or the read failed or was slow)
 * the page is left out; the month page then looks the card up again and
 * sends the reader on to its page (registerWorkspaceRoutes). Never rejects.
 */
export async function actedCardPath(
  workspace: DashboardPageDeps['workspace'],
  period: Period,
  rowId: number,
  result?: WorkspaceResultCode,
): Promise<string> {
  const page = await actedCardPage(workspace, period, rowId);
  return actedCardUrl(
    period,
    rowId,
    typeof page === 'number' ? page : 1,
    result,
  );
}

/** The 409 page: Nothing saved, and a link back to that card where it is now. No result notice. */
function stalePage(res: Response, back: string): void {
  dashboardPage(res, {
    title: 'Card changed',
    status: 409,
    body: html`<div class="card">
      <h1>Someone just updated this card</h1>
      <p>
        Nothing was saved. Reload the workspace to see the change, then try
        again.
      </p>
      <p>
        <a href="${localUrl(back)}">Reload the workspace</a>
      </p>
    </div>`,
  });
}

/**
 * POST /dashboard/no-shows/:period/rows/:rowId (one row action, `action` in
 * the form) and POST /dashboard/no-shows/:period/sync. CSRF, Origin,
 * Sec-Fetch-Site and the per-user action rate limit are the router's
 * unsafe-method guard, which runs before these handlers; nothing here adds
 * its own. Recording, linking and voiding a suspension also need the 1.5
 * Leadership Team role, asked of Discord live on every request.
 */
export function registerWorkspaceActionRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    | 'now'
    | 'workspaceActions'
    | 'isLeadership'
    | 'workspace'
    | 'snapshots'
    | 'noShowMarks'
  >,
): void {
  const refusalPosts = new FixedWindowLimiter(
    1,
    WORKSPACE_REFUSAL_POST_WINDOW_MS,
    () => deps.now().getTime(),
  );
  router.post(DASHBOARD_PATHS.workspaceRow, (async (req, res) => {
    const now = deps.now();
    const period = parseWorkspaceMonth(req.params.period, now);
    const rowId = parseRowId(req.params.rowId);
    if (period === undefined || rowId === undefined) {
      notFound(res);
      return;
    }
    // Back to the card acted on, on the page it is on now: `row` (a parsed
    // id) opens its section and marks its heading with the fixed id #acted
    // lands on.
    const back = async (code: WorkspaceResultCode) => {
      res.redirect(
        303,
        await actedCardPath(deps.workspace, period, rowId, code),
      );
    };
    const body = req.body as Record<string, unknown> | undefined;
    const action = field(body, 'action');
    if (!isAction(action)) {
      await back('invalid');
      return;
    }
    const { session } = dashboardLocals(res);
    let leadershipConfirmed = false;
    if (isLeadershipOnly(action)) {
      // Live, on every request: the session's cached roles (which only
      // decide what the page shows) are never the authority here.
      let why: LeadershipRefusal | undefined;
      try {
        why =
          (await withDeadline(LEADERSHIP_CHECK_DEADLINE_MS, () =>
            deps.isLeadership(session.userId),
          )) === true
            ? undefined
            : 'not-leadership';
      } catch (error: unknown) {
        logger.warn(
          `Dashboard Leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        why = 'discord-unreachable';
      }
      if (why !== undefined) {
        // Nothing is written: the moderation log is this refusal's only
        // audit, throttled per user.
        if (refusalPosts.take(session.userId)) {
          postWithoutWaiting(
            deps.workspaceActions,
            leadershipRefusalEntry(period, rowId, action, session.userId, why),
          );
        }
        await back(
          why === 'not-leadership'
            ? 'not-leadership'
            : 'leadership-unavailable',
        );
        return;
      }
      leadershipConfirmed = true;
    }
    // The confirm step: a record request that did not come from the
    // confirm page shows it instead.
    if (action === 'record_suspension' && field(body, 'confirm') !== 'yes') {
      res.redirect(303, workspaceRowPath(period, rowId, 'suspend'));
      return;
    }
    // The Suspend member pop-up dates its form the day it was rendered and
    // says "Dated today". Opened before midnight Pacific and sent after, it
    // would record yesterday: show the confirm page for today instead, so
    // the length and fee are read fresh before anything is recorded.
    if (
      action === 'record_suspension' &&
      field(body, 'from') === 'popup' &&
      field(body, 'date') !== pacificToday(now)
    ) {
      res.redirect(
        303,
        `${workspaceRowPath(period, rowId, 'suspend')}?result=day-changed`,
      );
      return;
    }
    const refusal = formRefusal(action, body, period, now);
    if (refusal !== undefined) {
      await back(refusal);
      return;
    }
    let result: WorkspaceActionResult;
    try {
      const { noShowMarks } = deps;
      if (action === 'record_suspension' && noShowMarks) {
        const refused = await withDeadline(
          WORKSPACE_REQUEST_DEADLINE_MS,
          async () => {
            // Off: nothing more is read than before.
            if (!(await noShowMarks.on())) {
              return undefined;
            }
            const row = await (await deps.workspace()).getRow(period, rowId);
            // Without a row, the action itself says so.
            return row && suspensionRefusal(deps, period, row.memberId);
          },
        );
        if (refused) {
          await back(refused);
          return;
        }
      }
      result = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, () =>
        deps.workspaceActions.perform({
          period,
          rowId,
          // Always the session's user, never a form field.
          actor: session.userId,
          action,
          version: field(body, 'version'),
          note: field(body, 'note'),
          date: field(body, 'date'),
          recordId: field(body, 'recordId'),
          // Set only after this request's own live check passed.
          ...(leadershipConfirmed && { leadershipConfirmed: true }),
        }),
      );
    } catch (error: unknown) {
      logger.warn(
        `Dashboard workspace action failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      await back('error');
      return;
    }
    if (result.code === 'stale') {
      stalePage(res, await actedCardPath(deps.workspace, period, rowId));
      return;
    }
    if (result.code === 'not-found') {
      notFound(res);
      return;
    }
    if (result.code === 'out-of-order') {
      // Only the fixed code: the confirm page finds the record itself.
      res.redirect(
        303,
        `${workspaceRowPath(period, rowId, 'suspend')}?result=out-of-order`,
      );
      return;
    }
    await back(resultCode(result));
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.workspaceSync, (async (req, res) => {
    const period = parseWorkspaceMonth(req.params.period, deps.now());
    if (period === undefined) {
      notFound(res);
      return;
    }
    let code: WorkspaceResultCode;
    try {
      const synced = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, () =>
        deps.workspaceActions.sync(period),
      );
      code = isResultCode(synced) ? synced : 'error';
    } catch (error: unknown) {
      logger.warn(
        `Dashboard workspace sync failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      code = 'error';
    }
    res.redirect(
      303,
      `${monthPath(DASHBOARD_PATHS.workspaceMonth, period)}?result=${code}`,
    );
  }) as RequestHandler);
}
