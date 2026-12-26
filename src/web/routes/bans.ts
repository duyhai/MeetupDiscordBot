import express, { Request, RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { BAN_CSV_ERROR_TEXT, BanCsvError } from '../../lib/bans/banCsv.js';
import type { BanResultCode } from '../../lib/bans/service.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import { sniffImageType } from '../images.js';
import { BAN_EVENTS_AFTER, type BanEvents } from '../../lib/bans/events.js';
import { BanState } from '../../lib/bans/types.js';
import { pacificToday } from '../../lib/helpers/suspensionList.js';
import {
  dashboardPage,
  load,
  loadOptional,
  notFound,
  parseRowId,
  unavailable,
} from '../pageKit.js';
import { PAGE_SIZE, parsePage } from '../paging.js';
import { loadStaffNames } from '../staffNames.js';
import {
  BAN_REFERENCE_MAX,
  BAN_REFERENCE_SHOW,
  banReferenceBody,
} from './banReference.js';
import { identityCheckNotice, isBanIdentities } from './banOtherAccounts.js';
import { type BanStep, banNextSteps } from './banStep.js';
import {
  type BanKept,
  type BanOpen,
  banNotFoundNotice,
  banOpenFor,
  banResultNotice,
  banStaffIds,
  banStep,
  bannedTabBody,
  bannedTabPath,
  isBanRow,
  keptToCopy,
  parseBanLink,
  parseBanShow,
} from './bannedTab.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import { LeadershipDisplayCache } from './workspace.js';
import { leadershipOf, withDeadline } from './workspaceActions.js';

export { BAN_RESULT_MESSAGES, banResultNotice } from './bannedTab.js';

const logger = new Logger({ name: 'dashboard' });

/**
 * How long a ban POST's service call may run before the route answers
 * 'error'. With the Leadership check's 5 s it stays inside Heroku's 30 s
 * router timeout. A call still running is left to finish or fail
 * unobserved: its transaction commits or rolls back whole.
 */
export const BAN_REQUEST_DEADLINE_MS = 20_000;

/**
 * How long the page that answers a refused form may read the list, instead
 * of a page's usual 10 s: after the role check (5 s), a service call that
 * ran to its deadline (20 s) and the staff names (1.5 s), the answer still
 * beats Heroku's 30 s router timeout, so the text is not lost with it.
 */
export const BAN_REFUSED_LOAD_MS = 2_500;

/** What is left to do after a ban is read in this long, or said to be unknown. */
export const BAN_NEXT_STEPS_MS = 3_000;

/** At most this many refused rows are listed; the rest are counted. */
const IMPORT_ERRORS_SHOWN = 10;

/** True when any of the named fields came more than once (an array). */
const anyRepeated = (
  body: Record<string, unknown> | undefined,
  names: string[],
): boolean => names.some((name) => Array.isArray(body?.[name]));

/** One form field as a string; missing (or not a string) is undefined. */
function text(
  body: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const value = body?.[name];
  return typeof value === 'string' ? value : undefined;
}

/** The import refusal's notice: fixed text per error, with its row number only. */
function importRefusalNotice(errors: BanCsvError[]): SafeHtml {
  const shown = errors.slice(0, IMPORT_ERRORS_SHOWN);
  const more = errors.length - shown.length;
  return html`<div class="note attn">
    <p>Nothing was imported.</p>
    <ul>
      ${shown.map((error) => {
        const message =
          BAN_CSV_ERROR_TEXT[error.code] ?? BAN_CSV_ERROR_TEXT.unreadable;
        return Number.isSafeInteger(error.row)
          ? html`<li>Row ${Number(error.row)}: ${message}</li>`
          : html`<li>${message}</li>`;
      })}
    </ul>
    ${more > 0 ? html`<p>…and ${more} more</p>` : ''}
  </div>`;
}

/** What one render of the Banned page shows besides the rows it reads. */
export interface BannedPageRender {
  show: BanState;
  page: number;
  notice: SafeHtml | '';
  /** Whether to show the forms: a display answer, never the authority. */
  leader: Promise<boolean> | boolean;
  status?: number;
  /** The pop-up the notice belongs to (a refused submit); see BannedTabView.open. */
  open?: BanOpen;
  /** The ban a link asked for: `show` and `page` are then the ones it is on. */
  linked?: number;
  /** What a refused form held; see BannedTabView.kept. */
  kept?: BanKept;
  /** See BannedTabView.notActive. */
  notActive?: boolean;
  /** What is left to do after a ban, under the notice; never rejects. */
  steps?: Promise<SafeHtml | ''>;
  /** See BannedTabView.step; `kept` is then given too. */
  step?: BanStep;
}

/**
 * The Banned page (Member moderation → Banned): the ban rows and counts
 * under the page deadline (a failure is the 503 page). With `kept` the
 * list matters less than the text: a short deadline, and a failure still
 * answers with the notice and what was typed.
 */
export async function renderBannedPage(
  res: Response,
  deps: Pick<DashboardPageDeps, 'now' | 'bans' | 'staffNames'>,
  view: BannedPageRender,
): Promise<void> {
  const { kept, linked } = view;
  const today = pacificToday(deps.now());
  const read = async () => {
    const bans = await deps.bans();
    const place = linked === undefined ? undefined : await bans.placeOf(linked);
    const show = place?.state ?? view.show;
    const page = place ? Math.floor(place.index / PAGE_SIZE) + 1 : view.page;
    const [banCounts, rows] = await Promise.all([
      bans.countByState(),
      bans.listPage({
        state: show,
        offset: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
      }),
    ]);
    return {
      show,
      page,
      banCounts,
      rows,
      // One read for the whole page of bans.
      identities: await bans.identitiesOf(rows.map((row) => row.id)),
    };
  };
  // This list page, for an answer to a POST: a state and a page number only.
  const address = localUrl(bannedTabPath({ show: view.show, page: view.page }));
  const [loaded, leader, steps] = await Promise.all([
    loadOptional('Bans', read, kept && BAN_REFUSED_LOAD_MS),
    view.leader,
    view.steps ?? '',
  ]);
  const notice = html`${view.notice}${steps}`;
  const withoutList = () => {
    if (kept === undefined) {
      // What was just saved is said even when the list cannot be read.
      unavailable(res, 'Bans', notice);
      return;
    }
    if (view.step) {
      // The list does not matter here: the step works without it.
      const { title, body } = banStep({
        step: view.step,
        kept,
        csrf: dashboardLocals(res).session.csrfToken,
        // No list to say which page it is on: back to the first one.
        place: '',
        show: 'active',
        page: 1,
      });
      dashboardPage(res, {
        title: 'Banned members',
        status: view.status ?? 503,
        address,
        body: html`<div class="card">
          <h1>${title}</h1>
          ${body}
        </div>`,
      });
      return;
    }
    dashboardPage(res, {
      title: 'Banned members',
      status: view.status ?? 503,
      address,
      body: html`<div class="card">
        <h1>Banned members</h1>
        ${view.notice}${keptToCopy(kept, view.notActive)}
        <p>
          <a href="${address}">Back to the list</a>
        </p>
      </div>`,
    });
  };
  if (!loaded.ok) {
    withoutList();
    return;
  }
  const { show, page, banCounts, rows, identities } = loaded.value;
  if (
    !Array.isArray(rows) ||
    !rows.every((row) => isBanRow(row, show)) ||
    !isBanIdentities(identities)
  ) {
    withoutList();
    return;
  }
  const staffNames = await loadStaffNames(
    deps.staffNames,
    banStaffIds(rows, identities),
  );
  const missing =
    linked !== undefined && !rows.some((row) => row.id === linked);
  dashboardPage(res, {
    title: 'Banned members',
    ...(view.status !== undefined && { status: view.status }),
    ...(kept !== undefined && { address }),
    // The photo forms' script, only where they render (Leadership, display).
    ...(leader && show === 'active' && { script: 'bans' as const }),
    body: html`<div class="card">
      ${bannedTabBody({
        show,
        rows,
        counts: banCounts,
        page,
        notice: missing
          ? banNotFoundNotice(linked)
          : view.steps === undefined
            ? view.notice
            : notice,
        leader,
        csrf: dashboardLocals(res).session.csrfToken,
        today,
        staffNames,
        identities,
        ...(view.open !== undefined && { open: view.open }),
        ...(linked !== undefined && { linked }),
        ...(kept !== undefined && { kept }),
        notActive: view.notActive === true,
        ...(view.step !== undefined && { step: view.step }),
      })}
    </div>`,
  });
}

/**
 * The Banned page's Reference view (1.5 Leadership Team; the caller has
 * checked): every active ban, read 50 at a time, one read after another
 * (the dashboard pool is small), up to BAN_REFERENCE_MAX and stopping at
 * the first short page; under the page deadline (a failure is the 503
 * page). Reads only what the Active list reads, takes nothing from the
 * query string, and logs nothing.
 */
export async function renderBanReferencePage(
  res: Response,
  deps: Pick<DashboardPageDeps, 'bans'>,
): Promise<void> {
  const loaded = await load(res, 'Bans', async () => {
    const bans = await deps.bans();
    const page = (offset: number) =>
      bans.listPage({ state: 'active', offset, limit: PAGE_SIZE });
    const [banCounts, first] = await Promise.all([
      bans.countByState(),
      page(0),
    ]);
    const want = Math.min(Number(banCounts.active) || 0, BAN_REFERENCE_MAX);
    const pages = [first];
    for (
      let offset = PAGE_SIZE;
      offset < want &&
      Array.isArray(pages[pages.length - 1]) &&
      pages[pages.length - 1].length === PAGE_SIZE;
      offset += PAGE_SIZE
    ) {
      // eslint-disable-next-line no-await-in-loop -- one read at a time, on purpose
      pages.push(await page(offset));
    }
    // A ban recorded between two reads shifts the rows: keep each ban once.
    const byId = new Map(pages.flat().map((row) => [row.id, row]));
    const rows = [...byId.values()].slice(0, BAN_REFERENCE_MAX);
    return {
      banCounts,
      rows,
      identities: await bans.identitiesOf(rows.map((row) => row.id)),
    };
  });
  if (!loaded.ok) {
    return;
  }
  const { banCounts, rows, identities } = loaded.value;
  if (
    !rows.every((row) => isBanRow(row, 'active')) ||
    !isBanIdentities(identities)
  ) {
    unavailable(res, 'Bans');
    return;
  }
  dashboardPage(res, {
    title: 'Banned members',
    script: 'banReference',
    body: html`<div class="card">
      <h1>Banned members</h1>
      ${banReferenceBody({
        rows,
        counts: banCounts,
        identities,
      })}
    </div>`,
  });
}

/**
 * The list and page the form was sent from, as a state and a page number
 * and nothing else. A form on a page that answered a refused POST says so
 * itself (placeFields); any other is read from the Referer, only when it is
 * this site (the Origin the router's guard already checked) and the Banned
 * page itself. Anything else is page 1 of the active list.
 */
function sentFrom(req: Request): { show: BanState; page: number } {
  const body = req.body as Record<string, unknown> | undefined;
  if (body?.show !== undefined || body?.page !== undefined) {
    return { show: parseBanShow(body.show), page: parsePage(body.page) };
  }
  try {
    const from = new URL(req.get('referer') ?? '');
    if (
      from.origin === req.get('origin') &&
      from.pathname === dashboardPath(DASHBOARD_PATHS.bans)
    ) {
      return {
        show: parseBanShow(from.searchParams.get('show')),
        page: parsePage(from.searchParams.get('page')),
      };
    }
  } catch {
    // No Referer, or not an address: the default.
  }
  return { show: 'active', page: 1 };
}

/** A form with typed text: the pop-up it is in and what it held. */
interface SentForm {
  open: BanOpen;
  kept: BanKept;
}

/**
 * The ban routes. Routes go on `router` itself (protectedRouteList and the
 * access matrix only see those).
 */
export function registerBanRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'now' | 'bans' | 'banActions' | 'isLeadership' | 'staffNames'
  >,
): void {
  /**
   * Back to the Banned page with the result code. With `open` (the pop-up
   * the form was sent from) a refusal of what was typed also names that
   * pop-up, so the page reopens it with the message inside; a success, or
   * a refusal about the viewer's role, never does.
   */
  const back = (
    res: Response,
    code: BanResultCode,
    open?: BanOpen,
    after?: number,
  ) => {
    const reopen = open && banOpenFor(code, 'add') ? open : undefined;
    res.redirect(
      303,
      bannedTabPath({
        result: code,
        ...(reopen && { open: reopen }),
        ...(reopen && 'id' in reopen && { page: sentFrom(res.req).page }),
        ...(after !== undefined && { after }),
      }),
    );
  };

  /**
   * The answer to a form with typed text. A success, or a refusal for the
   * viewer's role, redirects as `back` does. Any other refusal is the page
   * itself (422, or 503 when something could not be reached), as Add a
   * suspension and Comment do: the pop-up open, the message in it and the
   * text back in its fields. Nothing typed is stored or put in an address,
   * and the page gives the browser the list's own address (`address` in
   * dashboardPage), so a reload or Back reads the list and sends nothing.
   */
  const answerForm = async (
    res: Response,
    code: BanResultCode,
    sent: SentForm,
    notice: SafeHtml | '' = banResultNotice(code),
    /** The ban this saved, when its next steps should show. */
    after: number | undefined = undefined,
  ): Promise<void> => {
    const roleUnknown = code === 'leadership-unavailable';
    if (!roleUnknown && banOpenFor(code, 'add') === undefined) {
      back(res, code, undefined, after);
      return;
    }
    const { show, page } = sentFrom(res.req);
    await renderBannedPage(res, deps, {
      // Only the active list has the Manage pop-ups.
      show: 'id' in sent.open ? 'active' : show,
      page,
      notice,
      // Role not confirmed: no form is shown, only the text to copy.
      leader: !roleUnknown,
      status: roleUnknown || code === 'error' ? 503 : 422,
      open: sent.open,
      kept: sent.kept,
      notActive: code === 'not-active',
    });
  };

  /**
   * What is left to do about the events of the ban just saved: read afresh
   * from its accounts, so a reload shows what is still open. It names people
   * who paid, so Discord is asked live whether the viewer is Leadership;
   * for anyone else, a lifted ban or an unreadable one there is nothing.
   */
  const nextSteps = async (
    userId: string,
    banId: number,
  ): Promise<SafeHtml | ''> => {
    if ((await leadershipOf(deps.isLeadership, userId)) !== 'leader') {
      return '';
    }
    const unknown: BanEvents = { known: false };
    try {
      return await withDeadline(BAN_NEXT_STEPS_MS, async () => {
        const until = Date.now() + BAN_NEXT_STEPS_MS;
        const bans = await deps.bans();
        const place = await bans.placeOf(banId);
        if (place?.state !== 'active') {
          return '';
        }
        const [ban] = await bans.listPage({
          state: 'active',
          offset: place.index,
          limit: 1,
        });
        if (ban?.id !== banId) {
          return '';
        }
        const others = (await bans.identitiesOf([banId])).get(banId) ?? [];
        const valuesOf = (kind: string) =>
          others.filter((i) => i.kind === kind).map((i) => i.value);
        const accounts = {
          meetupIds: [ban.memberId, ...valuesOf('meetup')],
          discordIds: valuesOf('discord'),
        };
        // A little under what is left, so that what was found is not lost.
        const totalMs = Math.min(
          BAN_EVENTS_AFTER.totalMs,
          Math.max(0, until - Date.now() - 200),
        );
        return banNextSteps(
          await deps.banActions.eventsOf(accounts, {
            ...BAN_EVENTS_AFTER,
            totalMs,
          }),
        );
      });
    } catch (error: unknown) {
      logger.warn(
        `Next steps after a ban failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return banNextSteps(unknown);
    }
  };

  // As the workspace month page: a cached live answer (up to 60 s) decides
  // only whether the page shows its forms. Every ban POST asks Discord live.
  const displayLeadership = new LeadershipDisplayCache(() =>
    deps.now().getTime(),
  );

  // GET /dashboard/bans: the Banned page.
  router.get(DASHBOARD_PATHS.bans, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // leadershipOf never rejects.
    const leader = displayLeadership
      .get(session.userId, () =>
        leadershipOf(deps.isLeadership, session.userId),
      )
      .then((answer) => answer === 'leader');
    // A link to one ban (`?ban=12`, from an alert or a Reference card) opens
    // that ban for everyone this page is for; the rest of the query then
    // says nothing.
    const linked = parseBanLink(req.query.ban);
    if (linked !== undefined) {
      await renderBannedPage(res, deps, {
        show: 'active',
        page: 1,
        notice: '',
        leader,
        linked,
      });
      return;
    }
    // The Reference view is the 1.5 Leadership Team's, by the same display
    // check that shows the forms. For anyone else `reference` is one more
    // unknown show value: the Active list below. Nothing else in the query
    // is read: the filter is the page's script only, so a typed name is
    // never in an address.
    if (req.query.show === BAN_REFERENCE_SHOW && (await leader)) {
      await renderBanReferencePage(res, deps);
      return;
    }
    const notice = banResultNotice(req.query.result);
    const after = parseBanLink(req.query.after);
    const { result } = req.query;
    const steps =
      after !== undefined &&
      typeof result === 'string' &&
      (result.startsWith('recorded') || result === 'identity-added')
        ? nextSteps(session.userId, after)
        : undefined;
    await renderBannedPage(res, deps, {
      show: parseBanShow(req.query.show),
      page: parsePage(req.query.page),
      notice,
      // Beside the list, not before it.
      ...(steps !== undefined && { steps }),
      leader,
      open: banOpenFor(req.query.result, req.query.open),
    });
  }) as RequestHandler);

  /**
   * The live 1.5 Leadership Team check every ban POST starts with (the
   * session's cached roles only decide what pages show). True when the
   * request may go on; otherwise it has already answered (with what was
   * typed, when `sent` is given and Discord could not be asked).
   */
  async function leaderOrBack(
    res: Response,
    sent?: SentForm,
  ): Promise<boolean> {
    const { session } = dashboardLocals(res);
    const answer = await leadershipOf(deps.isLeadership, session.userId);
    if (answer === 'leader') {
      return true;
    }
    const code =
      answer === 'not-leader' ? 'not-leadership' : 'leadership-unavailable';
    if (sent) {
      await answerForm(res, code, sent);
    } else {
      back(res, code);
    }
    return false;
  }

  /** A service call under BAN_REQUEST_DEADLINE_MS; a throw or timeout is undefined (logged by class only). */
  async function call<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await withDeadline(BAN_REQUEST_DEADLINE_MS, fn);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard ban action failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      return undefined;
    }
  }

  // POST /dashboard/bans: Add a ban. CSRF, Origin, Sec-Fetch-Site and the
  // per-user rate limit are the router's unsafe-method guard.
  router.post(DASHBOARD_PATHS.bans, (async (req, res) => {
    // Safari reloads a page that answered a POST by sending the form again,
    // to the address the page took (answerForm): the list's, which names the
    // list it shows. No form sends there. Nothing is read from the body or
    // saved; the list is read instead.
    if (req.query.show !== undefined) {
      const show = parseBanShow(req.query.show);
      res.redirect(
        303,
        bannedTabPath({ show, page: parsePage(req.query.page) }),
      );
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const kept = {
      memberId: text(body, 'memberId'),
      memberName: text(body, 'memberName'),
      bannedOn: text(body, 'bannedOn'),
      notes: text(body, 'notes'),
    };
    const sent: SentForm = { open: { kind: 'add' }, kept };
    if (!(await leaderOrBack(res, sent))) {
      return;
    }
    if (
      anyRepeated(body, [
        'memberId',
        'memberName',
        'bannedOn',
        'notes',
        'confirm',
        'foundName',
        'step',
      ])
    ) {
      await answerForm(res, 'invalid', sent);
      return;
    }
    if (text(body, 'step') === 'back') {
      // "Back to the form": nothing is saved, the text is where it was.
      await renderBannedPage(res, deps, {
        ...sentFrom(req),
        notice: '',
        leader: true,
        status: 200,
        open: sent.open,
        kept,
      });
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.record({
        // Always the session's user, never a form field.
        actor: session.userId,
        ...kept,
        // Left blank: the name the step found, checked as typed text is.
        ...(!kept.memberName?.trim() && {
          memberName: text(body, 'foundName') ?? kept.memberName,
        }),
        confirm: text(body, 'confirm'),
        leadershipConfirmed: true,
      }),
    );
    if (result?.code === 'check-events') {
      // Nothing is stored yet: their events first.
      const { events, confirm } = result;
      await renderBannedPage(res, deps, {
        ...sentFrom(req),
        notice: '',
        leader: true,
        status: 422,
        open: sent.open,
        kept,
        step: { events, confirm },
      });
      return;
    }
    await answerForm(
      res,
      result?.code ?? 'error',
      sent,
      undefined,
      result?.stepsFor,
    );
  }) as RequestHandler);

  // POST /dashboard/bans/import: one CSV, all rows or none.
  router.post(DASHBOARD_PATHS.banImport, (async (req, res) => {
    const csv = text(req.body as Record<string, unknown> | undefined, 'csv');
    const sent: SentForm = { open: { kind: 'import' }, kept: { csv } };
    if (!(await leaderOrBack(res, sent))) {
      return;
    }
    // A repeated csv is no string either.
    if (csv === undefined || csv.trim() === '') {
      await answerForm(res, 'invalid', sent);
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.import({
        actor: session.userId,
        csv,
        leadershipConfirmed: true,
      }),
    );
    if (result === undefined) {
      await answerForm(res, 'error', sent);
      return;
    }
    if ('errors' in result) {
      // The notice is fixed text and row numbers; the CSV is only in its box.
      const notice = importRefusalNotice(result.errors);
      await answerForm(res, 'invalid', sent, notice);
      return;
    }
    await answerForm(res, result.code, sent);
  }) as RequestHandler);

  // POST /dashboard/bans/:id/lift: the reason is required.
  router.post(DASHBOARD_PATHS.banLift, (async (req, res) => {
    const banId = parseRowId(req.params.id);
    if (banId === undefined) {
      notFound(res);
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const reason = text(body, 'reason');
    const sent: SentForm = {
      open: { kind: 'lift', id: banId },
      kept: { reason },
    };
    if (!(await leaderOrBack(res, sent))) {
      return;
    }
    if (anyRepeated(body, ['reason'])) {
      await answerForm(res, 'invalid', sent);
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.lift({
        actor: session.userId,
        banId,
        reason,
        leadershipConfirmed: true,
      }),
    );
    await answerForm(res, result?.code ?? 'error', sent);
  }) as RequestHandler);

  // POST /dashboard/bans/:id/photo: the photo field BAN_PHOTO_SCRIPT
  // filled (base64url). The router gives only this path a 220kb body; the
  // service decodes and checks it, and the redirect carries only the code.
  router.post(DASHBOARD_PATHS.banPhoto, (async (req, res) => {
    const banId = parseRowId(req.params.id);
    if (banId === undefined) {
      notFound(res);
      return;
    }
    if (!(await leaderOrBack(res))) {
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (anyRepeated(body, ['photo'])) {
      back(res, 'invalid', { kind: 'ban', id: banId });
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.uploadPhoto({
        actor: session.userId,
        banId,
        photo: text(body, 'photo'),
        leadershipConfirmed: true,
      }),
    );
    back(res, result?.code ?? 'error', { kind: 'ban', id: banId });
  }) as RequestHandler);

  // POST /dashboard/bans/:id/identities: one more account or name.
  router.post(DASHBOARD_PATHS.banIdentities, (async (req, res) => {
    const banId = parseRowId(req.params.id);
    if (banId === undefined) {
      notFound(res);
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const kept = { kind: text(body, 'kind'), value: text(body, 'value') };
    const sent: SentForm = { open: { kind: 'identity', id: banId }, kept };
    if (!(await leaderOrBack(res, sent))) {
      return;
    }
    if (anyRepeated(body, ['kind', 'value', 'confirm'])) {
      await answerForm(res, 'invalid', sent);
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.addIdentity({
        actor: session.userId,
        banId,
        ...kept,
        confirm: text(body, 'confirm'),
        leadershipConfirmed: true,
      }),
    );
    if (result?.code === 'identity-check') {
      // Nothing is stored yet: the form comes back with a box to tick.
      const { confirm } = result;
      const asked = { ...sent, kept: { ...kept, confirm } };
      await answerForm(res, 'invalid', asked, identityCheckNotice(result));
      return;
    }
    await answerForm(
      res,
      result?.code ?? 'error',
      sent,
      undefined,
      result?.stepsFor,
    );
  }) as RequestHandler);

  // POST /dashboard/bans/:id/identities/:identityId/remove: only through
  // the ban it is on.
  router.post(DASHBOARD_PATHS.banIdentityRemove, (async (req, res) => {
    const banId = parseRowId(req.params.id);
    const identityId = parseRowId(req.params.identityId);
    if (banId === undefined || identityId === undefined) {
      notFound(res);
      return;
    }
    if (!(await leaderOrBack(res))) {
      return;
    }
    const { session } = dashboardLocals(res);
    const result = await call(() =>
      deps.banActions.removeIdentity({
        actor: session.userId,
        banId,
        identityId,
        leadershipConfirmed: true,
      }),
    );
    back(res, result?.code ?? 'error', { kind: 'identity', id: banId });
  }) as RequestHandler);

  // One photo per request, by ban id only. The type comes from the bytes;
  // anything that is not PNG, JPEG or WebP is the 404 page, never the bytes.
  router.get(DASHBOARD_PATHS.banPhoto, (async (req, res) => {
    const id = parseRowId(req.params.id);
    if (id === undefined) {
      notFound(res);
      return;
    }
    // An abandoned request (a lazy image scrolled past, a closed tab): do
    // not queue it on the dashboard pool.
    if (req.socket?.destroyed) {
      return;
    }
    const loaded = await load(res, 'The photo', async () =>
      (await deps.bans()).getPhoto(id),
    );
    if (!loaded.ok) {
      return;
    }
    const bytes = loaded.value;
    const type = Buffer.isBuffer(bytes) ? sniffImageType(bytes) : undefined;
    if (!Buffer.isBuffer(bytes) || type === undefined) {
      notFound(res);
      return;
    }
    // As the identity thumb route: no-store and nosniff also come from
    // baseSecurityHeaders, restated so this route cannot lose them;
    // setHeader so Express adds no charset.
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.end(bytes);
  }) as RequestHandler);
}
