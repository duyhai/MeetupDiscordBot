import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  FEATURES,
  FLAG_STAGES,
  FeatureInfo,
  FeatureKey,
  FlagStage,
  FlagState,
} from '../../lib/features/flags.js';
import { looksLikeDiscordId } from '../../lib/helpers/discordIdShape.js';
import { parseMeetupMemberId } from '../../lib/helpers/whereHaveWeMet.js';
import type { FeatureService } from '../../lib/features/service.js';
import type { LogEntry } from '../../lib/helpers/discordLogger.js';
import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import type {
  BetaTester,
  FlagChange,
  PostgresFeatureFlagRepository,
  StoredFlag,
} from '../../lib/repositories/postgresFeatureFlagRepository.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import { memberLink } from '../links.js';
import { dashboardPage, load, notFound, pacificDate } from '../pageKit.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { loadStaffNames, staffLink } from '../staffNames.js';
import { collapsible } from '../ui/collapsible.js';
import { formModal } from '../ui/modal.js';
import {
  LeadershipAnswer,
  WORKSPACE_REFUSAL_POST_WINDOW_MS,
  WORKSPACE_REQUEST_DEADLINE_MS,
  leadershipOf,
  withDeadline,
} from './workspaceActions.js';
import type { DashboardPageDeps } from './dashboardPages.js';

const logger = new Logger({ name: 'dashboard' });

const MEETUP_ID = /^[1-9][0-9]{0,19}$/;
/** The version the leader saw; 0 when the flag was never set. */
const SEEN_VERSION = /^(0|[1-9][0-9]{0,8})$/;
/** 1-99: nobody is Beta testers, all members is Everyone. */
const PERCENT = /^[1-9][0-9]?$/;

/** Partial, so a test can register one feature of its own. */
type FeatureRegistry = Readonly<Partial<Record<FeatureKey, FeatureInfo>>>;

/** Room for a whole profile address. */
const MEMBER_FIELD_MAX = 300;
const NOT_BUILT = "Not built yet: it can't be switched on.";
const PAGE_PATH = dashboardPath(DASHBOARD_PATHS.features);
const TESTERS_PATH = dashboardPath(DASHBOARD_PATHS.featureTesters);
const flagPath = (key: FeatureKey) =>
  `${DASHBOARD_BASE}${DASHBOARD_PATHS.featureFlag.replace(':key', key)}`;

const STAGE_LABELS: Record<FlagStage, string> = {
  off: 'Off',
  leadership: 'Leadership',
  beta: 'Beta testers',
  percent: 'Some members',
  on: 'Everyone',
};

const STAGE_TONES: Record<FlagStage, string> = {
  off: 'badge neutral',
  leadership: 'badge info',
  beta: 'badge info',
  percent: 'badge info',
  on: 'badge ok',
};

function stageText(state: FlagState): string {
  return state.stage === 'percent'
    ? `${STAGE_LABELS.percent} (${state.percent}%)`
    : STAGE_LABELS[state.stage];
}

/** The Features page's dependencies, on DashboardPageDeps. */
export interface FeatureDeps {
  /** Rejects when Postgres cannot answer. */
  featureFlags: () => Promise<
    Pick<
      PostgresFeatureFlagRepository,
      'get' | 'set' | 'testers' | 'addTester' | 'removeTester'
    >
  >;
  /** The service both sites read; a change drops what it keeps. */
  features: Pick<FeatureService, 'forget'>;
  /** FEATURES unless a test needs a feature of its own. */
  featureRegistry?: FeatureRegistry;
}

/** Every code a POST can send back in `?result=`. Fixed text only. */
export const FEATURE_RESULT_MESSAGES = {
  changed: 'Saved. It applies within 30 seconds.',
  'tester-added': 'Added to the beta list.',
  'tester-removed': 'Removed from the beta list.',
  unchanged: 'Nothing to change: it was already at that stage.',
  'already-tester': 'They are already on the beta list.',
  'not-tester': 'They are not on the beta list, so there is nothing to remove.',
  'percent-invalid':
    'Some members needs a percentage from 1 to 99. Nothing was changed.',
  'percent-needs-stage':
    'To use a percentage, choose Some members. Nothing was changed.',
  'not-built': `${NOT_BUILT} Nothing was changed.`,
  'member-id-invalid':
    'Enter a Meetup member number, or the address of their profile on meetup.com (meetup.com/members/…). Nothing was changed.',
  'member-id-looks-like-discord':
    'That looks like a Discord id: Meetup ids are shorter. Use the number in the link to their Meetup profile. Nothing was changed.',
  invalid: 'That could not be understood. Reload the page and try again.',
  'not-leadership':
    'Only the 1.5 Leadership Team can change features. Nothing was changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
  error:
    'That may not have saved. Check below, and try again in a minute if it did not.',
} as const;
export type FeatureResultCode = keyof typeof FEATURE_RESULT_MESSAGES;

const DONE: ReadonlySet<FeatureResultCode> = new Set([
  'changed',
  'tester-added',
  'tester-removed',
]);

const isResultCode = (code: unknown): code is FeatureResultCode =>
  typeof code === 'string' && Object.hasOwn(FEATURE_RESULT_MESSAGES, code);

function resultNotice(code: unknown): SafeHtml | '' {
  if (!isResultCode(code)) {
    return '';
  }
  return DONE.has(code)
    ? html`<p class="note info">${FEATURE_RESULT_MESSAGES[code]}</p>`
    : refusedNotice(FEATURE_RESULT_MESSAGES[code]);
}

/** A refused field points at this id; there is one notice a page. */
function refusedNotice(text: string): SafeHtml {
  return html`<p class="note attn" id="feature-refused">${text}</p>`;
}

/**
 * What was picked and typed in a form the server refused, so its pop-up
 * opens again with it. `version` is the one that form was built on, so a
 * change made in between is still caught by the next Save; undefined takes
 * the stored one (the notice then says what is stored).
 */
interface Draft {
  key: FeatureKey;
  stage: FlagStage;
  percent: string;
  version?: number;
  /** The percentage is what was wrong: focus goes there. */
  badPercent: boolean;
}

/** The refusals of what was typed: only these open a pop-up again. */
type RetryCode = 'percent-invalid' | 'percent-needs-stage';

/** The answers about the beta list: its fold is open under them. */
const TESTER_CODES: ReadonlySet<unknown> = new Set<FeatureResultCode>([
  'tester-added',
  'tester-removed',
  'already-tester',
  'not-tester',
  'member-id-invalid',
  'member-id-looks-like-discord',
]);

/** One form field as a string; a missing or repeated field is undefined. */
function field(body: unknown, name: string): string | undefined {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

const isStage = (value: unknown): value is FlagStage =>
  FLAG_STAGES.some((stage) => stage === value);

function stageOptions(selected: FlagStage): SafeHtml[] {
  return FLAG_STAGES.map((stage) => {
    return stage === selected
      ? html`<option value="${stage}" selected>${STAGE_LABELS[stage]}</option>`
      : html`<option value="${stage}">${STAGE_LABELS[stage]}</option>`;
  });
}

/**
 * The fields of one feature's form: what is stored, or with `draft` what was
 * refused. The version is in here too: a form set back to what is stored is
 * built on the stored version.
 */
function stageFields(flag: StoredFlag, draft: Draft | undefined): SafeHtml {
  const options = stageOptions(draft?.stage ?? flag.stage);
  const stored = flag.stage === 'percent' ? String(flag.percent) : '';
  const percent = draft?.percent ?? stored;
  // The one that was wrong names the notice, and takes the focus.
  const stageSelect =
    draft !== undefined && !draft.badPercent
      ? html`<select name="stage" aria-describedby="feature-refused" autofocus>
          ${options}
        </select>`
      : html`<select name="stage">
          ${options}
        </select>`;
  const percentInput = draft?.badPercent
    ? html`<input
        type="number"
        name="percent"
        min="1"
        max="99"
        step="1"
        value="${percent}"
        aria-invalid="true"
        aria-describedby="feature-refused"
        autofocus
      />`
    : html`<input
        type="number"
        name="percent"
        min="1"
        max="99"
        step="1"
        value="${percent}"
      />`;
  // prettier-ignore
  const version = html`<input type="hidden" name="version" value="${draft?.version ?? flag.version}" />`;
  return html`${version}
    <label class="field">Who sees it ${stageSelect}</label>
    <label class="field"
      >Percentage of members (only for Some members, 1 to 99)
      ${percentInput}</label
    >`;
}

/**
 * The Edit button and its pop-up. A feature that is not built takes one
 * change only: back to Off, after a rollback.
 */
function editPopup(
  flag: StoredFlag,
  info: FeatureInfo,
  csrf: string,
  draft: Draft | undefined,
  notice: SafeHtml | '',
): SafeHtml {
  const stored = info.built
    ? stageFields(flag, undefined)
    : html`<input type="hidden" name="version" value="${flag.version}" />
        <input type="hidden" name="stage" value="off" />
        <p>${NOT_BUILT}</p>`;
  return formModal({
    trigger: { label: 'Edit', name: `Edit ${info.name}` },
    title: `${info.name}: who sees it`,
    action: localUrl(flagPath(flag.key)),
    submitLabel: info.built ? 'Save' : 'Set to Off',
    csrf,
    fields: stored,
    refused:
      draft &&
      html`${notice} ${info.built ? stageFields(flag, draft) : stored}`,
  });
}

/** Whether Leadership has a form for it: always when built, else only to turn it off. */
const canEdit = (flag: StoredFlag, info: FeatureInfo): boolean =>
  info.built || flag.stage !== 'off';

/** One short row: the feature, who sees it now, and (Leadership) Edit. */
function featureRow(
  flag: StoredFlag,
  info: FeatureInfo,
  names: Record<string, string>,
  edit: SafeHtml | '',
): SafeHtml {
  return html`<li>
    <div class="ft-what">
      <h2>${info.name}</h2>
      <p class="muted">${info.description}</p>
      ${info.built ? '' : html`<p class="note">${NOT_BUILT}</p>`}
    </div>
    <div class="ft-now">
      <span class="${STAGE_TONES[flag.stage]}">${stageText(flag)}</span>
      <span class="muted"
        >${
          flag.changedAt
            ? html`Changed on ${pacificDate(flag.changedAt)} by
              ${staffLink(flag.changedBy, names)}.`
            : 'Never changed.'
        }</span
      >
    </div>
    ${edit}
  </li>`;
}

function testersTable(
  testers: BetaTester[],
  names: Record<string, string>,
  csrf: string | undefined,
): SafeHtml {
  if (testers.length === 0) {
    return html`<p class="muted">No one is on the list yet.</p>`;
  }
  return html`<table class="stack">
    <thead>
      <tr>
        <th>Meetup member</th>
        <th>Added</th>
        <th>By</th>
        ${csrf === undefined ? '' : html`<th>Remove</th>`}
      </tr>
    </thead>
    <tbody>
      ${testers.map(
        (t) =>
          html`<tr>
            <td data-label="Meetup member">
              ${memberLink({ id: t.meetupMemberId, name: t.meetupMemberId })}
            </td>
            <td data-label="Added">${pacificDate(t.addedAt)}</td>
            <td data-label="By">${staffLink(t.addedBy, names)}</td>
            ${
              csrf === undefined
                ? ''
                : html`<td class="no-label" data-label="Remove">
                    <form method="post" action="${localUrl(TESTERS_PATH)}">
                      <input type="hidden" name="_csrf" value="${csrf}" />
                      <input type="hidden" name="change" value="remove" />
                      <input
                        type="hidden"
                        name="memberId"
                        value="${t.meetupMemberId}"
                      />
                      <button
                        type="submit"
                        class="ghost"
                        aria-label="Remove member ${t.meetupMemberId}"
                      >
                        Remove
                      </button>
                    </form>
                  </td>`
            }
          </tr>`,
      )}
    </tbody>
  </table>`;
}

function addTesterForm(csrf: string): SafeHtml {
  return html`<form
    class="request-form"
    method="post"
    action="${localUrl(TESTERS_PATH)}"
  >
    <input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="change" value="add" />
    <label class="field"
      >Meetup member number or profile address
      <input
        name="memberId"
        autocomplete="off"
        maxlength="${MEMBER_FIELD_MAX}"
        required
      />
    </label>
    <button type="submit">Add to the beta list</button>
  </form>`;
}

function confirmEveryone(
  flag: StoredFlag,
  name: string,
  csrf: string,
): SafeHtml {
  return html`<div class="card">
    <h1>Show ${name} to everyone?</h1>
    <p>
      It is now ${stageText(flag)}. Everyone signed in will see it within 30
      seconds. You can change it back on the Features page.
    </p>
    <div class="actions">
      <form method="post" action="${localUrl(flagPath(flag.key))}">
        <input type="hidden" name="_csrf" value="${csrf}" />
        <input type="hidden" name="version" value="${flag.version}" />
        <input type="hidden" name="stage" value="on" />
        <input type="hidden" name="confirm" value="1" />
        <button type="submit">Show it to everyone</button>
      </form>
      <a class="button ghost" href="${localUrl(PAGE_PATH)}">Cancel</a>
    </div>
  </div>`;
}

/**
 * GET /dashboard/features (Moderators and Leadership), and POST
 * /dashboard/features/:key (a feature's stage) and /dashboard/features/testers
 * (the beta list), both Leadership, checked live. CSRF, Origin,
 * Sec-Fetch-Site and the per-user action rate limit are the router's
 * unsafe-method guard.
 */
export function registerFeatureRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    | 'now'
    | 'isLeadership'
    | 'audit'
    | 'featureFlags'
    | 'features'
    | 'featureRegistry'
    | 'staffNames'
  >,
): void {
  const registry: FeatureRegistry = deps.featureRegistry ?? FEATURES;
  const featureKeys = Object.keys(registry) as FeatureKey[];
  const refusalPosts = new FixedWindowLimiter(
    1,
    WORKSPACE_REFUSAL_POST_WINDOW_MS,
    () => deps.now().getTime(),
  );

  /** Back to the page, which says the result. Nothing typed is ever in the address. */
  const back = (res: Response, code: FeatureResultCode) =>
    res.redirect(303, `${PAGE_PATH}?result=${code}`);

  /**
   * One activity log post for a change that is saved. Called as soon as the
   * write resolves, so one that lands after the request's deadline is logged
   * too; a log that fails never makes a saved change an error.
   */
  function saved(entry: LogEntry): void {
    deps.features.forget();
    Promise.resolve()
      .then(() => deps.audit(entry))
      .catch(() => undefined);
  }

  /**
   * The whole page from what is stored now (never the service's kept flags).
   * As the answer to a POST (`status` set) it gives the browser the page's
   * own address, so a reload or Back reads the page and sends nothing.
   */
  async function featuresPage(
    res: Response,
    leadership: LeadershipAnswer,
    answer: (flags: StoredFlag[]) => {
      status?: number;
      notice: SafeHtml | '';
      /** The refused form to open again, holding the notice. */
      draft?: Draft;
    },
    testersOpen = false,
  ): Promise<void> {
    const { session } = dashboardLocals(res);
    const loaded = await load(res, 'features', async () => {
      const store = await deps.featureFlags();
      const [flags, testers] = await Promise.all([
        Promise.all(featureKeys.map((key) => store.get(key))),
        store.testers(),
      ]);
      return { flags, testers };
    });
    if (!loaded.ok) {
      return;
    }
    const { flags, testers } = loaded.value;
    const { status, notice, draft } = answer(flags);
    const names = await loadStaffNames(deps.staffNames, [
      ...flags.map((f) => f.changedBy),
      ...testers.map((t) => t.addedBy),
    ]);
    const csrf = leadership === 'leader' ? session.csrfToken : undefined;
    // Only a form that is on the page can hold the notice; else it stays above the list.
    const reopened = flags.find(
      (f) =>
        csrf !== undefined &&
        f.key === draft?.key &&
        canEdit(f, registry[f.key]),
    )?.key;
    const rows = flags.map((flag) => {
      const info = registry[flag.key];
      const mine = flag.key === reopened;
      return featureRow(
        flag,
        info,
        names,
        csrf !== undefined && canEdit(flag, info)
          ? editPopup(
              flag,
              info,
              csrf,
              mine ? draft : undefined,
              mine ? notice : '',
            )
          : '',
      );
    });
    const people = testers.length === 1 ? 'person' : 'people';
    dashboardPage(res, {
      title: 'Features',
      status,
      ...(status !== undefined && { address: localUrl(PAGE_PATH) }),
      body: html`<div class="card paper-open">
          <h1>Features</h1>
          <p class="muted">
            Show a new feature to a few people first, then to more.
          </p>
          ${
            leadership === 'leader'
              ? ''
              : html`<p class="muted">
                  ${
                    leadership === 'unreachable'
                      ? 'Discord could not be reached to check your role, so this page is view only for now.'
                      : 'Only the 1.5 Leadership Team can change these.'
                  }
                </p>`
          }
          ${reopened === undefined ? notice : ''}
          <ul class="ft-list">
            ${rows}
          </ul>
          ${collapsible({
            summary: 'How the stages work',
            body: html`<p>
              Each stage includes everyone in the ones before it: Leadership,
              Beta testers, Some members, Everyone.
            </p>`,
          })}
        </div>
        <div class="card paper-open">
          ${collapsible({
            summary: 'Beta testers',
            meta: `${testers.length} ${people}, one list for every feature`,
            open: testersOpen,
            body: html`<p class="muted">
                They see a feature from the Beta testers stage on.
              </p>
              ${testersTable(testers, names, csrf)}
              ${csrf === undefined ? '' : addTesterForm(csrf)}`,
          })}
        </div>`,
    });
  }

  /** The live check for a POST: true, or refused, noted and answered. */
  async function refusedPost(res: Response): Promise<boolean> {
    const { session } = dashboardLocals(res);
    // Live, on every request: the session's cached roles never decide this.
    const leadership = await leadershipOf(deps.isLeadership, session.userId);
    if (leadership === 'leader') {
      return false;
    }
    if (refusalPosts.take(session.userId)) {
      deps
        .audit({
          title: 'Feature change refused',
          description:
            `<@${session.userId}> tried to change a feature or the beta list ` +
            `without the 1.5 Leadership Team role (${leadership}).`,
        })
        .catch(() => undefined);
    }
    back(
      res,
      leadership === 'not-leader' ? 'not-leadership' : 'leadership-unavailable',
    );
    return true;
  }

  /**
   * The flag changed after this page was opened. Usually another leader; a
   * second click on the same button finds its own change already there.
   */
  function stale(
    res: Response,
    key: FeatureKey,
    asked: FlagState,
  ): Promise<void> {
    const { session } = dashboardLocals(res);
    const { name } = registry[key];
    return featuresPage(res, 'leader', (flags) => {
      const flag = flags.find((f) => f.key === key);
      if (flag === undefined) {
        return { status: 409, notice: '' };
      }
      const now = stageText(flag);
      if (flag.stage === asked.stage && flag.percent === asked.percent) {
        return {
          status: 200,
          notice: html`<p class="note info">
            Already saved. ${name} is now ${now}.
          </p>`,
        };
      }
      const what =
        flag.changedBy === session.userId
          ? `You already changed ${name} after opening this page.`
          : `${name} was changed by someone else while you had this page open.`;
      return {
        status: 409,
        notice: refusedNotice(
          `${what} This change was not saved. It is now ${now}.`,
        ),
        draft: {
          key,
          stage: asked.stage,
          // Only a percentage that was in use: a leftover one would be refused.
          percent: asked.stage === 'percent' ? String(asked.percent) : '',
          badPercent: false,
        },
      };
    });
  }

  router.get(DASHBOARD_PATHS.features, (async (req, res) => {
    const { session } = dashboardLocals(res);
    await featuresPage(
      res,
      await leadershipOf(deps.isLeadership, session.userId),
      // The address says which result line to show, and nothing about a form.
      () => ({ notice: resultNotice(req.query.result) }),
      TESTER_CODES.has(req.query.result),
    );
  }) as RequestHandler);

  // Safari reloads a page that answered a POST by sending the form again, to
  // the address the page gave it: this one. It reads the page, saves nothing.
  router.post(DASHBOARD_PATHS.features, (_req, res) => {
    res.redirect(303, PAGE_PATH);
  });

  // Before /features/:key, which would take 'testers' for a feature.
  router.post(DASHBOARD_PATHS.featureTesters, (async (req, res) => {
    if (await refusedPost(res)) {
      return;
    }
    const { session } = dashboardLocals(res);
    const change = field(req.body, 'change');
    if (change !== 'add' && change !== 'remove') {
      back(res, 'invalid');
      return;
    }
    const memberId = parseMeetupMemberId(field(req.body, 'memberId') ?? '');
    if (memberId === undefined || !MEETUP_ID.test(memberId)) {
      back(res, 'member-id-invalid');
      return;
    }
    // Only to add: one stored before this check can still be removed.
    if (change === 'add' && looksLikeDiscordId(memberId)) {
      back(res, 'member-id-looks-like-discord');
      return;
    }
    let changed: boolean;
    try {
      changed = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, async () => {
        const store = await deps.featureFlags();
        const done =
          change === 'add'
            ? await store.addTester(memberId, session.userId)
            : await store.removeTester(memberId, session.userId);
        if (done) {
          saved({
            title:
              change === 'add' ? 'Beta tester added' : 'Beta tester removed',
            fields: [
              { name: 'Meetup member', value: memberId, inline: true },
              { name: 'By', value: `<@${session.userId}>`, inline: true },
            ],
          });
        }
        return done;
      });
    } catch (error: unknown) {
      logger.warn(
        `Beta tester change failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      deps.features.forget();
      back(res, 'error');
      return;
    }
    if (change === 'add') {
      back(res, changed ? 'tester-added' : 'already-tester');
    } else {
      back(res, changed ? 'tester-removed' : 'not-tester');
    }
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.featureFlag, (async (req, res) => {
    const key = featureKeys.find((k) => k === req.params.key);
    if (key === undefined) {
      notFound(res);
      return;
    }
    if (await refusedPost(res)) {
      return;
    }
    const { session } = dashboardLocals(res);
    const stage = field(req.body, 'stage');
    // Off is always allowed, so a rollback cannot leave a stage stuck.
    if (!registry[key].built && stage !== 'off') {
      back(res, 'not-built');
      return;
    }
    const versionText = field(req.body, 'version');
    if (
      !isStage(stage) ||
      versionText === undefined ||
      !SEEN_VERSION.test(versionText)
    ) {
      back(res, 'invalid');
      return;
    }
    const percentText = (field(req.body, 'percent') ?? '').trim();
    const flagKey: FeatureKey = key;
    const seenVersion = Number(versionText);
    /**
     * Refuses what was typed with the page itself, that pop-up open with it.
     * It is built on the version they saw, so a change made in between is
     * still caught by the next Save.
     */
    const retry = (code: RetryCode) =>
      featuresPage(res, 'leader', () => ({
        status: 422,
        notice: resultNotice(code),
        draft: {
          key: flagKey,
          stage,
          percent: percentText,
          version: seenVersion,
          badPercent: code === 'percent-invalid',
        },
      }));
    if (stage === 'percent' && !PERCENT.test(percentText)) {
      await retry('percent-invalid');
      return;
    }
    // Kept only where it is used, so a stage never carries an old percentage.
    const next: FlagState = {
      stage,
      percent: stage === 'percent' ? Number(percentText) : 0,
    };
    const confirmed = field(req.body, 'confirm') === '1';

    /** One request's work: `before` is what the change replaced. */
    async function change(): Promise<{
      before: StoredFlag;
      code: FlagChange['code'] | 'confirm' | 'percent-needs-stage';
    }> {
      const store = await deps.featureFlags();
      const before = await store.get(flagKey);
      if (before.version === seenVersion && stage !== 'percent') {
        // What the form filled in by itself is not something they typed.
        const prefilled =
          before.stage === 'percent' ? String(before.percent) : '';
        if (percentText !== '' && percentText !== prefilled) {
          return { before, code: 'percent-needs-stage' };
        }
        if (stage === 'on' && before.stage !== 'on' && !confirmed) {
          return { before, code: 'confirm' };
        }
      }
      const { code } = await store.set(
        flagKey,
        next,
        seenVersion,
        session.userId,
      );
      if (code === 'changed') {
        saved({
          title: 'Feature stage changed',
          fields: [
            { name: 'Feature', value: registry[flagKey].name, inline: true },
            { name: 'From', value: stageText(before), inline: true },
            { name: 'To', value: stageText(next), inline: true },
            { name: 'By', value: `<@${session.userId}>`, inline: true },
          ],
        });
      }
      return { before, code };
    }

    let result: Awaited<ReturnType<typeof change>>;
    try {
      result = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, change);
    } catch (error: unknown) {
      logger.warn(
        `Feature change failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      // The write may have landed even though its answer did not.
      deps.features.forget();
      back(res, 'error');
      return;
    }
    if (result.code === 'confirm') {
      dashboardPage(res, {
        title: 'Show to everyone?',
        body: confirmEveryone(
          result.before,
          registry[key].name,
          session.csrfToken,
        ),
      });
      return;
    }
    if (result.code === 'stale') {
      // The other change may be another process's.
      deps.features.forget();
      await stale(res, key, next);
      return;
    }
    if (result.code === 'percent-needs-stage') {
      await retry(result.code);
      return;
    }
    back(res, result.code);
  }) as RequestHandler);
}
