import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import {
  FEATURES,
  FLAG_STAGES,
  FeatureKey,
  FlagStage,
  FlagState,
} from '../../lib/features/flags.js';
import type { FeatureService } from '../../lib/features/service.js';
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

const FEATURE_KEYS = Object.keys(FEATURES) as FeatureKey[];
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
  'member-id-invalid':
    'Enter a Meetup member id: the number in their profile address. Nothing was changed.',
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
  return html`<p class="note ${DONE.has(code) ? 'info' : 'attn'}">
    ${FEATURE_RESULT_MESSAGES[code]}
  </p>`;
}

/** One form field as a string; a missing or repeated field is undefined. */
function field(body: unknown, name: string): string | undefined {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

const isStage = (value: unknown): value is FlagStage =>
  FLAG_STAGES.some((stage) => stage === value);

function stageForm(flag: StoredFlag, csrf: string): SafeHtml {
  return html`<form
    class="request-form"
    method="post"
    action="${localUrl(flagPath(flag.key))}"
  >
    <input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="version" value="${flag.version}" />
    <label class="field"
      >Who sees it
      <select name="stage">
        ${FLAG_STAGES.map((stage) => {
          return stage === flag.stage
            ? html`<option value="${stage}" selected>
                ${STAGE_LABELS[stage]}
              </option>`
            : html`<option value="${stage}">${STAGE_LABELS[stage]}</option>`;
        })}
      </select>
    </label>
    <label class="field"
      >Percentage of members (only for Some members, 1 to 99)
      <input
        type="number"
        name="percent"
        min="1"
        max="99"
        step="1"
        value="${flag.stage === 'percent' ? flag.percent : ''}"
      />
    </label>
    <button type="submit">Save</button>
  </form>`;
}

function featureCard(
  flag: StoredFlag,
  names: Record<string, string>,
  csrf: string | undefined,
): SafeHtml {
  const { name, description } = FEATURES[flag.key];
  return html`<div class="card">
    <h2>${name}</h2>
    <p>${description}</p>
    <p>
      <span class="${STAGE_TONES[flag.stage]}">${stageText(flag)}</span>
      ${
        flag.changedAt
          ? html`Changed on ${pacificDate(flag.changedAt)} by
            ${staffLink(flag.changedBy, names)}.`
          : 'Never changed.'
      }
    </p>
    ${csrf === undefined ? '' : stageForm(flag, csrf)}
  </div>`;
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
                : html`<td data-label="Remove">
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
      >Meetup member id (the number in their profile address)
      <input
        name="memberId"
        inputmode="numeric"
        autocomplete="off"
        maxlength="20"
        required
      />
    </label>
    <button type="submit">Add to the beta list</button>
  </form>`;
}

function confirmEveryone(flag: StoredFlag, csrf: string): SafeHtml {
  const { name } = FEATURES[flag.key];
  return html`<div class="card">
    <h1>Show ${name} to everyone?</h1>
    <p>
      It is now ${stageText(flag)}. Everyone signed in will see it within 30
      seconds. You can turn it down again on the Features page.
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
    | 'staffNames'
  >,
): void {
  const refusalPosts = new FixedWindowLimiter(
    1,
    WORKSPACE_REFUSAL_POST_WINDOW_MS,
    () => deps.now().getTime(),
  );

  const back = (res: Response, code: FeatureResultCode) =>
    res.redirect(303, `${PAGE_PATH}?result=${code}`);

  /** The whole page from what is stored now (never the service's kept flags). */
  async function featuresPage(
    res: Response,
    leadership: LeadershipAnswer,
    options: {
      status?: number;
      notice: (flags: StoredFlag[]) => SafeHtml | '';
    },
  ): Promise<void> {
    const { session } = dashboardLocals(res);
    const loaded = await load(res, 'features', async () => {
      const store = await deps.featureFlags();
      const [flags, testers] = await Promise.all([
        Promise.all(FEATURE_KEYS.map((key) => store.get(key))),
        store.testers(),
      ]);
      return { flags, testers };
    });
    if (!loaded.ok) {
      return;
    }
    const { flags, testers } = loaded.value;
    const names = await loadStaffNames(deps.staffNames, [
      ...flags.map((f) => f.changedBy),
      ...testers.map((t) => t.addedBy),
    ]);
    const csrf = leadership === 'leader' ? session.csrfToken : undefined;
    dashboardPage(res, {
      title: 'Features',
      status: options.status,
      body: html`<div class="card">
          <h1>Features</h1>
          <p>
            Show a new feature to a few people first, then to more. Each stage
            includes everyone in the ones before it: Leadership, Beta testers,
            Some members, Everyone.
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
          ${options.notice(flags)}
        </div>
        ${flags.map((flag) => featureCard(flag, names, csrf))}
        <div class="card">
          <h2>Beta testers (${testers.length})</h2>
          <p class="muted">
            One list for every feature. They see a feature from the Beta testers
            stage on.
          </p>
          ${testersTable(testers, names, csrf)}
          ${csrf === undefined ? '' : addTesterForm(csrf)}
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

  /** Someone changed the flag after this page was opened: what it is now. */
  function stale(res: Response, key: FeatureKey): Promise<void> {
    const { session } = dashboardLocals(res);
    const { name } = FEATURES[key];
    return featuresPage(res, 'leader', {
      status: 409,
      notice: (flags) => {
        const flag = flags.find((f) => f.key === key);
        if (flag === undefined) {
          return '';
        }
        const what =
          flag.changedBy === session.userId
            ? `You already changed ${name} after opening this page.`
            : `${name} was changed by someone else while you had this page open.`;
        return html`<p class="note attn">
          ${what} This change was not saved. It is now ${stageText(flag)}.
        </p>`;
      },
    });
  }

  router.get(DASHBOARD_PATHS.features, (async (req, res) => {
    const { session } = dashboardLocals(res);
    await featuresPage(
      res,
      await leadershipOf(deps.isLeadership, session.userId),
      { notice: () => resultNotice(req.query.result) },
    );
  }) as RequestHandler);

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
    const memberId = (field(req.body, 'memberId') ?? '').trim();
    if (!MEETUP_ID.test(memberId)) {
      back(res, 'member-id-invalid');
      return;
    }
    let changed: boolean;
    try {
      changed = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, async () => {
        const store = await deps.featureFlags();
        return change === 'add'
          ? store.addTester(memberId, session.userId)
          : store.removeTester(memberId, session.userId);
      });
    } catch (error: unknown) {
      logger.warn(
        `Beta tester change failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back(res, 'error');
      return;
    } finally {
      deps.features.forget();
    }
    if (!changed) {
      back(res, change === 'add' ? 'already-tester' : 'not-tester');
      return;
    }
    deps
      .audit({
        title: change === 'add' ? 'Beta tester added' : 'Beta tester removed',
        fields: [
          { name: 'Meetup member', value: memberId, inline: true },
          { name: 'By', value: `<@${session.userId}>`, inline: true },
        ],
      })
      .catch(() => undefined);
    back(res, change === 'add' ? 'tester-added' : 'tester-removed');
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.featureFlag, (async (req, res) => {
    const key = FEATURE_KEYS.find((k) => k === req.params.key);
    if (key === undefined) {
      notFound(res);
      return;
    }
    if (await refusedPost(res)) {
      return;
    }
    const { session } = dashboardLocals(res);
    const stage = field(req.body, 'stage');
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
    if (stage === 'percent' && !PERCENT.test(percentText)) {
      back(res, 'percent-invalid');
      return;
    }
    // Kept only where it is used, so a stage never carries an old percentage.
    const next: FlagState = {
      stage,
      percent: stage === 'percent' ? Number(percentText) : 0,
    };
    const seenVersion = Number(versionText);
    const confirmed = field(req.body, 'confirm') === '1';
    let before: StoredFlag;
    let result: FlagChange | { code: 'confirm' };
    try {
      ({ before, result } = await withDeadline(
        WORKSPACE_REQUEST_DEADLINE_MS,
        async () => {
          const store = await deps.featureFlags();
          const current = await store.get(key);
          const asks =
            stage === 'on' &&
            !confirmed &&
            current.version === seenVersion &&
            current.stage !== 'on';
          return {
            before: current,
            result: asks
              ? ({ code: 'confirm' } as const)
              : await store.set(key, next, seenVersion, session.userId),
          };
        },
      ));
    } catch (error: unknown) {
      logger.warn(
        `Feature change failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      // It may have landed before the deadline.
      deps.features.forget();
      back(res, 'error');
      return;
    }
    if (result.code === 'confirm') {
      dashboardPage(res, {
        title: 'Show to everyone?',
        body: confirmEveryone(before, session.csrfToken),
      });
      return;
    }
    // After a stale answer too: the other change may be another process's.
    deps.features.forget();
    if (result.code === 'stale') {
      await stale(res, key);
      return;
    }
    if (result.code === 'unchanged') {
      back(res, 'unchanged');
      return;
    }
    // `before` is what was replaced: the set would be stale otherwise.
    deps
      .audit({
        title: 'Feature stage changed',
        fields: [
          { name: 'Feature', value: FEATURES[key].name, inline: true },
          { name: 'From', value: stageText(before), inline: true },
          { name: 'To', value: stageText(next), inline: true },
          { name: 'By', value: `<@${session.userId}>`, inline: true },
        ],
      })
      .catch(() => undefined);
    back(res, 'changed');
  }) as RequestHandler);
}
