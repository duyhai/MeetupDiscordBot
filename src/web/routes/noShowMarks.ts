/**
 * Leadership's answers about no-shows on the workspace page: the marks that
 * our site and Meetup do not agree on, forgiving a counted no-show from a
 * person's card, and the list of forgiven ones, where that is taken back.
 * With it the line a moderator sees instead, the lines on a card, and the
 * POSTs that save an answer. Only for a report that merged our own marks,
 * and only while the switch `no-shows-both-sources` is on
 * (src/lib/noShows/facts.ts).
 */
import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';
import { waitingDifferencesText } from '../../lib/reports/noShowSources.js';

import type {
  DecideMarkInput,
  ForgiveMarkInput,
  MarkAnswerCode,
} from '../../lib/noShows/decide.js';
import type { WaitingMarks } from '../../lib/noShows/facts.js';
import {
  LiveSide,
  MarkEntry,
  caseNow,
  isToDecide,
  markEntries,
  markEventIds,
} from '../../lib/noShows/marks.js';
import { MeetupSaid, SiteSays, recordAfter } from '../../lib/noShows/merge.js';
import {
  DASHBOARD_PATHS,
  monthPath,
} from '../../lib/reports/dashboardPaths.js';
import type { Period } from '../../lib/reports/period.js';
import type {
  NoShowCasePayload,
  NoShowPayload,
} from '../../lib/reports/types.js';
import type { ReadLimit } from '../../lib/repositories/dashboardPool.js';
import { suspensionNow } from '../../lib/noShows/suspension.js';
import {
  markRefusalEntry,
  postWithoutWaiting,
} from '../../lib/workspace/service.js';
import { withDeadline } from '../../util/deadline.js';
import { tz } from '../../util/timezone.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { SafeHtml, html, localUrl } from '../html.js';
import { eventLink, memberLink } from '../links.js';
import { sourceTags } from '../noShowSource.js';
import {
  dashboardPage,
  loadOptional,
  notFound,
  pacificDate,
  pacificDateTime,
  parseRowId,
  parseWorkspaceMonth,
} from '../pageKit.js';
import { PAGE_SIZE, pageNav, parsePage } from '../paging.js';
import { FixedWindowLimiter } from '../rateLimit.js';
import { StaffNameLookup, loadStaffNames, staffLink } from '../staffNames.js';
import { collapsible } from '../ui/collapsible.js';
import { confirmModal, modal } from '../ui/modal.js';
import type { DashboardPageDeps } from './dashboardPages.js';
import {
  LeadershipAnswer,
  WORKSPACE_REFUSAL_POST_WINDOW_MS,
  WORKSPACE_REQUEST_DEADLINE_MS,
  actedCardPage,
  leadershipOf,
} from './workspaceActions.js';

const logger = new Logger({ name: 'dashboard' });

/** Our marks and the staff's answers, behind the switch. Each may reject. */
export interface NoShowMarks {
  /** The switch: while it is off, none of this is there. */
  on(): Promise<boolean>;
  /** Undefined while the switch is off. */
  live(eventIds: string[]): Promise<LiveSide | undefined>;
  /** decideMark and forgiveMark. The route runs the live Leadership check first. */
  decide(input: DecideMarkInput): Promise<MarkAnswerCode>;
  forgive(input: ForgiveMarkInput): Promise<MarkAnswerCode>;
  /**
   * The Meetup member id a leader's Discord account is linked to; undefined
   * for none. Only to keep from them why they were forgiven themselves:
   * without it, or when it cannot be read, no reason is shown.
   */
  memberIdOf?(discordUserId: string): Promise<string | undefined>;
  /** For Home: how many wait. Undefined while the switch is off. */
  waiting(now: Date, limit?: ReadLimit): Promise<WaitingMarks | undefined>;
}

const SITE_WORDS: Record<SiteSays, string> = {
  matched: 'Here',
  here: 'Here',
  'not-sure': 'Here, not sure',
  'came-anyway': 'Came anyway',
  'no-show': 'No-show',
  forgiven: 'Forgiven',
  'late-drop': 'Dropped out late',
  unmarked: 'Not marked',
};
const MEETUP_WORDS: Record<MeetupSaid, string> = {
  'no-show': 'No-show',
  attended: 'Attended',
  yes: 'Going',
  excused: 'Excused',
  unmarked: 'Not marked',
};
const lower = (text: string) => `${text[0].toLowerCase()}${text.slice(1)}`;

const COUNT = 'Count as a no-show';
const WERE_THERE = 'They were there';
const CHANGED =
  'The mark on our site has changed since this report. The next report settles it.';
const UPDATES =
  'The rest of this page updates in about 15 minutes, or later if a report cannot be built right now.';

/** Every code a POST can send back in `?mark=`, with its fixed text. */
const MARK_MESSAGES = {
  saved: `Saved. ${UPDATES}`,
  // An answer given on a card, which says what comes of it itself.
  counted: 'Saved. It counts as a no-show.',
  'were-there': 'Saved. They were there, so it does not count.',
  forgiven: `Forgiven. It stays on record and does not count. ${UPDATES}`,
  'taken-back': `Taken back. This no-show is no longer forgiven. ${UPDATES}`,
  invalid:
    'That request could not be understood. Reload the page and try again.',
  'not-leadership':
    'Only the 1.5 Leadership Team can decide this. Nothing was changed.',
  'leadership-unavailable':
    'Discord could not be reached to check your role. Nothing was changed; try again in a minute.',
  error: 'That did not save. Please try again in a minute.',
} as const;
type MarkCode = keyof typeof MARK_MESSAGES;
const DONE: ReadonlySet<MarkCode> = new Set<MarkCode>([
  'saved',
  'counted',
  'were-there',
  'forgiven',
  'taken-back',
]);

const isMarkCode = (code: unknown): code is MarkCode =>
  typeof code === 'string' && Object.hasOwn(MARK_MESSAGES, code);

/** The address of a card with the word about an answer kept; it has a query already. */
export const withMark = (url: string, code: unknown): string => {
  return isMarkCode(code) ? url.replace('?', `?mark=${code}&`) : url;
};

/** Fixed text for a known code; anything else in the query renders nothing. */
export function markNotice(code: unknown): SafeHtml | '' {
  if (!isMarkCode(code)) {
    return '';
  }
  const text = MARK_MESSAGES[code];
  if (code === 'counted' || code === 'were-there') {
    return html`<p class="note info">
      ${text} To change that, <a href="#marks">see marks that differ</a>.
    </p>`;
  }
  return DONE.has(code)
    ? html`<p class="note info">${text}</p>`
    : html`<p class="note attn">${text}</p>`;
}

/** Where on the month page an answer was given, and where the reader comes back to. */
interface Place {
  /** The page of cards. */
  page: number;
  /** The page of marks that differ, and of forgiven no-shows. */
  marks: number;
  forgiven: number;
  /** The card it was given on; without one, the list. */
  row?: number;
}

function placeUrl(
  period: Period,
  at: Partial<Place>,
  hash: '#marks' | '#forgiven' | '#acted',
  mark?: MarkCode,
): string {
  const query = [
    mark ? `mark=${mark}` : '',
    at.page > 1 ? `page=${at.page}` : '',
    at.marks > 1 ? `marks=${at.marks}` : '',
    at.forgiven > 1 ? `forgiven=${at.forgiven}` : '',
    at.row ? `row=${at.row}` : '',
  ]
    .filter(Boolean)
    .join('&');
  return `${monthPath(DASHBOARD_PATHS.workspaceMonth, period)}${query ? `?${query}` : ''}${hash}`;
}

/** What the month page knows about its marks. */
export interface PageMarks {
  /** The sections or the line, for above To do; '' with nothing to say. */
  body: SafeHtml | '';
  /** The switch is on and the marks cannot be read: nobody knows what waits. */
  unreadable: boolean;
  /**
   * The no-shows a person's suspension waits for: it cannot be recorded
   * until leadership answers.
   */
  asked(memberId: string): MarkEntry[];
  /** The lines for one person's card; about the `asked` ones, the question. */
  cardLines(
    memberId: string,
    asked: readonly MarkEntry[],
    rowId: number,
  ): SafeHtml | '';
  /** The case without what stopped counting since the report. */
  caseNow(noShowCase: NoShowCasePayload): NoShowCasePayload;
  /** "Forgive a no-show" for one card; '' for anyone but leadership. */
  forgiveButton(noShowCase: NoShowCasePayload, rowId: number): SafeHtml | '';
}

export const NO_MARKS: PageMarks = {
  body: '',
  unreadable: false,
  asked: () => [],
  cardLines: () => '',
  caseNow: (noShowCase) => noShowCase,
  forgiveButton: () => '',
};

interface View {
  period: Period;
  csrf: string;
  place: Place;
  staffNames: Readonly<Record<string, string>>;
  /** Whether this leader may read why a host forgave this one. */
  mayReadWhy(e: MarkEntry): boolean;
  /** There are reasons, hidden: without a link the reader could be the person. */
  linkToRead: boolean;
}

function yesNo(yes: boolean): string {
  return yes ? 'yes' : 'no';
}

/** One answer's form fields: who and where, and what the reader sees now. */
const fieldsOf = (
  e: MarkEntry,
  answer: { name: 'counts' | 'forgive'; yes: boolean },
  { csrf, place }: Pick<View, 'csrf' | 'place'>,
): SafeHtml =>
  html`<input type="hidden" name="_csrf" value="${csrf}" />
    <input type="hidden" name="event" value="${e.event.id}" />
    <input type="hidden" name="member" value="${e.member.id}" />
    <input type="hidden" name="meetupSaid" value="${e.meetupSays}" />
    <input type="hidden" name="siteSaid" value="${e.siteNow}" />
    <input type="hidden" name="version" value="${e.version}" />
    ${
      answer.name === 'counts'
        ? html`<input
            type="hidden"
            name="counts"
            value="${yesNo(answer.yes)}"
          />`
        : html`<input
            type="hidden"
            name="forgive"
            value="${yesNo(answer.yes)}"
          />`
    }
    <input type="hidden" name="page" value="${place.page}" />
    <input type="hidden" name="marks" value="${place.marks}" />
    <input type="hidden" name="forgiven" value="${place.forgiven}" />
    ${
      place.row
        ? html`<input type="hidden" name="row" value="${place.row}" />`
        : ''
    }`;

const nameOf = (e: MarkEntry): string => String(e.member.name || 'this member');

/** Forgive or Take back: one press, and each undoes the other. */
const forgiveForm = (
  e: MarkEntry,
  yes: boolean,
  v: Pick<View, 'period' | 'csrf' | 'place'>,
): SafeHtml => {
  const label = yes ? 'Forgive' : 'Take back';
  const what = `${label}, ${nameOf(e)}, ${String(e.event.title)}`;
  return html`<form
    method="post"
    action="${localUrl(monthPath(DASHBOARD_PATHS.workspaceForgive, v.period))}"
  >
    ${fieldsOf(e, { name: 'forgive', yes }, v)}
    <button type="submit" class="ghost" aria-label="${what}">${label}</button>
  </form>`;
};

function badgeOf(e: MarkEntry): SafeHtml {
  if (e.changed && !e.undecided) {
    return html`<span class="badge neutral">Not settled</span>`;
  }
  switch (e.now) {
    case 'counted':
      return e.behind
        ? html`<span class="badge info">Will count</span>`
        : html`<span class="badge info">Counted</span>`;
    case 'were-there':
      return html`<span class="badge neutral">They were there</span>`;
    default:
      return html`<span class="badge neutral">Not counted yet</span>`;
  }
}

/** Count as a no-show, or They were there. `name`: what a button is about, for a screen reader. */
const bothAnswers = (
  e: MarkEntry,
  name: string,
  v: Pick<View, 'period' | 'csrf' | 'place'>,
): SafeHtml => {
  const button = (counts: boolean, label: string) =>
    html`<form
      method="post"
      action="${localUrl(monthPath(DASHBOARD_PATHS.workspaceMarks, v.period))}"
    >
      ${fieldsOf(e, { name: 'counts', yes: counts }, v)}
      <button type="submit" class="ghost" aria-label="${`${label}, ${name}`}">
        ${label}
      </button>
    </form>`;
  return html`<div class="actions">
    ${button(true, COUNT)} ${button(false, WERE_THERE)}
  </div>`;
};

function answerButtons(e: MarkEntry, v: View): SafeHtml {
  const action = localUrl(monthPath(DASHBOARD_PATHS.workspaceMarks, v.period));
  const name = nameOf(e);
  if (e.changed && !e.undecided) {
    return html`<p class="muted">${CHANGED}</p>`;
  }
  const both = bothAnswers(e, name, v);
  if (!e.decision) {
    return both;
  }
  const { counts, by, at, siteSaid } = e.decision;
  const decided = html`<p class="muted">
    Decided by ${staffLink(by, v.staffNames)}, ${pacificDateTime(at)}
  </p>`;
  if (e.again) {
    return html`${decided}
      <p class="note attn">
        A mark changed after this decision
        (${counts ? 'count it' : 'they were there'}). The decision stands until
        someone decides again.
      </p>
      ${both}`;
  }
  const corrected = recordAfter(e.decision) !== siteSaid;
  // A host who marked it again since had the last word on our record.
  const undone =
    corrected && !e.decision.beforeMark
      ? ' and our check-in record goes back to what it was'
      : '';
  return html`${decided}
    ${
      corrected
        ? html`<p class="muted">
            Our check-in record was corrected from
            ${lower(SITE_WORDS[siteSaid])} to no-show.
          </p>`
        : ''
    }
    <div class="actions">
      ${confirmModal({
        trigger: { label: 'Change', tone: 'ghost', name: `Change, ${name}` },
        title: 'Change this decision?',
        tip: counts
          ? `The decision now is to count it. If you change it, it no longer counts${undone}.`
          : 'The decision now is that they were there. If you change it, it counts as a no-show and our check-in record says so too.',
        action,
        fields: fieldsOf(e, { name: 'counts', yes: !counts }, v),
        confirmLabel: counts ? WERE_THERE : COUNT,
        tone: 'primary',
      })}
    </div>`;
}

const entryCard = (e: MarkEntry, v: View): SafeHtml =>
  html`<div class="card ws-card">
    <h2>${memberLink(e.member)} ${badgeOf(e)}</h2>
    <p>
      ${eventLink(e.event)}
      <span class="muted">${pacificDate(e.event.dateTime)}</span>
    </p>
    <p>
      Our site: <strong>${SITE_WORDS[e.siteSays]}</strong> · Meetup:
      <strong>${MEETUP_WORDS[e.meetupSays]}</strong>
    </p>
    ${answerButtons(e, v)}
  </div>`;

/** Who forgave it and, where that is known, when. */
function forgivenWords(e: MarkEntry, v: View): SafeHtml {
  if (e.forgivenBy === 'meetup') {
    return html`excused on Meetup`;
  }
  // A host is named by a Meetup id, which is not a staff name.
  const on = e.forgiveness?.forgiven
    ? html`, ${pacificDate(e.forgiveness.at.toISOString())}`
    : '';
  return e.forgivenBy === 'leadership'
    ? html`forgiven by ${staffLink(e.forgiveness.by, v.staffNames)}${on}`
    : html`forgiven by the host${on}`;
}

/** One page of a list, and the links to the others. */
function paged(
  entries: MarkEntry[],
  list: { param: 'marks' | 'forgiven'; label: string },
  v: View,
): { shown: MarkEntry[]; nav: SafeHtml | '' } {
  const page = v.place[list.param];
  const start = (page - 1) * PAGE_SIZE;
  const other = list.param === 'marks' ? 'forgiven' : 'marks';
  const keep = (name: 'page' | 'marks' | 'forgiven') => ({
    [name]: v.place[name] > 1 ? String(v.place[name]) : undefined,
  });
  return {
    shown: entries.slice(start, start + PAGE_SIZE),
    nav:
      entries.length > PAGE_SIZE
        ? pageNav(
            monthPath(DASHBOARD_PATHS.workspaceMonth, v.period),
            page,
            start + PAGE_SIZE < entries.length,
            { ...keep('page'), ...keep(other) },
            { ...list, hash: `#${list.param}` },
          )
        : '',
  };
}

/** Why the host forgave it: on this list for leadership, and nowhere else on the staff pages. */
function whyLine(e: MarkEntry, v: View): SafeHtml | '' {
  return e.forgivenBy === 'host' && e.forgiveness?.reason && v.mayReadWhy(e)
    ? html`<p class="mark-why">Reason: <bdi>${e.forgiveness.reason}</bdi></p>`
    : '';
}

/** The forgiven no-shows, folded: nothing to do, unless leadership takes one back. */
function forgivenSection(
  entries: MarkEntry[],
  open: boolean,
  notice: SafeHtml | '',
  v: View,
): SafeHtml {
  const { shown, nav } = paged(
    entries,
    { param: 'forgiven', label: 'Pages of forgiven no-shows' },
    v,
  );
  return collapsible({
    summary: 'Forgiven',
    meta: entries.length > 0 ? `${entries.length}, not counted` : 'none',
    open: open || notice !== '',
    body: html`${notice}
      ${
        entries.length > 0
          ? html`<p>These no-shows stay on record and do not count.</p>`
          : html`<p class="muted">Nobody is forgiven this month.</p>`
      }
      ${
        v.linkToRead
          ? html`<p class="muted">
              Link your Meetup account to see the reasons.
            </p>`
          : ''
      }
      <ul class="mark-list">
        ${shown.map(
          (e) =>
            html`<li>
              ${memberLink(e.member)} · ${eventLink(e.event)}
              <span class="muted"
                >${pacificDate(e.event.dateTime)} · ${forgivenWords(e, v)}</span
              >
              ${whyLine(e, v)}
              ${e.forgivenBy === 'meetup' ? '' : forgiveForm(e, false, v)}
            </li>`,
        )}
      </ul>
      ${nav}`,
  });
}

function differsSection(
  entries: MarkEntry[],
  notice: SafeHtml | '',
  v: View,
): SafeHtml {
  const waiting = entries.filter(isToDecide).length;
  const decided = entries.filter((e) => e.decision).length;
  let meta = 'nothing to decide';
  if (waiting > 0) {
    meta = `${waiting} to decide`;
  } else if (decided > 0) {
    meta = `${decided} decided`;
  }
  const { shown, nav } = paged(
    entries,
    { param: 'marks', label: 'Pages of marks' },
    v,
  );
  return collapsible({
    summary: 'Marks that differ',
    meta,
    open: entries.length > 0 || notice !== '',
    body: html`${
      entries.length > 0
        ? html`<p>
              Our site and Meetup say different things about these people. Each
              one counts as a no-show unless someone on the Leadership Team
              decides they were
              there.${
                entries.some((e) => e.now === 'waiting')
                  ? ' A late drop-out is the other way round: it is not counted until they decide.'
                  : ''
              }
              Nothing is changed on Meetup.
            </p>
            <p class="muted">
              "${COUNT}" also corrects our own check-in record. A mark on Meetup
              can only be changed on Meetup.
            </p>`
        : html`<p class="muted">No marks differ this month.</p>`
    }
    ${notice} ${shown.map((e) => entryCard(e, v))} ${nav}`,
  });
}

/** 'Sample Board Games, Sep 13' */
const eventDay = (e: MarkEntry): SafeHtml =>
  html`${eventLink(e.event)}, ${tz(dayjs(e.event.dateTime)).format('MMM D')}`;
const bothSay = (e: MarkEntry): string =>
  `Our site says ${lower(SITE_WORDS[e.siteSays])}, Meetup says ${lower(MEETUP_WORDS[e.meetupSays])}.`;

/**
 * What a suspension waits for, asked on its card. With `v`, leadership
 * answers there; anyone else reads who does.
 */
function askedLines(
  asked: readonly MarkEntry[],
  v: Pick<View, 'period' | 'csrf' | 'place'> | undefined,
): SafeHtml | '' {
  if (asked.length === 0) {
    return '';
  }
  const until = v ? 'until you answer' : 'until the Leadership Team answers';
  const question = (e: MarkEntry) =>
    html`Was ${nameOf(e)} at ${eventDay(e)}? ${bothSay(e)}`;
  const answers = (e: MarkEntry) => {
    return v ? bothAnswers(e, `${nameOf(e)}, ${String(e.event.title)}`, v) : '';
  };
  const [first] = asked;
  return asked.length === 1
    ? html`<div class="note attn mark-ask">
        <p>
          ${question(first)} It counts as a no-show for now, and they can't be
          suspended ${until}.
        </p>
        ${answers(first)}
      </div>`
    : html`<div class="note attn mark-ask">
        <p>
          ${asked.length} no-shows need an answer. They count for now, and
          ${nameOf(first)} can't be suspended ${until}.
        </p>
        ${asked.map((e) => {
          return html`<p>${question(e)}</p>
            ${answers(e)}`;
        })}
      </div>`;
}

/** What one person's card says about their marks. `href`: leadership's way to a list. */
function cardLines(
  mine: MarkEntry[],
  href: ((e: MarkEntry) => string) | undefined,
): SafeHtml | '' {
  const open = mine.filter((e) => e.undecided && e.now === 'counted');
  const differ = [
    {
      list: open.filter((e) => !e.behind),
      one: 'counts',
      more: 'count',
    },
    // The card's number is the report's, and does not have these.
    {
      list: open.filter((e) => e.behind),
      one: 'will count when the report is built again,',
      more: 'will count when the report is built again,',
    },
  ];
  const waiting = mine.filter((e) => e.now === 'waiting');
  const forgiven = mine.filter((e) => e.now === 'forgiven');
  // A forgiven one has its line, and is out of the numbers here already.
  const pending = mine.filter(
    (e) =>
      e.behind &&
      !e.changed &&
      e.now !== 'forgiven' &&
      !(e.now === 'waiting' && e.inReport === 'counted'),
  );
  const changed = mine.filter(
    (e) => e.changed && !e.undecided && e.now !== 'forgiven',
  );
  const end = (list: MarkEntry[], otherwise: string) => {
    return href
      ? html`<a href="${localUrl(href(list[0]))}">See marks that differ</a>`
      : otherwise;
  };
  const canClear = 'The Leadership Team can decide they were there.';
  const deciding = 'The Leadership Team is deciding.';
  return html`${
    forgiven.length > 0
      ? html`<p class="muted">
          Forgiven, not counted:
          ${forgiven.map(
            (e, i) =>
              html`${i > 0 ? ', ' : ''}${eventLink(e.event)}
              ${pacificDate(e.event.dateTime)}`,
          )}${
            href
              ? html` ·
                  <a href="${localUrl(href(forgiven[0]))}">See forgiven</a>`
              : ''
          }
        </p>`
      : ''
  }${differ.map(({ list, one, more }) => {
    if (list.length === 0) {
      return '';
    }
    return list.length === 1
      ? html`<p class="note attn">
          1 no-show ${one} though our site and Meetup differ:
          ${eventDay(list[0])}. ${bothSay(list[0])} ${end(list, canClear)}
        </p>`
      : html`<div class="note attn">
          ${list.length} no-shows ${more} though our site and Meetup differ:
          <ul>
            ${list.map((e) => html`<li>${eventDay(e)}. ${bothSay(e)}</li>`)}
          </ul>
          ${end(list, canClear)}
        </div>`;
  })}${
    waiting.length === 1
      ? html`<p class="note attn">
          1 more is not counted yet: ${eventDay(waiting[0])}.
          ${bothSay(waiting[0])} ${end(waiting, deciding)}
        </p>`
      : ''
  }${
    waiting.length > 1
      ? html`<div class="note attn">
          ${waiting.length} more are not counted yet:
          <ul>
            ${waiting.map((e) => html`<li>${eventDay(e)}. ${bothSay(e)}</li>`)}
          </ul>
          ${end(waiting, deciding)}
        </div>`
      : ''
  }${pending.map(
    (e) =>
      html`<p class="note info">
        An answer about ${eventDay(e)} is not in the report yet. It updates in
        about 15 minutes, or later if a report cannot be built right now.
      </p>`,
  )}${changed.map(
    (e) =>
      html`<p class="note info">
        The mark for ${eventDay(e)} on our site has changed since this report.
        The next report settles it.
      </p>`,
  )}`;
}

/** The pop-up behind "Forgive a no-show": every no-show the card counts now. */
function forgiveButton(
  noShowCase: NoShowCasePayload,
  mine: MarkEntry[],
  v: Pick<View, 'period' | 'csrf' | 'place'>,
): SafeHtml | '' {
  const counted = noShowCase.counted.flatMap(({ source, ...event }) => {
    const entry = mine.find((e) => e.event.id === event.id);
    return entry?.now === 'counted' ? [{ entry, source }] : [];
  });
  if (counted.length === 0) {
    return '';
  }
  const name = String(noShowCase.member.name || 'this member');
  const n = noShowCase.counted.length;
  return modal({
    trigger: { label: 'Forgive a no-show', tone: 'ghost' },
    title: 'Forgive a no-show',
    body: html`<p>
        ${name} has ${n} counted ${n === 1 ? 'no-show' : 'no-shows'}. A forgiven
        one stays on record and no longer counts. Nothing changes on Meetup.
      </p>
      <ul class="mark-list">
        ${counted.map(
          ({ entry, source }) =>
            html`<li>
              ${eventLink(entry.event)}
              <span class="muted">${pacificDate(entry.event.dateTime)}</span
              >${sourceTags(source)} ${forgiveForm(entry, true, v)}
            </li>`,
        )}
      </ul>`,
  });
}

/** The line a moderator sees in place of the list: how many, and nobody's name. */
function moderatorLine(entries: MarkEntry[]): SafeHtml | '' {
  // The slash commands' own words, which keep late drop-outs apart.
  const text = waitingDifferencesText(
    entries
      .filter((e) => e.undecided)
      .map(({ event, siteSays }) => ({ event, siteSays })),
    entries.map(({ event }) => event.id),
  );
  return text === ''
    ? ''
    : html`${text.split('\n').map((line) => html`<p class="note info">${line}</p>`)}`;
}

const at = (body: SafeHtml): SafeHtml => html`<div id="marks">${body}</div>`;

/**
 * Everything the month page shows about its marks. Nothing (and none of our
 * tables read) for a report built from Meetup alone or with the switch off.
 * The lists are for leadership, asked of Discord on every load: the page's
 * 60-second answer is not enough for names moderators do not see. Never
 * rejects: a read that fails says so.
 */
export async function loadPageMarks(
  deps: Pick<DashboardPageDeps, 'noShowMarks' | 'isLeadership'> & {
    staffNames?: StaffNameLookup;
  },
  input: {
    payload: NoShowPayload | undefined;
    period: Period;
    userId: string;
    csrf: string;
    page: number;
    query: Record<string, unknown>;
  },
): Promise<PageMarks> {
  const { payload, period, csrf, page } = input;
  const { noShowMarks } = deps;
  if (!noShowMarks || !payload?.siteRead) {
    return NO_MARKS;
  }
  // On a card, the card has the notice.
  const notice =
    parseRowId(input.query.row) === undefined
      ? markNotice(input.query.mark)
      : '';
  const [loaded, answer] = await Promise.all([
    loadOptional('no-show marks', () =>
      noShowMarks.live(markEventIds(payload)),
    ),
    leadershipOf(deps.isLeadership, input.userId),
  ]);
  if (!loaded.ok) {
    return {
      ...NO_MARKS,
      unreadable: true,
      body: at(
        html`${notice}
          <p class="note attn">
            Marks that differ between our site and Meetup, and forgiven
            no-shows, can't be read right now. The numbers below may be old.
            Reload in a minute.
          </p>`,
      ),
    };
  }
  if (loaded.value === undefined) {
    return NO_MARKS;
  }
  const all = markEntries(payload, loaded.value);
  const differs = all.filter((e) => e.differs && e.now !== 'forgiven');
  // The ones that waited when the report was built come first, so an answer
  // does not move an entry while someone works through the list.
  const isWaited = (e: MarkEntry) => e.wasUndecided;
  const lists = {
    marks: [
      ...differs.filter(isWaited),
      ...differs.filter((e) => !isWaited(e)),
    ],
    forgiven: all.filter((e) => e.now === 'forgiven'),
  };
  const leader = answer === 'leader';
  const mine = (memberId: string) =>
    all.filter((e) => e.member.id === memberId);
  /** The list one is on, at its page. */
  const listOf = (e: MarkEntry) => {
    const name = e.now === 'forgiven' ? 'forgiven' : 'marks';
    const at = Math.floor(lists[name].indexOf(e) / PAGE_SIZE) + 1;
    return placeUrl(period, { page, [name]: at }, `#${name}`);
  };
  /** An answer given on a card comes back to it. */
  const onCard = (row: number) => ({
    period,
    csrf,
    place: { page, marks: 1, forgiven: 1, row },
  });
  return {
    body: await pageBody(deps, answer, lists, notice, input),
    unreadable: false,
    asked: (memberId) => suspensionNow(payload, memberId, all).asked,
    cardLines: (memberId, asked, row) =>
      html`${askedLines(asked, leader ? onCard(row) : undefined)}${cardLines(
        mine(memberId).filter((e) => !asked.includes(e)),
        leader ? listOf : undefined,
      )}`,
    caseNow: (noShowCase) =>
      caseNow(noShowCase, all, payload.siteRead.eventIds),
    forgiveButton: (noShowCase, row) => {
      return leader
        ? forgiveButton(noShowCase, mine(noShowCase.member.id), onCard(row))
        : '';
    },
  };
}

async function pageBody(
  deps: Pick<DashboardPageDeps, 'noShowMarks'> & {
    staffNames?: StaffNameLookup;
  },
  answer: LeadershipAnswer,
  lists: Record<'marks' | 'forgiven', MarkEntry[]>,
  notice: SafeHtml | '',
  input: Parameters<typeof loadPageMarks>[1],
): Promise<SafeHtml | ''> {
  if (answer !== 'leader') {
    const line = moderatorLine(lists.marks);
    const why =
      answer === 'unreachable' && lists.marks.length + lists.forgiven.length > 0
        ? html`<p class="note attn">
            Discord could not be reached to check your role, so the marks that
            differ and the forgiven no-shows are hidden. Reload in a minute.
          </p>`
        : '';
    return notice || line || why ? at(html`${notice}${why}${line}`) : '';
  }
  if (lists.marks.length + lists.forgiven.length === 0 && notice === '') {
    return '';
  }
  const pageIn = (name: 'marks' | 'forgiven') =>
    Math.min(
      parsePage(input.query[name]),
      Math.max(1, Math.ceil(lists[name].length / PAGE_SIZE)),
    );
  const place = {
    page: input.page,
    marks: pageIn('marks'),
    forgiven: pageIn('forgiven'),
  };
  const shownBy = (name: 'marks' | 'forgiven') =>
    lists[name]
      .slice((place[name] - 1) * PAGE_SIZE, place[name] * PAGE_SIZE)
      .map((e) => (name === 'marks' ? e.decision : e.forgiveness)?.by);
  const reader = deps.noShowMarks;
  const self =
    reader?.memberIdOf && lists.forgiven.some((e) => e.forgiveness?.reason)
      ? await loadOptional('the reader', async () =>
          reader.memberIdOf?.(input.userId),
        )
      : undefined;
  const v: View = {
    period: input.period,
    csrf: input.csrf,
    place,
    mayReadWhy: (e) =>
      self?.ok === true &&
      self.value !== undefined &&
      self.value !== e.member.id,
    linkToRead: self?.ok === true && self.value === undefined,
    staffNames: await loadStaffNames(deps.staffNames, [
      ...shownBy('marks'),
      ...shownBy('forgiven'),
    ]),
  };
  // An answer about forgiving is told where it was given.
  const isForgiving =
    input.query.mark === 'taken-back' || input.query.forgiven !== undefined;
  const [aboutMarks, aboutForgiven]: (SafeHtml | '')[] = isForgiving
    ? ['', notice]
    : [notice, ''];
  return html`${at(
      lists.marks.length > 0 || aboutMarks !== ''
        ? differsSection(lists.marks, aboutMarks, v)
        : html``,
    )}
    <div id="forgiven">
      ${
        lists.forgiven.length > 0 || aboutForgiven !== ''
          ? forgivenSection(lists.forgiven, isForgiving, aboutForgiven, v)
          : ''
      }
    </div>`;
}

const ID = /^[1-9][0-9]{0,19}$/;
const VERSION = /^[0-9]{1,15}$/;

type Answer = Pick<
  ForgiveMarkInput,
  'eventId' | 'memberId' | 'siteSaid' | 'version'
> & { yes: boolean; meetupSaid: string };

/** The form's answer, or undefined when it is not one this page sends. */
function parseAnswer(
  body: Record<string, unknown> | undefined,
  name: 'counts' | 'forgive',
): Answer | undefined {
  const text = (field: string) => {
    const value = body?.[field];
    return typeof value === 'string' ? value : '';
  };
  const eventId = text('event');
  const memberId = text('member');
  const answer = text(name);
  const version = text('version');
  if (
    !ID.test(eventId) ||
    !ID.test(memberId) ||
    !VERSION.test(version) ||
    (answer !== 'yes' && answer !== 'no')
  ) {
    return undefined;
  }
  return {
    eventId,
    memberId,
    yes: answer === 'yes',
    // Only ever compared with what is stored.
    meetupSaid: text('meetupSaid'),
    siteSaid: text('siteSaid'),
    version: Number(version),
  };
}

function outOfDate(res: Response, back: string): void {
  dashboardPage(res, {
    title: 'Page out of date',
    status: 409,
    body: html`<div class="card">
      <h1>This page was out of date</h1>
      <p>
        Nothing was saved. A mark or an answer changed after you opened it. Look
        at it again, then decide.
      </p>
      <p>
        <a href="${localUrl(back)}">Back to the workspace</a>
      </p>
    </div>`,
  });
}

/**
 * POST /dashboard/no-shows/:period/marks (leadership's answer about marks
 * that differ) and /forgive (forgiving a no-show, or taking that back).
 * CSRF, Origin and the rate limit are the router's guard. The role is asked
 * of Discord live on every request; a refusal is logged (at most once a
 * minute per person) without saying whose mark it was, since moderators
 * read that log. An answer is kept in its own log, not posted.
 */
export function registerNoShowMarkRoutes(
  router: express.Router,
  deps: Pick<
    DashboardPageDeps,
    'now' | 'noShowMarks' | 'isLeadership' | 'workspaceActions' | 'workspace'
  >,
): void {
  const refusalPosts = new FixedWindowLimiter(
    1,
    WORKSPACE_REFUSAL_POST_WINDOW_MS,
    () => deps.now().getTime(),
  );
  /** Everything both answers share; `save` is what is different. */
  const handler =
    (
      field: 'counts' | 'forgive',
      save: (
        marks: NoShowMarks,
        answer: Answer,
        who: Pick<ForgiveMarkInput, 'period' | 'by' | 'leadershipConfirmed'>,
      ) => Promise<MarkAnswerCode>,
      saved: (yes: boolean, isOnCard: boolean) => MarkCode,
    ): RequestHandler =>
    async (req, res) => {
      const period = parseWorkspaceMonth(req.params.period, deps.now());
      const marks = deps.noShowMarks;
      if (period === undefined || !marks) {
        notFound(res);
        return;
      }
      const body = req.body as Record<string, unknown> | undefined;
      const row = parseRowId(body?.row);
      const answer = parseAnswer(body, field);
      /** Back to the card or the list it was sent from. */
      const back = async (mark?: MarkCode): Promise<string> => {
        const place = {
          page: parsePage(body?.page),
          marks: parsePage(body?.marks),
          forgiven: parsePage(body?.forgiven),
        };
        if (row !== undefined) {
          const page = await actedCardPage(deps.workspace, period, row);
          return placeUrl(
            period,
            { page: typeof page === 'number' ? page : place.page, row },
            '#acted',
            mark,
          );
        }
        return placeUrl(
          period,
          place,
          field === 'counts' ? '#marks' : '#forgiven',
          mark,
        );
      };
      const { session } = dashboardLocals(res);
      try {
        if (
          !(await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, () => marks.on()))
        ) {
          notFound(res);
          return;
        }
        const role = await leadershipOf(deps.isLeadership, session.userId);
        if (role !== 'leader') {
          const isRefused = role === 'not-leader';
          if (refusalPosts.take(session.userId)) {
            postWithoutWaiting(
              deps.workspaceActions,
              markRefusalEntry(
                period,
                session.userId,
                isRefused ? 'not-leadership' : 'discord-unreachable',
              ),
            );
          }
          res.redirect(
            303,
            await back(isRefused ? 'not-leadership' : 'leadership-unavailable'),
          );
          return;
        }
        if (answer === undefined) {
          res.redirect(303, await back('invalid'));
          return;
        }
        const code = await withDeadline(WORKSPACE_REQUEST_DEADLINE_MS, () =>
          save(marks, answer, {
            period,
            // Always the session's user, never a form field.
            by: session.userId,
            leadershipConfirmed: true,
          }),
        );
        if (code === 'off') {
          notFound(res);
        } else if (code === 'stale') {
          outOfDate(res, await back());
        } else {
          res.redirect(
            303,
            await back(
              code === 'saved' ? saved(answer.yes, row !== undefined) : code,
            ),
          );
        }
      } catch (error: unknown) {
        logger.warn(
          `Dashboard no-show answer failed: ${error instanceof Error ? error.name : 'Error'}`,
        );
        res.redirect(303, await back('error'));
      }
    };
  router.post(
    DASHBOARD_PATHS.workspaceMarks,
    handler(
      'counts',
      (marks, { yes, ...answer }, who) =>
        marks.decide({ ...answer, ...who, counts: yes }),
      (yes, isOnCard) => {
        if (!isOnCard) {
          return 'saved';
        }
        return yes ? 'counted' : 'were-there';
      },
    ),
  );
  router.post(
    DASHBOARD_PATHS.workspaceForgive,
    handler(
      'forgive',
      (marks, { yes, meetupSaid: _meetupSaid, ...answer }, who) =>
        marks.forgive({ ...answer, ...who, forgiven: yes }),
      (yes) => {
        return yes ? 'forgiven' : 'taken-back';
      },
    ),
  );
}
