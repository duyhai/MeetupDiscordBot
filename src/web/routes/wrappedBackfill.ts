/**
 * The staff dashboard's "Wrapped daily refresh" card (the job in
 * lib/wrapped/backfill.ts: last run, the open run's
 * progress, the queue, the next tick) and its leadership-only actions: Run
 * now, which asks the next tick to start a run, and Refresh a member's
 * Wrapped, which queues one member's year to be rebuilt from the latest
 * group data (the snapshot, or Meetup for a member it does not hold) even
 * when the stored copy is fresh. Reads only summaries; nothing from the
 * store, the request or Discord is echoed.
 */
import dayjs from 'dayjs';
import express, { RequestHandler } from 'express';
import { Logger } from 'tslog';

import { LogEntry } from '../../lib/helpers/discordLogger.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { SnapshotRun } from '../../lib/repositories/postgresSnapshotRepository.js';
import { LastSnapshotTick, SnapshotTuning } from '../../lib/snapshot/ingest.js';
import { BackfillRun } from '../../lib/repositories/postgresWrappedBackfillRepository.js';
import {
  BackfillLastError,
  RUN_INTERVAL_MS,
  STALE_RUN_AFTER_MS,
} from '../../lib/wrapped/backfill.js';
import { tz } from '../../util/timezone.js';
import { FIRST_WRAPPED_YEAR } from '../../lib/wrapped/cache.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import { pacificDateTime } from '../pageKit.js';
import { confirmModal } from '../ui/index.js';
import type { DashboardPageDeps } from './dashboardPages.js';

const logger = new Logger({ name: 'dashboard' });

export const WRAPPED_BACKFILL_PATH = dashboardPath(
  DASHBOARD_PATHS.wrappedBackfill,
);
export const SNAPSHOT_REFRESH_PATH = dashboardPath(
  DASHBOARD_PATHS.snapshotRefresh,
);
export const WRAPPED_REBUILD_PATH = dashboardPath(
  DASHBOARD_PATHS.wrappedRebuild,
);

export interface BackfillStatus {
  lastRun: BackfillRun | undefined;
  openRun: BackfillRun | undefined;
  queueLength: number;
  /** The scheduler's recorded next tick; undefined when it is not running. */
  nextTickAt: Date | undefined;
  /** Rows in wrapped_entries. */
  entries: number;
  /** The last tick that ended on a fatal error, within a day; cleared by a good tick. */
  lastError?: BackfillLastError;
}

/** The group snapshot's state, for one line on the card. */
export interface SnapshotStatus {
  lastRun: SnapshotRun | undefined;
  openRun: SnapshotRun | undefined;
  /** Rows in meetup_events / meetup_event_rsvps. */
  events: number;
  rsvps: number;
  /** Events the open run still has to read. */
  pending: number;
  /** Live events whose last RSVP read failed. */
  failing: number;
  /** Live events whose short read was accepted (attendees left Meetup). */
  hidden: number;
  /** The configured pace (SNAPSHOT_CALLS_PER_TICK, SNAPSHOT_CONCURRENCY). */
  pace: SnapshotTuning;
  /** The last tick that ran; undefined when none in the last day. */
  lastTick: LastSnapshotTick | undefined;
  now: Date;
}

export type RunNowOutcome =
  'requested' | 'already-running' | 'already-requested';

/** Who to rebuild: a Discord user id, or a Meetup member id. */
export type RebuildTarget =
  { discordUserId: string } | { meetupMemberId: string };

/**
 * queued: the next tick rebuilds it. already-queued: another year of the
 * member's is queued (one row per member). not-linked: no linked member by
 * that id.
 */
export type RebuildOutcome = 'queued' | 'already-queued' | 'not-linked';

/** What the card reads and Run now does; production wires the repository and the cache. */
export interface WrappedBackfillControl {
  status(): Promise<BackfillStatus>;
  runNow(requestedBy: string): Promise<RunNowOutcome>;
  snapshot(): Promise<SnapshotStatus>;
  /** Asks the next snapshot tick to start a run (the snapshot's Run now). */
  refreshSnapshot(requestedBy: string): Promise<RunNowOutcome>;
  /** Queues one member's year to be rebuilt from the latest group data, freshness aside. */
  rebuildMember(target: RebuildTarget, year: number): Promise<RebuildOutcome>;
}

type Refusal = 'not-leadership' | 'unavailable' | 'error';

export type BackfillNoticeCode =
  | RunNowOutcome
  | Refusal
  | `snapshot-${RunNowOutcome | Refusal}`
  | `rebuild-${RebuildOutcome | Refusal | 'invalid'}`;

/** Fixed text per code. Nothing from the request, the store or Discord is ever shown. */
export const BACKFILL_NOTICES = {
  requested:
    'The Wrapped daily refresh will start on its next tick (within 5 minutes).',
  'already-running': 'A Wrapped daily refresh run is already in progress.',
  'already-requested': 'Run now was already pressed; the next tick starts it.',
  'snapshot-requested':
    'The group snapshot will refresh on its next tick (within 5 minutes).',
  'snapshot-already-running': 'A group snapshot run is already in progress.',
  'snapshot-already-requested':
    'Refresh snapshot now was already pressed; the next tick starts it.',
  'snapshot-not-leadership':
    'Only the 1.5 Leadership Team can refresh the group snapshot.',
  'snapshot-unavailable':
    'Discord could not be reached to check your role. Nothing was requested; try again in a minute.',
  'snapshot-error':
    'The snapshot refresh could not be requested. Please try again later.',
  'not-leadership':
    'Only the 1.5 Leadership Team can run the Wrapped daily refresh.',
  unavailable:
    'Discord could not be reached to check your role. Nothing was requested; try again in a minute.',
  error: 'The refresh could not be requested. Please try again later.',
  'rebuild-queued':
    "Queued: the member's Wrapped is rebuilt from the latest group data on the next tick (within 5 minutes).",
  'rebuild-already-queued':
    'That member already has another year queued; rebuild this one once it is built.',
  'rebuild-not-linked':
    'No linked member has that Discord user ID or Meetup member ID. Nothing was queued.',
  'rebuild-invalid':
    'Enter a Discord user ID or a Meetup member ID (digits only) and a year from 2015 to this year.',
  'rebuild-not-leadership':
    "Only the 1.5 Leadership Team can rebuild a member's Wrapped.",
  'rebuild-unavailable':
    'Discord could not be reached to check your role. Nothing was queued; try again in a minute.',
  'rebuild-error': 'The rebuild could not be queued. Please try again later.',
} as const satisfies Record<BackfillNoticeCode, string>;

const isNoticeCode = (code: unknown): code is BackfillNoticeCode =>
  typeof code === 'string' && Object.hasOwn(BACKFILL_NOTICES, code);

/** Fixed text for a known code; anything else in the query renders nothing (never echoed). */
export function backfillNotice(code: unknown): SafeHtml | '' {
  if (!isNoticeCode(code)) {
    return '';
  }
  return code === 'requested' ||
    code === 'snapshot-requested' ||
    code === 'rebuild-queued'
    ? html`<p class="note info">${BACKFILL_NOTICES[code]}</p>`
    : html`<p class="note attn">${BACKFILL_NOTICES[code]}</p>`;
}

const pacificTime = (at: Date) => tz(dayjs(at)).format('h:mm A');

const n = (value: number) => value.toLocaleString('en-US');

function age(from: Date, now: Date): string {
  const minutes = Math.max(
    0,
    Math.floor((now.getTime() - from.getTime()) / 60_000),
  );
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

/** The snapshot line: fixed text and numbers only; a failing read degrades to a fixed line. */
async function snapshotLine(
  deps: Pick<DashboardPageDeps, 'wrappedBackfill'>,
  csrfToken: string | undefined,
): Promise<SafeHtml> {
  let status: SnapshotStatus;
  try {
    status = await deps.wrappedBackfill.snapshot();
  } catch (error: unknown) {
    logger.warn(
      `Group snapshot status failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return html`<p class="muted">Group snapshot: status unavailable.</p>`;
  }
  const { lastRun, openRun } = status;
  const failed = (run: SnapshotRun | undefined): string => {
    return run?.lastError ? ` Last tick failed (${run.lastError}).` : '';
  };
  const parts: string[] = [];
  if (openRun) {
    const total = openRun.eventsFetched + status.pending;
    parts.push(
      `Group snapshot: refreshing (${openRun.kind}): ${n(openRun.eventsFetched)} of ~${n(total)} events read.` +
        failed(openRun),
    );
  }
  if (lastRun?.finishedAt) {
    parts.push(
      `Group snapshot: updated ${age(lastRun.finishedAt, status.now)} ago (${pacificDateTime(lastRun.finishedAt)} Pacific) · ` +
        `${n(status.events)} events · ${n(status.rsvps)} RSVPs · last run: ${lastRun.kind}, ` +
        `${n(lastRun.requests)} calls, ${n(lastRun.failed)} failed.${openRun ? '' : failed(lastRun)}`,
    );
  }
  if (parts.length === 0) {
    parts.push('Group snapshot: not pulled yet.');
  }
  const { pace, lastTick } = status;
  const tickAt = lastTick ? Date.parse(lastTick.at) : Number.NaN;
  const lastTickText = Number.isFinite(tickAt)
    ? ` · last tick ${age(new Date(tickAt), status.now)} ago: ${n(lastTick?.calls ?? 0)} calls, ` +
      `${n(lastTick?.fetched ?? 0)} events read` +
      (lastTick?.error ? ` (failed: ${lastTick.error})` : '')
    : '';
  parts.push(
    `Pace: ${n(pace.callsPerTick)} Meetup calls a tick, ${n(pace.concurrency)} at a time${lastTickText}.`,
  );
  if (status.hidden > 0) {
    parts.push(
      `${n(status.hidden)} events have RSVPs Meetup no longer shows (their attendees left Meetup).`,
    );
  }
  if (status.failing > 0) {
    parts.push(
      `${n(status.failing)} events failed their last RSVP read; they are retried each run.`,
    );
  }
  const form =
    !openRun && csrfToken !== undefined
      ? html`<form method="post" action="${localUrl(SNAPSHOT_REFRESH_PATH)}">
          <input type="hidden" name="_csrf" value="${csrfToken}" />
          <button type="submit" class="ghost">Refresh snapshot now</button>
          <span class="muted">1.5 Leadership Team only.</span>
        </form>`
      : '';
  return html`${parts.map((text) => html`<p class="muted">${text}</p>`)} ${form}`;
}

const counts = (run: BackfillRun) =>
  `built ${run.built}, skipped ${run.skipped}, failed ${run.failed}`;

/** How long a run took, to the minute: "45 s", "58 min", "1 h 30 min". */
function duration(from: Date, to: Date): string {
  const totalSeconds = Math.max(
    0,
    Math.round((to.getTime() - from.getTime()) / 1000),
  );
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }
  const minutes = Math.round(totalSeconds / 60);
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The card's body from a status; the card wrapper and the deadline are home.ts's. */
export async function wrappedBackfillCard(
  deps: Pick<DashboardPageDeps, 'wrappedBackfill'>,
  view: { csrfToken?: string; backfillNotice?: unknown },
): Promise<SafeHtml> {
  const status = await deps.wrappedBackfill.status();
  const { lastRun, openRun } = status;
  const last = lastRun?.finishedAt
    ? html`<p>
        Last run finished ${pacificDateTime(lastRun.finishedAt)} Pacific and
        took ${duration(lastRun.startedAt, lastRun.finishedAt)}:
        ${String(lastRun.membersTotal)} members: ${counts(lastRun)};
        ${String(lastRun.requests)} Meetup client calls.
      </p>`
    : html`<p>No run yet.</p>`;
  const running = openRun
    ? html`<p>
        Running: ${String(openRun.membersDone)} of
        ${String(openRun.membersTotal)} members (${counts(openRun)}), started
        ${pacificDateTime(openRun.startedAt)} Pacific;
        ${String(openRun.requests)} Meetup client calls so far.
      </p>`
    : '';
  let nextRun = 'as soon as the job runs';
  if (openRun) {
    nextRun = 'running now';
  } else if (lastRun?.finishedAt) {
    nextRun = `${pacificDateTime(new Date(lastRun.finishedAt.getTime() + RUN_INTERVAL_MS))} Pacific`;
  }
  const nextTick = status.nextTickAt
    ? `${pacificTime(status.nextTickAt)} Pacific`
    : 'the job is not running';
  const queue = html`<p class="muted">
      Queue: ${String(status.queueLength)} · Stored Wrapped entries:
      ${String(status.entries)}
    </p>
    <p class="muted">Next tick: ${nextTick} · Next run: ${nextRun}</p>`;
  const form =
    !openRun && view.csrfToken !== undefined
      ? html`<form method="post" action="${localUrl(WRAPPED_BACKFILL_PATH)}">
          <input type="hidden" name="_csrf" value="${view.csrfToken}" />
          <button type="submit" class="ghost">Run now</button>
          <span class="muted">1.5 Leadership Team only.</span>
        </form>`
      : '';
  return html`<div class="card">
    <h2>Wrapped daily refresh</h2>
    <p class="muted">
      Runs about once a day and keeps each linked member's Wrapped up to date
      from the daily group snapshot. It is not catching up on a backlog. It
      posts in the alerts channel only when something is wrong: a member's
      Wrapped could not be rebuilt (retried on the next run), the job hit an
      error, or no run has finished in ${String(STALE_RUN_AFTER_MS / 3_600_000)}
      hours.
    </p>
    ${backfillNotice(view.backfillNotice)} ${last} ${running}
    ${
      status.lastError
        ? html`<p class="note attn">
            Last tick failed (${status.lastError.error}) at
            ${pacificDateTime(new Date(status.lastError.at))} Pacific; the
            refresh retries every 5 minutes.
          </p>`
        : ''
    }
    ${queue} ${form} ${rebuildModal(view.csrfToken)}
    ${await snapshotLine(deps, view.csrfToken)}
  </div>`;
}

/**
 * Refresh a member's Wrapped: a pop-up (the UI kit's confirmModal) asking
 * for the member and the year. Queued for the refresh job, so it never spends
 * the member's hourly slot and is paced like every other build.
 */
function rebuildModal(csrfToken: string | undefined): SafeHtml | '' {
  if (csrfToken === undefined) {
    return '';
  }
  const thisYear = String(tz(dayjs()).year());
  return html`<div class="actions rebuild-member">
    ${confirmModal({
      trigger: {
        label: "Refresh a member's Wrapped…",
        hint: '1.5 Leadership Team only',
      },
      title: "Refresh a member's Wrapped",
      tip: html`Rebuilds the member's year from the latest group data (the daily
      group snapshot, or Meetup directly for a member the snapshot does not
      hold) on the next tick (within 5 minutes), even when the stored copy is
      fresh, and replaces it. Members can no longer rebuild their own. 1.5
      Leadership Team only.`,
      action: localUrl(WRAPPED_REBUILD_PATH),
      fields: html`<input type="hidden" name="_csrf" value="${csrfToken}" />
        <label class="field"
          >Discord user ID or Meetup member ID
          <input
            name="member"
            required
            inputmode="numeric"
            pattern="[0-9]{1,20}"
            autocomplete="off"
        /></label>
        <label class="field"
          >Year
          <input
            name="year"
            type="number"
            required
            min="${String(FIRST_WRAPPED_YEAR)}"
            max="${thisYear}"
            value="${thisYear}"
        /></label>`,
      confirmLabel: 'Queue the refresh',
      tone: 'primary',
    })}
    <span class="muted">1.5 Leadership Team only.</span>
  </div>`;
}

const DISCORD_ID = /^[0-9]{17,20}$/;
const MEETUP_ID = /^[1-9][0-9]{0,15}$/;

/** The form's member and year, or undefined when either is not one. */
export function parseRebuild(
  body: unknown,
  now: Date,
): { target: RebuildTarget; year: number } | undefined {
  const fields = (body ?? {}) as Record<string, unknown>;
  const member =
    typeof fields.member === 'string' ? fields.member.trim() : undefined;
  const yearText =
    typeof fields.year === 'string' ? fields.year.trim() : undefined;
  if (member === undefined || yearText === undefined) {
    return undefined;
  }
  const year = /^[0-9]{4}$/.test(yearText) ? Number(yearText) : Number.NaN;
  if (!(year >= FIRST_WRAPPED_YEAR && year <= tz(dayjs(now)).year())) {
    return undefined;
  }
  if (DISCORD_ID.test(member)) {
    return { target: { discordUserId: member }, year };
  }
  if (MEETUP_ID.test(member)) {
    return { target: { meetupMemberId: member }, year };
  }
  return undefined;
}

const back = (code: BackfillNoticeCode) =>
  `/dashboard/settings?backfill=${code}`;

/**
 * POST /dashboard/wrapped/backfill/run: asks the next tick to start a run;
 * POST /dashboard/wrapped/snapshot/run: the same for the group snapshot;
 * POST /dashboard/wrapped/rebuild: queues one member's year to be rebuilt.
 * 1.5 Leadership Team only, asked of Discord live. CSRF, Origin,
 * Sec-Fetch-Site and the per-user action rate limit are the router's
 * unsafe-method guard, which runs before this handler.
 */
export function registerWrappedBackfillRoute(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'isLeadership' | 'audit' | 'wrappedBackfill' | 'now'
  >,
): void {
  const audit = (entry: LogEntry) => {
    Promise.resolve()
      .then(() => deps.audit(entry))
      .catch((error: unknown) =>
        logger.warn(
          `Dashboard audit post failed: ${error instanceof Error ? error.name : 'Error'}`,
        ),
      );
  };

  /** The live Leadership check every action here starts with; false once answered. */
  const leaderOrBack = async (
    res: express.Response,
    code: (refusal: Refusal) => BackfillNoticeCode,
  ): Promise<boolean> => {
    const { session } = dashboardLocals(res);
    let leader: boolean;
    try {
      leader = await deps.isLeadership(session.userId);
    } catch (error: unknown) {
      logger.warn(
        `Dashboard Leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      res.redirect(303, back(code('unavailable')));
      return false;
    }
    if (leader !== true) {
      res.redirect(303, back(code('not-leadership')));
      return false;
    }
    return true;
  };

  const leadershipPost = (
    path: string,
    act: (requestedBy: string) => Promise<RunNowOutcome>,
    code: (outcome: RunNowOutcome | Refusal) => BackfillNoticeCode,
    auditEntry: (userId: string) => LogEntry,
    label: string,
  ) => {
    router.post(path, (async (_req, res) => {
      const { session } = dashboardLocals(res);
      if (!(await leaderOrBack(res, code))) {
        return;
      }
      let outcome: RunNowOutcome;
      try {
        outcome = await act(session.userId);
      } catch (error: unknown) {
        logger.warn(
          `${label} failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        res.redirect(303, back(code('error')));
        return;
      }
      if (outcome === 'requested') {
        audit(auditEntry(session.userId));
      }
      res.redirect(303, back(code(outcome)));
    }) as RequestHandler);
  };

  router.post(DASHBOARD_PATHS.wrappedRebuild, (async (req, res) => {
    const { session } = dashboardLocals(res);
    if (!(await leaderOrBack(res, (refusal) => `rebuild-${refusal}`))) {
      return;
    }
    const parsed = parseRebuild(req.body, deps.now());
    if (!parsed) {
      res.redirect(303, back('rebuild-invalid'));
      return;
    }
    let outcome: RebuildOutcome;
    try {
      outcome = await deps.wrappedBackfill.rebuildMember(
        parsed.target,
        parsed.year,
      );
    } catch (error: unknown) {
      logger.warn(
        `Wrapped rebuild failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      res.redirect(303, back('rebuild-error'));
      return;
    }
    if (outcome === 'queued') {
      const who =
        'discordUserId' in parsed.target
          ? `<@${parsed.target.discordUserId}>`
          : `Meetup member ${parsed.target.meetupMemberId}`;
      audit({
        title: 'Wrapped rebuild requested',
        description:
          `<@${session.userId}> asked for ${who}'s ${parsed.year} Wrapped ` +
          'to be rebuilt from the latest group data from the staff dashboard.',
      });
    }
    res.redirect(303, back(`rebuild-${outcome}`));
  }) as RequestHandler);

  leadershipPost(
    DASHBOARD_PATHS.wrappedBackfill,
    (by) => deps.wrappedBackfill.runNow(by),
    (outcome) => outcome,
    (userId) => ({
      title: 'Wrapped daily refresh requested',
      description: `<@${userId}> asked for a Wrapped daily refresh run from the staff dashboard.`,
    }),
    'Wrapped backfill Run now',
  );
  leadershipPost(
    DASHBOARD_PATHS.snapshotRefresh,
    (by) => deps.wrappedBackfill.refreshSnapshot(by),
    (outcome) => `snapshot-${outcome}`,
    (userId) => ({
      title: 'Group snapshot refresh requested',
      description: `<@${userId}> asked for a group snapshot refresh from the staff dashboard.`,
    }),
    'Group snapshot refresh',
  );
}
