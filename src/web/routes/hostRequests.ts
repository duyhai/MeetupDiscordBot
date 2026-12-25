import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { ASK_WITHIN_DAYS } from '../../lib/hostingPath/feedbackTick.js';
import {
  type HostRecord,
  NEW_HOST_UNTIL_HOSTED,
  type NewHosts,
} from '../../lib/hostingPath/newHost.js';
import { prefixFor } from '../../lib/hosts/eventRequest.js';
import {
  Standing,
  readStandings,
  standingLabels,
} from '../../lib/hosts/standing.js';
import {
  type ViewerMeetupIds,
  isOwnRequest,
  mayBeOwnRequest,
} from '../../lib/hosts/ownRequest.js';
import { TIP_LINE } from '../../lib/hosts/requestPost.js';
import {
  ExistingEvent,
  PUBLISH_FAILURES,
  PublishOutcome,
  STUCK_PUBLISHING_MS,
  canDeny,
  canResolve,
  canRetry,
  startHasPassed,
} from '../../lib/hosts/publishRequest.js';
import {
  DECISION_ACTIONS,
  DECISION_MESSAGES,
  DecisionAction,
  REFUSAL_AUDIT_WINDOW_MS,
  StaffRequestStore,
  decideRequest,
} from '../../lib/hosts/requestDecision.js';
import {
  ChecklistKey,
  checklistLabel,
} from '../../lib/hosts/reviewChecklist.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import {
  DENY_REASON_MAX,
  EVENT_REQUEST_STATUSES,
  EventRequest,
  EventRequestStatus,
  PublishFrom,
} from '../../lib/repositories/postgresEventRequestRepository.js';
import {
  GUEST_HOST_EVENT_DESCRIPTION,
  createEventTemplate,
} from '../../templates/createEventTemplate.js';
import { dashboardLocals } from '../dashboardRouter.js';
import {
  SafeHtml,
  html,
  localUrl,
  memberText,
  requestCardTarget,
  safeHref,
} from '../html.js';
import { discordUserLink, memberHistoryLink, memberLink } from '../links.js';
import { dashboardPage, load, loadOptional, notFound } from '../pageKit.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { collapsible, confirmModal } from '../ui/index.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import {
  ASK_AGAIN_OPEN_DAYS,
  ASK_AGAIN_UNTIL_DAYS,
  FeedbackAsk,
  PostgresFeedbackRepository,
} from '../../lib/repositories/postgresFeedbackRepository.js';
import {
  NEW_HOST_BADGE,
  canBeMarked,
  linkForAll,
  linkToRead,
  newHostBox,
} from './newHostBox.js';
import { LinkViewer, linkMeetupPrompt } from './linkMeetup.js';
import { viewerMeetupIds } from './viewerMeetupIds.js';
import { LeadershipAnswer, leadershipOf } from './workspaceActions.js';

const logger = new Logger({ name: 'dashboard' });

const REQUEST_ID = /^[1-9][0-9]{0,17}$/;
const VERSION = /^[1-9][0-9]{0,8}$/;
const MEMBER_ID = /^[0-9]{1,20}$/;
const EVENT_ID = /^[A-Za-z0-9]{1,32}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_DECIDED = 20;
/** Less than the page's own deadline: without them the queue still opens. */
const STANDING_DEADLINE_MS = 3_000;
/** How many of one status a filtered page lists. */
const FILTERED_LIMIT = 100;

/** The store the queue reads and the decision service writes (requestDecision.ts). */
export type { StaffRequestStore } from '../../lib/hosts/requestDecision.js';

/** The queue's dependencies, on DashboardPageDeps. */
export interface HostRequestDeps {
  /** Rejects when Postgres cannot answer: the page answers 503. */
  eventRequests: () => Promise<StaffRequestStore>;
  /** publishRequest with the organizer credential; the actor is the leader's Discord id. */
  publishRequest: (
    id: string,
    version: number,
    actor: string,
    from: PublishFrom[],
    options?: { detail?: string | null },
  ) => Promise<PublishOutcome>;
  /**
   * The Meetup event a failed request may have become without it being
   * recorded (publishRequest's findExisting). Throws when Meetup cannot answer.
   */
  findExistingEvent: (
    request: EventRequest,
  ) => Promise<ExistingEvent | undefined>;
  /** Tests only: how long the pre-deny Meetup check may take. */
  denyCheckDeadlineMs?: number;
  /**
   * Shows a decision on the request's Discord post (requestPost.ts). Fire
   * and forget; absent in tests that have no Discord.
   */
  mirrorRequest?: (request: EventRequest) => Promise<unknown>;
  /**
   * How many past events each host has hosted (the Discord post's "Number
   * of hosted events"), bounded and cached (hostedCounts.ts): hosts missing
   * from the map show no count. Never rejects. Absent in tests without it.
   */
  hostedCounts?: (meetupMemberIds: string[]) => Promise<Map<string, number>>;
  /**
   * Who is a new host and what they co-hosted, for leadership only.
   * undefined: the feature is off. Rejects when it cannot be read. Absent in
   * tests without it.
   */
  newHosts?: (meetupMemberIds: string[]) => Promise<NewHosts | undefined>;
  /**
   * What co-hosts answered about a new host, for leadership only, and the
   * asks leadership adds. Rejects when Postgres cannot answer. Read only
   * where newHosts is on. Absent in tests without it.
   */
  feedback?: () => Promise<
    Pick<PostgresFeedbackRepository, 'about' | 'add' | 'askAgain'>
  >;
  /**
   * The Meetup id linked to the viewer's Discord account, so a leader's own
   * request is known even when it was saved with no Discord account.
   * undefined: none linked. Rejects when it cannot be read. Absent in tests
   * without it.
   */
  viewerMeetupId?: (discordUserId: string) => Promise<string | undefined>;
  /**
   * Whether hosting-path is on for leadership. Never rejects: a flag that
   * cannot be read is off. Asked before anything else where it is given;
   * absent in tests without it.
   */
  hostingPathOn?: () => Promise<boolean>;
}

type QueueAction = DecisionAction;

/** Every code a queue POST can send back in `?result=`: the service's texts plus the page's own. */
export const HOST_REQUEST_RESULT_MESSAGES = {
  ...DECISION_MESSAGES,
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'feedback-asked': "They'll get a message between 10 AM and 8 PM Pacific.",
  'feedback-pending':
    'They were already asked. Their message has not gone out yet.',
  'feedback-too-soon': 'They were already asked today.',
  'feedback-answered': 'They already answered. Nobody was asked again.',
  'feedback-limit': 'They were already asked again twice. Nobody was asked.',
  'feedback-not-new': 'Nobody was asked. They are no longer a New host.',
  'feedback-too-old': `Nobody was asked. That event was ${ASK_WITHIN_DAYS} days ago or more.`,
  'feedback-over': `Nobody was asked again. That event was ${ASK_AGAIN_UNTIL_DAYS} days ago or more.`,
  'feedback-unlinked': 'Nobody was asked. Link your Meetup account first.',
  'feedback-own':
    'Nobody was asked. You cannot ask for feedback about yourself.',
  'feedback-failed':
    "Nobody was asked. The hosting record or the feedback can't be read right now. Try again in a few minutes.",
} as const;
export type HostRequestResultCode = keyof typeof HOST_REQUEST_RESULT_MESSAGES;

const DONE: ReadonlySet<HostRequestResultCode> = new Set([
  'published',
  'denied',
  'resolved',
  'feedback-asked',
]);

const isResultCode = (code: unknown): code is HostRequestResultCode =>
  typeof code === 'string' && Object.hasOwn(HOST_REQUEST_RESULT_MESSAGES, code);

export function resultNotice(
  code: unknown,
  /** Who is looking, and the page it is on; without them, no link button. */
  viewer?: LinkViewer,
  back: 'host-requests' | 'new-hosts' = 'host-requests',
): SafeHtml | '' {
  if (!isResultCode(code)) {
    return '';
  }
  if (code === 'feedback-unlinked' && viewer) {
    return html`<div class="note attn">
      <p>${HOST_REQUEST_RESULT_MESSAGES[code]}</p>
      ${linkMeetupPrompt(viewer, back, { steps: false })}
    </div>`;
  }
  return DONE.has(code)
    ? html`<p class="note info">${HOST_REQUEST_RESULT_MESSAGES[code]}</p>`
    : html`<p class="note attn">${HOST_REQUEST_RESULT_MESSAGES[code]}</p>`;
}

const queuePath = () => dashboardPath(DASHBOARD_PATHS.hostRequests);
const actionPath = (id: string, action: QueueAction) =>
  `${queuePath()}/${id}/${action}`;

/** One form field as a string; a missing or repeated field is undefined. */
function field(body: unknown, name: string): string | undefined {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * What the reviewer ticked when they approved, from the history: approvals
 * made 2026-11-10 to 2026-11-17 carried the checklist, which now lives on
 * the host's announce page (reviewChecklist.ts). Later approvals record
 * none, so their cards show nothing here.
 */
function checklistRecord(ticked: ChecklistKey[] | undefined): SafeHtml | '' {
  if (ticked === undefined) {
    return '';
  }
  return ticked.length === 0
    ? html`<p class="muted">Reviewer checklist: nothing ticked.</p>`
    : html`<p class="muted">
        Reviewer confirmed: ${ticked.map(checklistLabel).join(' · ')}
      </p>`;
}

export const whenLabel = (startLocal: string) =>
  dayjs(startLocal).format('ddd, MMM D, YYYY [at] h:mm A');

/** Each status as the queue names it, on the badge and in the drop-down. */
export const STATUS_LABELS: Record<EventRequestStatus, string> = {
  pending: 'Waiting',
  publishing: 'Publishing',
  published: 'Published',
  failed: 'Failed',
  denied: 'Denied',
};

/** One picture per status, the same in the drop-down, the headings and the cards. */
const STATUS_EMOJI: Record<EventRequestStatus, string> = {
  pending: '⏳',
  publishing: '📤',
  published: '✅',
  failed: '⚠️',
  denied: '🚫',
};
const ALL_EMOJI = '📋';

/** "⏳ Waiting": the word is what a screen reader says, the emoji is only for the eye. */
function statusName(status: EventRequestStatus): SafeHtml {
  return html`<span aria-hidden="true">${STATUS_EMOJI[status]}</span>
    ${STATUS_LABELS[status]}`;
}

/** Denied is attention-coloured like Waiting and Failed: it should stand out. */
function statusBadge(r: EventRequest): SafeHtml {
  const name = statusName(r.status);
  switch (r.status) {
    case 'publishing':
      return html`<span class="badge info">${name}</span>`;
    case 'published':
      return html`<span class="badge ok">${name}</span>`;
    default:
      return html`<span class="badge attn">${name}</span>`;
  }
}

/** `?status=`: one of the table's statuses, else the default view. */
export function statusFilter(value: unknown): EventRequestStatus | undefined {
  return typeof value === 'string' &&
    (EVENT_REQUEST_STATUSES as readonly string[]).includes(value)
    ? (value as EventRequestStatus)
    : undefined;
}

type StatusCounts = Map<EventRequestStatus, number> | undefined;

/**
 * One drop-down of every status, each with its count when the store counts,
 * on a plain GET form: it works with scripts off. All sends an empty status,
 * which is the default view. An option holds text only, so its emoji is kept
 * from screen readers by naming the option (aria-label) instead.
 */
function filterForm(
  selected: EventRequestStatus | undefined,
  counts: StatusCounts,
): SafeHtml {
  const option = (
    status: EventRequestStatus | undefined,
    emoji: string,
    label: string,
  ) => {
    const text =
      status && counts ? `${label} (${counts.get(status) ?? 0})` : label;
    const value = status ?? '';
    return status === selected
      ? html`<option value="${value}" aria-label="${text}" selected>
          ${emoji} ${text}
        </option>`
      : html`<option value="${value}" aria-label="${text}">
          ${emoji} ${text}
        </option>`;
  };
  return html`<form
    method="get"
    action="${localUrl(queuePath())}"
    class="filters pick"
  >
    <label
      >Show
      <select name="status" autocomplete="off">
        ${option(undefined, ALL_EMOJI, 'All')}
        ${EVENT_REQUEST_STATUSES.map((s) =>
          option(s, STATUS_EMOJI[s], STATUS_LABELS[s]),
        )}
      </select></label
    >
    <button type="submit" class="ghost">Show</button>
  </form>`;
}

/**
 * The drop-down hides the counts of what it is not showing: what waits for
 * a person stays in sight under it. That is the waiting and failed ones, and
 * a publish that got stuck (not one simply under way). On All the waiting
 * list is the first thing below, so it is not named.
 */
function alsoOpen(
  selected: EventRequestStatus | undefined,
  counts: StatusCounts,
  stuck: number,
): SafeHtml | '' {
  const waitingShown = selected === undefined || selected === 'pending';
  const others: [EventRequestStatus, string, number][] = (
    [
      ['pending', '', waitingShown ? 0 : (counts?.get('pending') ?? 0)],
      ['failed', '', selected === 'failed' ? 0 : (counts?.get('failed') ?? 0)],
      ['publishing', ', stuck', selected === 'publishing' ? 0 : stuck],
    ] satisfies [EventRequestStatus, string, number][]
  ).filter(([, , count]) => count > 0);
  return others.length === 0
    ? ''
    : html`<p class="also-open">
        Needs a look:
        ${others.map(
          ([s, more, count]) =>
            html`<a href="${localUrl(`${queuePath()}?status=${s}`)}"
              >${statusName(s)}${more} (${count})</a
            > `,
        )}
      </p>`;
}

function tierBadge(r: EventRequest): SafeHtml {
  return r.tier === 'promoted'
    ? html`<span class="badge ok">Community Host</span>`
    : html`<span class="badge neutral">Guest Host</span>`;
}

/** Still "publishing" long after it began: it was cut off, and waits for Retry. */
const isStuck = (r: EventRequest, now: Date): boolean =>
  r.status === 'publishing' &&
  now.getTime() - r.updatedAt.getTime() >= STUCK_PUBLISHING_MS;

/**
 * The leader's buttons for one card; none for a Moderator. No Approve for
 * someone known to be banned: publishing refuses it (publishRequest.ts).
 */
function cardActions(
  r: EventRequest,
  leader: boolean,
  csrf: string,
  now: Date,
  banned: boolean,
): SafeHtml {
  if (!leader) {
    return html``;
  }
  const csrfField = html`<input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="version" value="${r.version}" />`;
  // Both decisions open a pop-up (ui/modal.ts), so nothing opens inline and
  // the card never shifts; the same POST forms, fields and CSRF as before.
  const denyForm = confirmModal({
    trigger: { label: 'Deny', tone: 'danger' },
    title: 'Deny this request',
    tip: html`The host sees the reason on their dashboard, and may also get it
    as a private Discord message. The request's Discord post shows it too, if
    there is one. Nothing is created on Meetup.`,
    action: localUrl(actionPath(r.id, 'deny')),
    fields: html`${csrfField}
      <label class="field"
        >Reason (the host sees it)
        <textarea
          name="reason"
          rows="3"
          maxlength="${DENY_REASON_MAX}"
          required
        ></textarea>
      </label>`,
    confirmLabel: 'Deny',
    tone: 'danger',
  });
  const approveForm = confirmModal({
    trigger: { label: 'Approve', tone: 'primary' },
    title: 'Approve and publish',
    tip: html`Publishes <strong>${memberText(r.title)}</strong> on Meetup now,
      with the organizer login, titled "${prefixFor(r.tier).trim()} …" (the tag
      follows the host's tier when it publishes). The host announces it themself
      from the host dashboard.`,
    action: localUrl(actionPath(r.id, 'approve')),
    fields: csrfField,
    confirmLabel: 'Approve and publish',
    tone: 'primary',
  });
  // Publishing refuses a start in the past; offer only Deny for one.
  const started = startHasPassed(r.startLocal, now);
  if (r.status === 'pending') {
    let approve = approveForm;
    if (started) {
      approve = html`<p class="note attn">
        The start time has passed, so this can no longer be published.
      </p>`;
    } else if (banned) {
      approve = html`<p class="note attn">
        They are banned, so this can't be published.
      </p>`;
    }
    return html`<div class="actions">${approve} ${denyForm}</div>`;
  }
  if (r.status === 'failed' || isStuck(r, now)) {
    // Deny asks Meetup first (an event may exist that was never recorded);
    // a request with its event recorded is finished by Retry or by hand.
    const retryForm = canRetry(r, now)
      ? html`<form
          method="post"
          action="${localUrl(actionPath(r.id, 'retry'))}"
        >
          ${csrfField}
          <button type="submit">Retry</button>
        </form>`
      : html`<p class="note attn">
          The start time has passed and no event was recorded, so Retry can only
          fail. Deny it with a note to the host.
        </p>`;
    const resolveForm = canResolve(r)
      ? html`<form
          method="post"
          action="${localUrl(actionPath(r.id, 'resolve'))}"
        >
          ${csrfField}
          <p class="muted">
            Fixed it on Meetup by hand? Mark it resolved and the host sees it as
            published.
          </p>
          <button type="submit" class="secondary">Mark resolved</button>
        </form>`
      : '';
    return html`<div class="actions">
      ${retryForm} ${resolveForm} ${canDeny(r) ? denyForm : ''}
    </div>`;
  }
  return html``;
}

const DEFAULT_LIMITS = createEventTemplate.rsvpSettings;
const TEMPLATE_PHOTO = createEventTemplate.featuredPhotoId ?? null;

/** Which description a request carries, for the card's label. */
function descriptionKind(r: EventRequest): 'standard' | 'custom' | 'copied' {
  if (r.kind === 'copy') {
    return 'copied';
  }
  return r.description.replace(TIP_LINE, '') === GUEST_HOST_EVENT_DESCRIPTION
    ? 'standard'
    : 'custom';
}

/** One limit, flagged when it is not the template's. */
function limitText(label: string, value: number, standard: number): SafeHtml {
  return value === standard
    ? html`${label} ${value}`
    : html`<strong>${label} ${value}</strong> (default ${standard})`;
}

/**
 * What approving publishes besides the title and time: the limits and the
 * description, escaped, folded away. Anything the host changed from the
 * template is marked, so a leader sees it before approving.
 */
function requestSettings(r: EventRequest): SafeHtml {
  const kind = descriptionKind(r);
  const limitsChanged =
    r.rsvpLimit !== DEFAULT_LIMITS.rsvpLimit ||
    r.guestLimit !== DEFAULT_LIMITS.guestLimit;
  const badges = [
    kind === 'custom'
      ? html`<span class="badge attn">Custom description</span>`
      : '',
    // Hosts edit their own events on Meetup, so a copied description is
    // host-written too: it gets the same attention.
    kind === 'copied'
      ? html`<span class="badge attn">Description from the host's event</span>`
      : '',
    limitsChanged && r.kind === 'fresh'
      ? html`<span class="badge attn">Custom limits</span>`
      : '',
  ];
  const summary = {
    standard: 'Description: the standard one',
    custom: 'Description: written by the host',
    copied: "Description: from the host's own event",
  }[kind];
  // On one line: the block keeps the description's line breaks.
  const text = html`<div class="desc-text">${memberText(r.description)}</div>`;
  return html`<p>
      ${limitText('RSVP limit', r.rsvpLimit, DEFAULT_LIMITS.rsvpLimit)} ·
      ${limitText('Guests per member', r.guestLimit, DEFAULT_LIMITS.guestLimit)}
      ${badges}
    </p>
    ${r.kind === 'copy' ? copyDetails(r) : ''}
    <details class="request-description">
      <summary>${summary}</summary>
      ${text}
    </details>`;
}

/**
 * What else a copy publishes, taken from the host's event: the venue,
 * the directions and the featured photo. Ids only (the staff CSP loads no
 * Meetup images), so a leader can look them up on Meetup.
 */
function copyDetails(r: EventRequest): SafeHtml {
  const photo =
    r.featuredPhotoId === null
      ? 'none'
      : r.featuredPhotoId === TEMPLATE_PHOTO
        ? "the group's standard photo"
        : `Meetup photo ${r.featuredPhotoId}`;
  return html`<ul class="copy-details">
    <li>
      Venue:
      ${r.venueId === null ? 'none (online, or none set)' : `Meetup venue ${r.venueId}`}
    </li>
    <li>
      Directions: ${r.howToFindUs === null ? 'none' : memberText(r.howToFindUs)}
    </li>
    <li>Photo: ${photo}</li>
  </ul>`;
}

/**
 * " · 8 events hosted before", or why there is no number; nothing for a
 * card the page did not ask about (a decided one).
 */
function hostedLine(count: number | undefined, asked: boolean): SafeHtml | '' {
  if (count !== undefined) {
    return html` ·
      <strong>${count} event${count === 1 ? '' : 's'} hosted before</strong>`;
  }
  return asked
    ? html` ·
        <span class="muted">hosted count unavailable (Meetup was slow)</span>`
    : '';
}

/**
 * Who asked, as the Discord post shows it: the host (linked to their Meetup
 * profile, where their past events are), their Meetup id, their Discord
 * account when known, how many events they have hosted, and their no-show
 * history on this dashboard.
 */
function hostDetails(
  r: EventRequest,
  hosted: number | undefined,
  asked: boolean,
): SafeHtml {
  const history = memberHistoryLink(r.meetupMemberId);
  const discord =
    r.discordUserId === null
      ? ''
      : html` · Discord: ${discordUserLink(r.discordUserId, 'profile')}`;
  return html`<p class="request-host">
    Host: ${memberLink({ id: r.meetupMemberId, name: r.hostName })} · Meetup ID
    ${r.meetupMemberId}${discord}${hostedLine(hosted, asked)}
    ${history ? html` · <a href="${history}">No-show history</a>` : ''}
  </p>`;
}

/** 'link-first': the request may be the viewer's own, so it was not read. */
type CardStanding = Standing | 'unavailable' | 'link-first';

interface CardContext {
  checklist: ChecklistKey[] | undefined;
  hosted: number | undefined;
  /** Whether the page asked for this host's count (actionable cards only). */
  asked: boolean;
  /** Their hosting record; undefined: nothing to show (see newHostsFor). */
  record: HostRecord | 'unavailable' | undefined;
  names: NewHosts['names'];
  /** When the records were last pulled; undefined with none read. */
  asOf: Date | undefined;
  /** What was asked about them; undefined: not read (see newHostsFor). */
  feedback?: FeedbackAsk[] | 'unavailable';
  /** The request is the viewer's own: nothing said about them is shown. */
  own?: boolean;
  /** It may be the viewer's own (mayBeOwnRequest): the answers were not read. */
  linkFirst?: boolean;
  /** Whether they are banned or suspended; undefined: not read (see standingsOf). */
  standing?: CardStanding;
  /** Why publishing failed is not for this viewer (see reasonHiddenOf). */
  reasonHidden?: boolean;
  /** The link button, when this is the one card that asks for it. */
  linkPrompt?: SafeHtml;
}

/** In place of a reason that could tell someone about themselves. */
const REASON_HIDDEN = "This request can't be published.";

/** Exported for its tests. */
export function requestCard(
  r: EventRequest,
  leader: boolean,
  csrf: string,
  now: Date,
  context: CardContext,
): SafeHtml {
  const meetup = safeHref(r.eventUrl ?? '');
  const tip = TIP_LINE.exec(r.description)?.[1];
  // Leadership only, checked here as well as where the records are read.
  // Nor to a leader about themselves: the answers are not for the person
  // they are about.
  const reads = leader && context.own !== true;
  const record = reads ? context.record : undefined;
  const linkFirst = reads && context.linkFirst === true;
  const asks = reads && !linkFirst ? context.feedback : undefined;
  const feedback = asks === undefined ? undefined : { asks, csrf, now };
  const said = Array.isArray(asks) && asks.length > 0;
  const standing = reads ? context.standing : undefined;
  const known = typeof standing === 'object' ? standing : undefined;
  const labels = known === undefined ? [] : standingLabels(known);
  let newHost: SafeHtml | '' = '';
  let marked = false;
  if (record === 'unavailable' || (record?.newHost && !context.asOf)) {
    // What was said is still shown: it does not come from the record.
    newHost = html`<p class="note">
        Their hosting record can't be read right now.
      </p>
      ${
        feedback !== undefined && (said || asks === 'unavailable')
          ? newHostBox(
              r.meetupMemberId,
              undefined,
              context.names,
              undefined,
              feedback,
            )
          : ''
      }`;
  } else if (record !== undefined && context.asOf) {
    // The box outlives the mark wherever something was asked.
    if (record.newHost || said || asks === 'unavailable') {
      newHost = newHostBox(
        r.meetupMemberId,
        record,
        context.names,
        context.asOf,
        feedback,
      );
    }
    // The hosted count is live and the record is up to a day or two old:
    // once the live count says they are past it, the mark would be wrong.
    marked =
      record.newHost &&
      (context.hosted === undefined || context.hosted < NEW_HOST_UNTIL_HOSTED);
  }
  return html`<div class="card">
    ${requestCardTarget(r.id)}
    <h3>${memberText(r.title)}</h3>
    <p>
      ${statusBadge(r)}
      ${labels.map((label) => html`<span class="badge attn">${label}</span> `)}
      ${marked ? NEW_HOST_BADGE : ''} ${tierBadge(r)}
    </p>
    ${
      standing === 'unavailable'
        ? html`<p class="note">
            We can't check whether they are banned or suspended right now.
          </p>`
        : ''
    }
    ${hostDetails(r, context.hosted, context.asked)} ${newHost}
    ${linkToRead(
      { answers: linkFirst, standing: standing === 'link-first' },
      context.linkPrompt,
    )}
    <p>
      ${whenLabel(r.startLocal)} ·
      ${r.duration.replace(/^PT/, '').toLowerCase()} ·
      ${r.kind === 'copy' ? `copy of Meetup event ${r.sourceEventId ?? ''}` : 'new event'}
    </p>
    ${requestSettings(r)}
    ${tip === undefined ? '' : html`<p>💡 Host Tip: ${memberText(tip)}</p>`}
    <p class="muted">
      Request #${r.id}, sent ${dayjs(r.createdAt).format('MMM D, h:mm A')}
    </p>
    ${r.denyReason ? html`<p>Reason: ${memberText(r.denyReason)}</p>` : ''}
    ${checklistRecord(context.checklist)}
    ${
      r.failure
        ? html`<p class="note attn wrap-anywhere">
            ${context.reasonHidden ? REASON_HIDDEN : r.failure}
          </p>`
        : ''
    }
    ${
      meetup
        ? html`<p>
            <a href="${meetup}" rel="noopener noreferrer" target="_blank"
              >Open on Meetup</a
            >
          </p>`
        : ''
    }
    ${cardActions(r, leader, csrf, now, known?.banned === true)}
  </div>`;
}

/** "Denied (2)", or "Denied (showing 100 of 250)" when the page lists fewer than the table holds. */
function filteredHeading(view: {
  status: EventRequestStatus;
  listed: EventRequest[];
  counts: StatusCounts;
}): SafeHtml {
  const listed = view.listed.length;
  const total = view.counts?.get(view.status);
  const count =
    total === undefined || total <= listed
      ? String(listed)
      : `showing ${listed} of ${total}`;
  return html`${statusName(view.status)} (${count})`;
}

/** The default view (waiting, needing attention, recently decided) or one status's list. */
type QueueView = {
  checklists: Map<string, ChecklistKey[]>;
  /** Hosted counts by Meetup id, for the hosts in `asked`. */
  hosted: Map<string, number>;
  /** The requests whose host count was asked for (the actionable ones). */
  asked: Set<string>;
  /** By request id; 'unavailable' when the records could not be read. */
  records: Map<string, HostRecord | 'unavailable'>;
  names: NewHosts['names'];
  /** When the records were last pulled; undefined with none read. */
  asOf: Date | undefined;
  /** By the host's Meetup id; undefined: not read. */
  feedback: Map<string, FeedbackAsk[]> | 'unavailable' | undefined;
  /** The requests that are the viewer's own, by their Meetup id; absent: not looked up. */
  own?: Set<string>;
  /** The requests that may be the viewer's own: their answers were not read. */
  linkFirst?: Set<string>;
  /** By request id, for a leader and never their own; absent: not read. */
  standings: Map<string, CardStanding>;
  /** By request id: those whose failure is shown without its reason. */
  reasonHidden: Set<string>;
  counts: StatusCounts;
  /** Publishes that got stuck; none when they could not be read. */
  stuck: EventRequest[];
} & (
  | {
      kind: 'default';
      pending: EventRequest[];
      attention: EventRequest[];
      decided: EventRequest[];
    }
  | { kind: 'one'; status: EventRequestStatus; listed: EventRequest[] }
);

function queueBody(
  view: QueueView,
  leadership: LeadershipAnswer,
  viewer: LinkViewer,
  now: Date,
  result: unknown,
  viewerDiscordId: string,
): SafeHtml {
  const mine = view.own ?? new Set<string>();
  const leader = leadership === 'leader';
  const shown = view.kind === 'one' ? view.status : undefined;
  // One button on the page: on the only card that asks for a linked account,
  // else above them all. An Ask that needed one asks for it up there too.
  const asking = new Set([
    ...(view.linkFirst ?? []),
    ...[...view.standings]
      .filter(([, standing]) => standing === 'link-first')
      .map(([id]) => id),
  ]).size;
  const linkAtTop =
    asking > 1 || (asking === 1 && result === 'feedback-unlinked');
  const notice = resultNotice(result, linkAtTop ? undefined : viewer);
  const card = (r: EventRequest) =>
    requestCard(r, leader, viewer.csrfToken, now, {
      checklist: view.checklists.get(r.id),
      hosted: view.hosted.get(r.meetupMemberId),
      asked: view.asked.has(r.id),
      record: view.records.get(r.id),
      names: view.names,
      asOf: view.asOf,
      feedback:
        view.feedback instanceof Map
          ? (view.feedback.get(r.meetupMemberId) ?? [])
          : view.feedback,
      own: r.discordUserId === viewerDiscordId || mine.has(r.id),
      linkFirst: view.linkFirst?.has(r.id),
      standing: view.standings.get(r.id),
      reasonHidden: view.reasonHidden.has(r.id),
      linkPrompt: linkAtTop
        ? undefined
        : linkMeetupPrompt(viewer, `request-${r.id}`),
    });
  const lists =
    view.kind === 'default'
      ? html`<h2>${statusName('pending')} (${view.pending.length})</h2>
          ${
            view.pending.length === 0
              ? html`<p class="muted">No requests are waiting.</p>`
              : view.pending.map(card)
          }
          ${
            view.attention.length > 0
              ? html`<h2>Needs attention (${view.attention.length})</h2>
                  ${view.attention.map(card)}`
              : ''
          }
          <h2>Recently decided</h2>
          ${
            view.decided.length === 0
              ? html`<p class="muted">Nothing yet.</p>`
              : view.decided.map(card)
          }`
      : html`<h2>${filteredHeading(view)}</h2>
          ${
            view.listed.length === 0
              ? html`<p class="muted">
                  No ${STATUS_LABELS[view.status].toLowerCase()} requests.
                </p>`
              : view.listed.map(card)
          }`;
  return html`<div class="card">
      <h1>Host requests</h1>
      <p class="muted">
        Events hosts asked for. Approving publishes the event on Meetup.
      </p>
      ${
        leader
          ? ''
          : html`<p class="muted">
              Only the 1.5 Leadership Team can approve or deny.
            </p>`
      }
      ${notice} ${filterForm(shown, view.counts)}
      ${alsoOpen(shown, view.counts, view.stuck.length)}
      <div class="how-it-works">
        ${collapsible({
          summary: 'How this works',
          body: html`<p>
            Hosts ask for these events on the host dashboard. Approving
            publishes the event on Meetup with the organizer login, titled
            "[Guest Host] …". Community Hosts publish their own; theirs appear
            here only if publishing failed.
          </p>`,
        })}
      </div>
    </div>
    ${linkAtTop ? linkForAll(viewer) : ''} ${lists}`;
}

function stalePage(res: Response): void {
  dashboardPage(res, {
    title: 'Request changed',
    status: 409,
    body: html`<div class="card">
      <h1>Someone just acted on this request</h1>
      <p>Nothing was changed. Reload the queue to see where it stands.</p>
      <p><a href="${localUrl(queuePath())}">Reload the queue</a></p>
    </div>`,
  });
}

/**
 * GET /dashboard/hosts/requests (Moderators and Leadership) and
 * POST /dashboard/hosts/requests/:id/(approve|deny|retry|resolve) (Leadership,
 * checked live on every POST). CSRF, Origin, Sec-Fetch-Site and the
 * per-user action rate limit are the router's unsafe-method guard.
 */
export function registerHostRequestRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    | 'now'
    | 'isLeadership'
    | 'audit'
    | 'eventRequests'
    | 'publishRequest'
    | 'findExistingEvent'
    | 'denyCheckDeadlineMs'
    | 'mirrorRequest'
    | 'hostedCounts'
    | 'newHosts'
    | 'feedback'
    | 'viewerMeetupId'
    | 'hostingPathOn'
    | 'bans'
    | 'suspensions'
  >,
): void {
  const refusalPosts = new FixedWindowLimiter(1, REFUSAL_AUDIT_WINDOW_MS, () =>
    deps.now().getTime(),
  );
  const back = (res: Response, code: HostRequestResultCode) =>
    res.redirect(303, `${queuePath()}?result=${code}`);

  router.get(DASHBOARD_PATHS.hostRequests, (async (req, res) => {
    const { session } = dashboardLocals(res);
    const status = statusFilter(req.query.status);
    // Never rejects. Asked first: what only leadership may see is not even
    // read for anyone else.
    const checking = leadershipOf(deps.isLeadership, session.userId);
    const loaded = await load(
      res,
      'host requests',
      async (): Promise<QueueView> => {
        const store = await deps.eventRequests();
        // The drop-down's counts are decoration: a failure leaves them out. The
        // promise never rejects, since the list queries run before it is
        // awaited and a rejection meanwhile would otherwise be unhandled.
        const countsOf = async (): Promise<StatusCounts> => {
          if (!store.countByStatus) {
            return undefined;
          }
          try {
            return await store.countByStatus();
          } catch (error: unknown) {
            logger.warn(
              `Request counts read failed: ${error instanceof Error ? error.name : 'Error'}`,
            );
            return undefined;
          }
        };
        const counting = countsOf();
        // Another status is shown: a stuck publish is only named, so a failure
        // leaves the mention out, like the counts.
        const stuckOf = async (): Promise<EventRequest[]> => {
          if (status === undefined || status === 'publishing') {
            return [];
          }
          try {
            const rows = await store.listByStatus(['publishing']);
            return rows.filter((r) => isStuck(r, deps.now()));
          } catch (error: unknown) {
            logger.warn(
              `Stuck requests read failed: ${error instanceof Error ? error.name : 'Error'}`,
            );
            return [];
          }
        };
        const findingStuck = stuckOf();
        // The hosted counts, for the cards a leader acts on (waiting, failed,
        // publishing): bounded and cached in hostedCounts.ts, never rejecting.
        const hostedOf = async (rows: EventRequest[]) => {
          const open = rows.filter(
            (r) => r.status !== 'published' && r.status !== 'denied',
          );
          const asked = new Set(open.map((r) => r.id));
          if (!deps.hostedCounts || open.length === 0) {
            return {
              hosted: new Map<string, number>(),
              asked: new Set<string>(),
            };
          }
          try {
            return {
              hosted: await deps.hostedCounts(
                open.map((r) => r.meetupMemberId),
              ),
              asked,
            };
          } catch {
            return { hosted: new Map<string, number>(), asked };
          }
        };
        // Whether someone waiting for an answer is banned or suspended: for a
        // leader, never about themselves. When it can't be read the card says
        // so instead of showing nothing, and publishing asks again anyway.
        const standingsOf = async (
          rows: EventRequest[],
        ): Promise<QueueView['standings']> => {
          const open = rows.filter(
            (r) => r.status !== 'published' && r.status !== 'denied',
          );
          if (open.length === 0 || (await checking) !== 'leader') {
            return new Map();
          }
          const read = await loadOptional(
            'bans and suspensions',
            async () => {
              const viewer = await viewerMeetupIds(deps, session.userId);
              const others = open.filter(
                (r) =>
                  !isOwnRequest(r, {
                    discordUserId: session.userId,
                    meetupIds: viewer.all,
                  }),
              );
              const linkFirst = (r: EventRequest) =>
                deps.viewerMeetupId !== undefined &&
                mayBeOwnRequest(r, { meetupId: viewer.linked });
              const asked = others.filter((r) => !linkFirst(r));
              const standings = await readStandings(deps, asked);
              return new Map<string, CardStanding>([
                ...others
                  .filter(linkFirst)
                  .map((r) => [r.id, 'link-first'] as const),
                ...asked.map((r, i) => [r.id, standings[i]] as const),
              ]);
            },
            STANDING_DEADLINE_MS,
          );
          return read.ok
            ? read.value
            : new Map(open.map((r) => [r.id, 'unavailable'] as const));
        };
        // Where the reason a publish failed could tell the viewer about
        // themselves: a request that is, or may be, their own, also when that
        // can't be read. For a Moderator too, who sees the same cards.
        const reasonHiddenOf = async (
          rows: EventRequest[],
        ): Promise<QueueView['reasonHidden']> => {
          const refused = rows.filter(
            (r) => r.failure === PUBLISH_FAILURES.notAHost,
          );
          if (refused.length === 0) {
            return new Set();
          }
          const viewer = await loadOptional(
            "the viewer's Meetup accounts",
            () => viewerMeetupIds(deps, session.userId),
            STANDING_DEADLINE_MS,
          );
          return new Set(
            refused
              .filter(
                (r) =>
                  !viewer.ok ||
                  isOwnRequest(r, {
                    discordUserId: session.userId,
                    meetupIds: viewer.value.all,
                  }) ||
                  mayBeOwnRequest(r, { meetupId: viewer.value.linked }),
              )
              .map((r) => r.id),
          );
        };
        // The new host marks: for a leader, on open requests of guest hosts.
        const newHostsFor = async (
          rows: EventRequest[],
        ): Promise<
          Pick<
            QueueView,
            'records' | 'names' | 'asOf' | 'feedback' | 'own' | 'linkFirst'
          >
        > => {
          const marked = rows.filter(canBeMarked);
          const none = {
            records: new Map<string, HostRecord | 'unavailable'>(),
            names: new Map<string, string>(),
            asOf: undefined,
            feedback: undefined,
          };
          if (
            !deps.newHosts ||
            marked.length === 0 ||
            (await checking) !== 'leader'
          ) {
            return none;
          }
          // Nothing about the viewer themselves is read.
          let viewer: ViewerMeetupIds;
          try {
            viewer = await viewerMeetupIds(deps, session.userId);
          } catch (error: unknown) {
            logger.warn(
              `Viewer Meetup id read failed: ${error instanceof Error ? error.name : 'Error'}`,
            );
            // Which request is theirs is not known: nothing is read at all.
            return {
              ...none,
              records: new Map(marked.map((r) => [r.id, 'unavailable'])),
            };
          }
          const isOwn = (r: EventRequest) =>
            isOwnRequest(r, {
              discordUserId: session.userId,
              meetupIds: viewer.all,
            });
          const own = new Set(rows.filter(isOwn).map((r) => r.id));
          const open = marked.filter((r) => !isOwn(r));
          const linkFirst = new Set(
            deps.feedback && deps.viewerMeetupId
              ? open
                  .filter((r) =>
                    mayBeOwnRequest(r, { meetupId: viewer.linked }),
                  )
                  .map((r) => r.id)
              : [],
          );
          // Leadership and the feature are both settled before this runs.
          const feedbackFor = async (
            ids: string[],
          ): Promise<QueueView['feedback']> => {
            if (!deps.feedback) {
              return undefined;
            }
            try {
              const asks =
                ids.length === 0
                  ? []
                  : await (await deps.feedback()).about(ids);
              const byPerson = new Map<string, FeedbackAsk[]>();
              asks.forEach((ask) => {
                byPerson.set(ask.aboutId, [
                  ...(byPerson.get(ask.aboutId) ?? []),
                  ask,
                ]);
              });
              return byPerson;
            } catch (error: unknown) {
              logger.warn(
                `Feedback read failed: ${error instanceof Error ? error.name : 'Error'}`,
              );
              return 'unavailable';
            }
          };
          const ids = [...new Set(open.map((r) => r.meetupMemberId))];
          const readable = [
            ...new Set(
              open
                .filter((r) => !linkFirst.has(r.id))
                .map((r) => r.meetupMemberId),
            ),
          ];
          if (open.length === 0) {
            return { ...none, own };
          }
          try {
            const found = await deps.newHosts(ids);
            return found === undefined
              ? { ...none, own }
              : {
                  own,
                  linkFirst,
                  feedback: await feedbackFor(readable),
                  records: new Map(
                    open.map((r) => [
                      r.id,
                      found.records.get(r.meetupMemberId) ?? 'unavailable',
                    ]),
                  ),
                  names: found.names,
                  asOf: found.asOf,
                };
          } catch (error: unknown) {
            logger.warn(
              `New hosts read failed: ${error instanceof Error ? error.name : 'Error'}`,
            );
            return {
              ...none,
              own,
              records: new Map(open.map((r) => [r.id, 'unavailable'])),
              linkFirst,
              feedback: await feedbackFor(readable),
            };
          }
        };
        // The checklists are a note on the cards: a failure hides them only.
        const checklistsOf = async (rows: EventRequest[]) => {
          if (!store.reviewChecklists) {
            return new Map<string, ChecklistKey[]>();
          }
          try {
            return await store.reviewChecklists(rows.map((r) => r.id));
          } catch (error: unknown) {
            logger.warn(
              `Review checklists read failed: ${error instanceof Error ? error.name : 'Error'}`,
            );
            return new Map<string, ChecklistKey[]>();
          }
        };
        if (status) {
          // Decided ones newest first; the rest oldest first, as the queue is worked.
          const listed = await store.listByStatus(
            [status],
            FILTERED_LIMIT,
            status === 'published' || status === 'denied' ? 'newest' : 'oldest',
          );
          const [checklists, hosts, newHosts, standings, reasonHidden] =
            await Promise.all([
              checklistsOf(listed.filter((r) => r.status !== 'pending')),
              hostedOf(listed),
              newHostsFor(listed),
              standingsOf(listed),
              reasonHiddenOf(listed),
            ]);
          return {
            kind: 'one',
            status,
            listed,
            checklists,
            ...hosts,
            ...newHosts,
            standings,
            reasonHidden,
            counts: await counting,
            stuck: await findingStuck,
          };
        }
        const [pending, attention, decided] = await Promise.all([
          store.listByStatus(['pending']),
          store.listByStatus(['failed', 'publishing']),
          store.listDecided(RECENT_DECIDED),
        ]);
        const [checklists, hosts, newHosts, standings, reasonHidden] =
          await Promise.all([
            checklistsOf([...attention, ...decided]),
            hostedOf([...pending, ...attention]),
            newHostsFor([...pending, ...attention]),
            standingsOf([...pending, ...attention]),
            reasonHiddenOf([...pending, ...attention, ...decided]),
          ]);
        return {
          kind: 'default',
          pending,
          attention,
          decided,
          checklists,
          ...hosts,
          ...newHosts,
          standings,
          reasonHidden,
          counts: await counting,
          stuck: attention.filter((r) => isStuck(r, deps.now())),
        };
      },
    );
    if (!loaded.ok) {
      return;
    }
    const leadership = await checking;
    dashboardPage(res, {
      title: 'Host requests',
      body: queueBody(
        loaded.value,
        leadership,
        session,
        deps.now(),
        req.query.result,
        session.userId,
      ),
      script: 'hostRequests',
    });
  }) as RequestHandler);

  router.post(DASHBOARD_PATHS.hostRequestAction, (async (req, res) => {
    const { id, action } = req.params;
    if (
      typeof id !== 'string' ||
      !REQUEST_ID.test(id) ||
      !(DECISION_ACTIONS as readonly string[]).includes(action)
    ) {
      notFound(res);
      return;
    }
    const { session } = dashboardLocals(res);
    const body = req.body as unknown;
    const versionText = field(body, 'version');
    if (versionText === undefined || !VERSION.test(versionText)) {
      back(res, 'invalid');
      return;
    }
    // The one decision path, shared with the Discord buttons: the live
    // Leadership check, the deny rules and the publish are all in there.
    const outcome = await decideRequest(
      {
        now: deps.now,
        isLeadership: deps.isLeadership,
        audit: deps.audit,
        store: deps.eventRequests,
        publishRequest: deps.publishRequest,
        findExistingEvent: deps.findExistingEvent,
        mirror: deps.mirrorRequest,
        refusals: refusalPosts,
        denyCheckDeadlineMs: deps.denyCheckDeadlineMs,
      },
      {
        id,
        version: Number(versionText),
        actor: session.userId,
        action: action as QueueAction,
        reason: field(body, 'reason'),
      },
    );
    if (outcome.code === 'stale') {
      stalePage(res);
      return;
    }
    back(res, outcome.code);
  }) as RequestHandler);

  /**
   * Leadership asks an event's other hosts how a new host did, or asks
   * again. The form names the event, the person it is about and, for one
   * row's button, who to ask; the event and its hosts come from the
   * hosting record, never the form.
   */
  router.post(DASHBOARD_PATHS.feedbackAsk, (async (req, res) => {
    const { session } = dashboardLocals(res);
    // Back to the page the button was on: a fixed value, never an address.
    const fromNewHosts = field(req.body as unknown, 'from') === 'new-hosts';
    const back = (to: Response, code: HostRequestResultCode) =>
      to.redirect(
        303,
        `${fromNewHosts ? dashboardPath(DASHBOARD_PATHS.newHosts) : queuePath()}?result=${code}`,
      );
    // The flag before the role: switched off, this is not found for
    // everyone, and nothing else is asked.
    if (deps.hostingPathOn && !(await deps.hostingPathOn())) {
      notFound(res);
      return;
    }
    // Live, and before any read: for anyone else nothing below is read.
    const leadership = await leadershipOf(deps.isLeadership, session.userId);
    if (leadership !== 'leader') {
      back(
        res,
        leadership === 'not-leader'
          ? 'not-leadership'
          : 'leadership-unavailable',
      );
      return;
    }
    if (!deps.newHosts || !deps.feedback) {
      notFound(res);
      return;
    }
    const body = req.body as unknown;
    const eventId = field(body, 'event') ?? '';
    const aboutId = field(body, 'about') ?? '';
    const askedId = field(body, 'asked');
    if (
      !EVENT_ID.test(eventId) ||
      !MEMBER_ID.test(aboutId) ||
      (askedId !== undefined && !MEMBER_ID.test(askedId))
    ) {
      back(res, 'invalid');
      return;
    }
    // Nobody asks about themselves. Before anything about them is read.
    try {
      const own = await viewerMeetupIds(deps, session.userId);
      // With no Meetup id of their own they cannot be told apart from the
      // person asked about: nobody is asked.
      if (deps.viewerMeetupId && own.linked === undefined) {
        back(res, 'feedback-unlinked');
        return;
      }
      if (own.all.has(aboutId)) {
        back(res, 'feedback-own');
        return;
      }
    } catch (error: unknown) {
      logger.warn(
        `Viewer Meetup id read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back(res, 'feedback-failed');
      return;
    }
    let found: NewHosts | undefined;
    try {
      found = await deps.newHosts([aboutId]);
    } catch (error: unknown) {
      logger.warn(
        `New hosts read failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back(res, 'feedback-failed');
      return;
    }
    if (found === undefined) {
      // The feature is off.
      notFound(res);
      return;
    }
    const record = found.records.get(aboutId);
    const event = record?.hosted.find((hosted) => hosted.eventId === eventId);
    const others = [...new Set(event?.hostIds ?? [])].filter(
      (id) => id !== aboutId,
    );
    if (
      record === undefined ||
      event === undefined ||
      others.length === 0 ||
      (askedId !== undefined && !others.includes(askedId))
    ) {
      back(res, 'invalid');
      return;
    }
    const now = deps.now();
    const recent =
      now.getTime() - new Date(event.dateTime).getTime() <
      ASK_WITHIN_DAYS * DAY_MS;
    try {
      const store = await deps.feedback();
      const existing = (await store.about([aboutId])).filter(
        (ask) => ask.eventId === eventId,
      );
      const outcomes = await Promise.all(
        (askedId === undefined ? others : [askedId]).map(async (id) => {
          const ask = existing.find((a) => a.askedId === id);
          if (ask !== undefined) {
            if (ask.answer !== null) {
              return 'answered' as const;
            }
            if (
              now.getTime() - ask.eventAt.getTime() >=
              ASK_AGAIN_UNTIL_DAYS * DAY_MS
            ) {
              return 'over' as const;
            }
            // Their message has not gone out: a second click, or an Ask
            // again on top of one. It does not use up an Ask again.
            return ask.toldAt === null
              ? ('pending' as const)
              : store.askAgain(ask.id, now);
          }
          // Someone new is asked only where the automatic ask would still
          // ask: about a New host, and an event under ASK_WITHIN_DAYS old.
          if (!record.newHost) {
            return 'not-new' as const;
          }
          if (!recent) {
            return 'too-old' as const;
          }
          await store.add([
            {
              eventId,
              eventTitle: event.title,
              eventAt: new Date(event.dateTime),
              aboutId,
              askedId: id,
              closesAt: new Date(now.getTime() + ASK_AGAIN_OPEN_DAYS * DAY_MS),
            },
          ]);
          return 'asked' as const;
        }),
      );
      // The best news first: one person asked is "asked".
      const order = [
        'asked',
        'pending',
        'too-soon',
        'limit',
        'not-new',
        'too-old',
        'over',
        'answered',
      ] as const;
      const outcome = order.find((code) => outcomes.includes(code));
      back(res, `feedback-${outcome ?? 'answered'}`);
    } catch (error: unknown) {
      logger.warn(
        `Feedback ask failed: ${error instanceof Error ? error.name : 'Error'}`,
      );
      back(res, 'feedback-failed');
    }
  }) as RequestHandler);
}
