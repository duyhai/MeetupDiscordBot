import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';
import { dumpling } from '../ui/dumpling.js';

import type { FeatureService } from '../../lib/features/service.js';
import {
  EVENTS_NEEDED,
  FeedbackStep,
  canRequestOwnEvent,
  PATH_STEPS,
  PathStep,
  pathProgress,
} from '../../lib/hostingPath/progress.js';
import {
  GUIDE_SECTIONS,
  QUIZ_QUESTIONS,
  QUIZ_VERSION,
  QuizQuestion,
  TextLink,
  chosenAnswer,
  gradeQuiz,
} from '../../lib/hostingPath/quiz.js';
import {
  READ_DEADLINE_MS,
  readOrUndefined,
} from '../../lib/hostingPath/readOrUndefined.js';
import type { PostgresHostingPathRepository } from '../../lib/repositories/postgresHostingPathRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { tz } from '../../util/timezone.js';
import {
  SafeHtml,
  SafeUrl,
  html,
  localUrl,
  memberText,
  quizAnchor,
  quizRadio,
  quizTarget,
  safeHref,
  staticRaw,
} from '../html.js';
import { dateLabel, hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE, HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

export const PATH_PAGE = `${HOST_BASE}/path`;
export const GUIDE_PAGE = `${PATH_PAGE}/guide`;
const QUIZ_PAGE = `${PATH_PAGE}/quiz`;
const RESULTS_PAGE = `${QUIZ_PAGE}/results`;
export const COHOST_PAGE = `${PATH_PAGE}/cohost`;
const CREATE_PAGE = `${HOST_BASE}/create`;

/** An upcoming event someone co-hosts, with the link to their request. */
export interface CohostedEvent {
  title: string;
  dateTime: string;
  href: SafeUrl;
}

export interface FeedbackState {
  step: FeedbackStep;
  /** While waiting: the event the host was asked about. */
  eventTitle?: string;
}

/** A note a host left for the person they co-hosted with. */
export interface PathNote {
  eventTitle: string;
  eventAt: Date;
  /** The host's name; undefined when it is not on record. */
  from: string | undefined;
  text: string;
}

/** The store's notes as the page shows them, with each host's name where known. */
export function pathNotes(
  notes: {
    eventTitle: string;
    eventAt: Date;
    askedId: string;
    sharedNote: string;
  }[],
  names: Map<string, string> | undefined,
): PathNote[] {
  return notes.map((note) => ({
    eventTitle: note.eventTitle,
    eventAt: note.eventAt,
    from: names?.get(note.askedId),
    text: note.sharedNote,
  }));
}

export interface PathPageDeps {
  features: FeatureService;
  /** Rejects when the count cannot be read; never 0 instead. */
  attended: (meetupMemberId: string) => Promise<number>;
  /** Rejects when Postgres cannot answer. */
  quiz: () => Promise<
    Pick<PostgresHostingPathRepository, 'hasPassed' | 'recordPass'>
  >;
  /** How many events are open to co-hosts. Rejects when that cannot be read. */
  openEvents: () => Promise<number>;
  /** Upcoming events they are accepted for as a co-host. Rejects when that cannot be read. */
  cohosting: (meetupMemberId: string) => Promise<CohostedEvent[]>;
  /**
   * Where the feedback step is for them, with the event a host is still
   * asked about. Never which answer. Rejects when it cannot be read.
   */
  feedback: (meetupMemberId: string) => Promise<FeedbackState>;
  /** Notes hosts left for them, newest first. Rejects when they cannot be read. */
  notes: (meetupMemberId: string) => Promise<PathNote[]>;
  /** Tests only. */
  deadlineMs?: number;
}

/** Where someone is; undefined is "could not be read", never 0 or "not passed". */
interface PathStatus {
  attended: number | undefined;
  quizPassed: boolean | undefined;
  /** undefined: could not be read; never "nobody was asked". */
  feedback: FeedbackState | undefined;
  isHost: boolean;
  isLeader: boolean;
}

export const EVENTS_UNAVAILABLE =
  "We can't check your events right now. Try again in a few minutes.";
export const QUIZ_UNAVAILABLE =
  "We can't check your quiz result right now. Try again in a few minutes.";

const orUndefined = <T>(
  deps: Pick<PathPageDeps, 'deadlineMs'>,
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> => readOrUndefined(what, fn, deps.deadlineMs);

const isLeader = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

/** Undefined is "could not be read", as in PathStatus. */
const quizPassedBy = async (
  deps: Pick<PathPageDeps, 'quiz' | 'deadlineMs'>,
  session: HostSession,
) =>
  orUndefined(deps, 'quiz', async () =>
    (await deps.quiz()).hasPassed(session.userId),
  );

async function statusOf(
  deps: PathPageDeps,
  session: HostSession,
): Promise<PathStatus> {
  const [attended, quizPassed, feedback] = await Promise.all([
    orUndefined(deps, 'attendance', async () => deps.attended(session.userId)),
    quizPassedBy(deps, session),
    orUndefined(deps, 'feedback step', async () =>
      deps.feedback(session.userId),
    ),
  ]);
  return {
    attended,
    quizPassed,
    feedback,
    isHost: session.role === 'host',
    isLeader: isLeader(session),
  };
}

/** What a first-timer's own event request needs read: the flag and steps 1 to 3. */
export type FirstRequestDeps = Pick<
  PathPageDeps,
  'features' | 'attended' | 'quiz' | 'feedback' | 'deadlineMs'
>;

/**
 * Whether someone who is not a host yet may open the event request page.
 * off: the hosting path is not on for them. closed: a step that could be
 * read is not done. unavailable: nothing read says no, and a step could
 * not be read (failed or too slow), so nobody can say yes. open: all three
 * read, all done. Read on every request; nothing is kept. Never rejects.
 */
export async function firstRequestAccess(
  deps: FirstRequestDeps,
  session: HostSession,
): Promise<'off' | 'closed' | 'unavailable' | 'open'> {
  // Never rejects: a flag that cannot be read hides the feature.
  const on = await deps.features.enabled('hosting-path', {
    meetupMemberId: session.userId,
    leadership: isLeader(session),
  });
  if (!on) {
    return 'off';
  }
  const [attended, quizPassed, feedback] = await Promise.all([
    orUndefined(deps, 'attendance', async () => deps.attended(session.userId)),
    quizPassedBy(deps, session),
    orUndefined(deps, 'feedback step', async () =>
      deps.feedback(session.userId),
    ),
  ]);
  if (
    (attended !== undefined && attended < EVENTS_NEEDED) ||
    quizPassed === false ||
    feedback?.step === 'none'
  ) {
    return 'closed';
  }
  if (
    attended === undefined ||
    quizPassed === undefined ||
    feedback === undefined
  ) {
    return 'unavailable';
  }
  return canRequestOwnEvent({ attended, quizPassed, feedback: feedback.step })
    ? 'open'
    : 'closed';
}

/**
 * They may ask for their own event: a host, or steps 1 to 3 done. A step
 * that could not be read is not done here: no link is shown on a guess.
 */
function mayRequest(status: PathStatus): boolean {
  return (
    status.isHost ||
    (status.attended !== undefined &&
      status.quizPassed !== undefined &&
      status.feedback !== undefined &&
      canRequestOwnEvent({
        attended: status.attended,
        quizPassed: status.quizPassed,
        feedback: status.feedback.step,
      }))
  );
}

/** The step to mark; undefined when a failed read leaves it unknown. */
function currentStep(status: PathStatus): PathStep | undefined {
  const { attended, quizPassed, isHost } = status;
  // Unread: the rest stays as it is without the step.
  const feedback = status.feedback?.step ?? 'none';
  // A host, or all of steps 1 to 3: on to the feedback step or their own
  // event. A host asked about someone who still owes step 1 or 2 does not
  // skip it: the form would refuse them, so that step is the one to do.
  if (isHost || (feedback !== 'none' && mayRequest(status))) {
    return pathProgress({ attended: 0, quizPassed: false, isHost, feedback })
      .current;
  }
  if (attended === undefined) {
    return undefined;
  }
  const { current } = pathProgress({
    attended,
    quizPassed: quizPassed ?? false,
    isHost,
  });
  return current === 'quiz' && quizPassed === undefined ? undefined : current;
}

const canTakeQuiz = ({ attended, quizPassed }: PathStatus) =>
  attended !== undefined && attended >= EVENTS_NEEDED && quizPassed === false;

const STEP_NAMES: Record<PathStep, string> = {
  attend: `Attend ${EVENTS_NEEDED} events`,
  quiz: 'Read the guide and pass the quiz',
  cohost: 'Co-host an event',
  feedback: 'Your host tells us how it went',
  request: 'Request your own event',
};

const DONE = html`<span class="badge ok"
  ><span aria-hidden="true">✓ </span>Done</span
>`;
const NOW = html`<span class="badge info"
  ><span aria-hidden="true">→ </span>Now</span
>`;
const LATER = html`<span class="badge neutral">Later</span>`;
/** Their own event while a host is still asked: they don't have to wait. */
const OPEN = html`<span class="badge info">Open</span>`;
const NOT_NEEDED = html`<span class="badge neutral">Not needed</span>`;
const UNKNOWN = html`<span class="badge attn">Not available</span>`;

/** Where a step stands: what its badge says and how its mark is drawn. */
type StepState = 'done' | 'now' | 'later' | 'open' | 'skip' | 'unknown';

function stepState(
  step: PathStep,
  status: PathStatus,
  current: PathStep | undefined,
): StepState {
  const { attended, quizPassed, isHost } = status;
  const feedback = status.feedback?.step;
  // A host was asked about them, so they have co-hosted.
  const cohosted = feedback !== undefined && feedback !== 'none';
  if (step === 'attend' && (attended ?? 0) >= EVENTS_NEEDED) {
    return 'done';
  }
  if (step === 'quiz' && quizPassed) {
    return 'done';
  }
  if (step === 'feedback' && status.feedback === undefined) {
    return 'unknown';
  }
  if (step === 'feedback' && cohosted) {
    if (feedback === 'waiting') {
      return 'now';
    }
    return feedback === 'done' ? 'done' : 'skip';
  }
  if (step === 'cohost' && cohosted) {
    return 'done';
  }
  // Their own event is "Open" or "Now" only when the form would open.
  if (step === 'request') {
    if (!mayRequest(status)) {
      return 'later';
    }
    return feedback === 'waiting' ? 'open' : 'now';
  }
  // A host skipped the early steps. Someone who co-hosted has not: the
  // form still needs them, so they show as they are.
  if (isHost) {
    return 'skip';
  }
  if (
    (step === 'attend' && attended === undefined) ||
    (step === 'quiz' && quizPassed === undefined)
  ) {
    return 'unknown';
  }
  return step === current ? 'now' : 'later';
}

const STATE_BADGE: Record<StepState, SafeHtml> = {
  done: DONE,
  now: NOW,
  later: LATER,
  open: OPEN,
  skip: NOT_NEEDED,
  unknown: UNKNOWN,
};

const stepBadge = (
  step: PathStep,
  status: PathStatus,
  current: PathStep | undefined,
): SafeHtml => STATE_BADGE[stepState(step, status, current)];

/** The link to the open events, with their number; `open` undefined: could not be read. */
export function openEventsNote(open: number | undefined): SafeHtml {
  if (open === 0) {
    return html`<span class="muted">No events need a co-host right now</span>`;
  }
  let text = `${open} events need a co-host`;
  if (open === undefined) {
    text = 'See events that need a co-host';
  } else if (open === 1) {
    text = '1 event needs a co-host';
  }
  return html`<a href="${localUrl(COHOST_PAGE)}">${text}</a>`;
}

/** What the co-host step says; undefined when it could not be read. */
interface CohostStep {
  open: number | undefined;
  cohosting: CohostedEvent[] | undefined;
}

async function cohostStep(
  deps: PathPageDeps,
  session: HostSession,
): Promise<CohostStep> {
  const [open, cohosting] = await Promise.all([
    orUndefined(deps, 'open events', async () => deps.openEvents()),
    orUndefined(deps, 'co-hosted events', async () =>
      deps.cohosting(session.userId),
    ),
  ]);
  return { open, cohosting };
}

/** Accepted, but the event has not happened yet: the step is not done. */
const cohostNote = ({ open, cohosting = [] }: CohostStep) =>
  html`${cohosting.map(
    ({ title, dateTime, href }) =>
      html`<br /><span
          >You're co-hosting <a href="${href}">${memberText(title)}</a> on
          ${dateLabel(dateTime)}.</span
        >`,
  )}${cohosting.length > 0 ? html`<br />` : ''}${openEventsNote(open)}`;

/**
 * What step 4 says while a host is still asked, and step 5 once one has
 * answered. Never which answer: the page is the same for all of them.
 */
function feedbackNote(step: PathStep, status: PathStatus): SafeHtml | '' {
  const feedback = status.feedback?.step;
  if (step === 'feedback' && feedback === 'waiting') {
    const title = status.feedback?.eventTitle;
    return html`<br /><span class="step-note"
        >${title === undefined ? '' : html`You co-hosted ${memberText(title)}. `}We
        asked your host how it went, and leadership will read the
        answer.${
          mayRequest(status)
            ? html` <strong>You don't have to wait.</strong> You can plan your
                own event now.
                <a href="${localUrl(CREATE_PAGE)}">Request your own event</a>`
            : ''
        }</span
      >`;
  }
  if (step === 'request' && feedback === 'done' && mayRequest(status)) {
    return html`<br /><span class="step-note"
        >Your host has answered. Pick a date and tell us your plan. Leadership
        checks every request.</span
      >`;
  }
  return '';
}

// Fixed text, so the apostrophe stays one.
const CANT_CHECK = html`We can't check this right now.`;
const FINISH_FIRST = html`Finish the steps before this one first.`;

/** Step 1 or 2 is known to be owed: not merely unread. */
const owesEarlier = ({ attended, quizPassed }: PathStatus) =>
  (attended !== undefined && attended < EVENTS_NEEDED) || quizPassed === false;

/**
 * Why step 3 is not open yet. Only what was read is given as the reason: a
 * quiz that is passed is not what it waits for, and one that could not be
 * read is not said to be owed.
 */
function cohostLater(status: PathStatus): SafeHtml {
  if (status.quizPassed === false) {
    return html`Opens after you pass the quiz.`;
  }
  return status.quizPassed && owesEarlier(status) ? FINISH_FIRST : CANT_CHECK;
}

/**
 * Why step 5 is not open yet. Someone who co-hosted but still owes an
 * earlier step is not told to co-host; a step that could not be read is not
 * said to be owed (the form answers 503 then).
 */
function requestLater(status: PathStatus): SafeHtml {
  if (status.feedback === undefined) {
    return CANT_CHECK;
  }
  if (!asked(status)) {
    return html`Opens after you co-host an event.`;
  }
  return owesEarlier(status) ? FINISH_FIRST : CANT_CHECK;
}

/** A host was asked about them (and that could be read). */
function asked(status: PathStatus): boolean {
  const feedback = status.feedback?.step;
  return feedback !== undefined && feedback !== 'none';
}

/** Shown once a host was asked about them. */
function whoSees(status: PathStatus): SafeHtml | '' {
  return !asked(status)
    ? ''
    : html`<details class="path-who">
        <summary>Who sees what your host says?</summary>
        <p>
          Only the leadership team, unless your host chooses to leave you a
          note. What leadership reads helps them with your first request.
        </p>
        <p>
          We delete what your host says 12 months after the event. After that we
          only keep your Meetup number, and that you co-hosted or that this step
          is done.
        </p>
      </details>`;
}

const noteDay = (date: Date) => tz(dayjs(date)).format('ddd, MMM D');

/** Each note a host left them, newest first. Nothing at all when there is none. */
function noteCards(notes: PathNote[] | undefined): SafeHtml | '' {
  if (notes === undefined) {
    return html`<p class="note">We can't check for notes right now.</p>`;
  }
  return html`${notes.map(
    (note) =>
      html`<div class="card path-note">
        <p class="eyebrow">
          ${memberText(note.eventTitle)} · ${noteDay(note.eventAt)}
        </p>
        <h2>A note from ${memberText(note.from ?? 'your host')}</h2>
        <p class="fb-said">${memberText(note.text)}</p>
      </div>`,
  )}`;
}

/** The five steps, each with its state in words, and what could not be read. */
function stepList(status: PathStatus, cohost: CohostStep): SafeHtml {
  const current = currentStep(status);
  const { attended, quizPassed } = status;
  return html`<ol class="path-steps">
      ${PATH_STEPS.map((step) => {
        const count =
          step === 'attend' && attended !== undefined
            ? html` <span class="muted"
                >${Math.min(attended, EVENTS_NEEDED)} of ${EVENTS_NEEDED}</span
              >`
            : '';
        const content = html`${STEP_NAMES[step]}${count}
        ${stepBadge(step, status, current)}
        ${step === 'cohost' ? cohostNote(cohost) : ''}${feedbackNote(step, status)}`;
        return step === current
          ? html`<li aria-current="step">
              ${dumpling('point', 36)}${content}
            </li>`
          : html`<li>${content}</li>`;
      })}
    </ol>
    ${attended === undefined ? html`<p class="note">${EVENTS_UNAVAILABLE}</p>` : ''}
    ${quizPassed === undefined ? html`<p class="note">${QUIZ_UNAVAILABLE}</p>` : ''}`;
}

/** What a step's mark shows: a tick, a dash, or its number. */
function stepMark(state: StepState, index: number): SafeHtml {
  // The badge beside it says the state in words.
  const sign = { done: '✓', skip: '–', unknown: '?' }[state as string];
  return html`<span class="${`mk st-${state}`}" aria-hidden="true"
    >${sign ?? String(index + 1)}</span
  >`;
}

const COUNT_NOTE = html`<p class="muted">
  We count past events you said you were going to on Meetup. The number updates
  once a day.
</p>`;

/** What an opened step says, and what to do there. */
function stepDetail(
  step: PathStep,
  state: StepState,
  status: PathStatus,
  cohost: CohostStep,
): SafeHtml {
  const { attended, isHost } = status;
  if (state === 'skip') {
    if (step === 'feedback' && asked(status)) {
      // A host was asked and the time to answer ran out: nothing here says
      // nobody was asked, and planning is offered only when the form opens.
      return html`${
        mayRequest(status)
          ? html`<p>
              <strong>You don't have to wait.</strong> You can plan your own
              event now.
            </p>`
          : ''
      }${whoSees(status)}`;
    }
    if (step === 'cohost') {
      return html`<p>You don't need this step.</p>
        ${cohostLines(cohost)}`;
    }
    // A host can still read the guide and take the quiz.
    return step === 'quiz'
      ? html`<p>You don't need this step.</p>
          <p class="actions">${quizLink(status)} ${guideLink()}</p>`
      : html`<p>You don't need this step.</p>`;
  }
  if (step === 'attend') {
    if (attended === undefined) {
      return html`<p>${EVENTS_UNAVAILABLE}</p>`;
    }
    return state === 'done'
      ? html`<p>You attended ${EVENTS_NEEDED} events.</p>`
      : html`<p>
            <strong
              >${Math.min(attended, EVENTS_NEEDED)} of ${EVENTS_NEEDED}</strong
            >
            attended so far.
          </p>
          ${COUNT_NOTE}${lowCount(isHost)}`;
  }
  if (step === 'quiz') {
    if (state === 'unknown') {
      return html`<p>${QUIZ_UNAVAILABLE}</p>
        <p>${guideLink()}</p>`;
    }
    if (state === 'done') {
      return html`<p>You passed the quiz.</p>
        <p class="actions">
          ${quizLink(status)}
          <a href="${localUrl(GUIDE_PAGE)}">Read the guide again</a>
        </p>
        ${resultsLink()}`;
    }
    if (state === 'later') {
      // With the count unread, the rule beside it would read as the reason;
      // step 1 says it could not be read, once.
      return html`${
          attended === undefined
            ? ''
            : html`<p>Opens after you attend ${EVENTS_NEEDED} events.</p>`
        }
        <p><a href="${localUrl(GUIDE_PAGE)}">Read the guide any time</a></p>`;
    }
    return html`<p>
        Read the host guide, then answer ${QUIZ_QUESTIONS.length} questions.
      </p>
      <p class="actions">${quizLink(status)} ${guideLink()}</p>`;
  }
  if (step === 'cohost') {
    if (state === 'done') {
      const title = status.feedback?.eventTitle;
      return html`<p>
          You co-hosted ${title === undefined ? 'an event' : memberText(title)}.
        </p>
        ${cohostLines(cohost)}`;
    }
    const { open, cohosting = [] } = cohost;
    if (state === 'later') {
      return html`<p>${cohostLater(status)}</p>
        ${cohostLines(cohost)}`;
    }
    return html`${cohostingLines(cohosting)}
    ${open === undefined ? '' : html`<p>${openEventsWords(open)}</p>`}
    ${
      open === 0
        ? ''
        : html`<p>
            <a class="button" href="${localUrl(COHOST_PAGE)}"
              >Find an event to co-host</a
            >
          </p>`
    }`;
  }
  if (step === 'feedback') {
    if (state === 'unknown') {
      return html`<p>${CANT_CHECK}</p>`;
    }
    if (state === 'done') {
      return html`<p>Your host has answered.</p>
        ${whoSees(status)}`;
    }
    if (state === 'later') {
      return html`<p>After you co-host, we ask your host how it went.</p>`;
    }
    const title = status.feedback?.eventTitle;
    return html`<p>
        ${title === undefined ? '' : html`You co-hosted ${memberText(title)}. `}We
        asked your host how it went, and leadership will read the
        answer.${
          mayRequest(status)
            ? html` <strong>You don't have to wait.</strong> You can plan your
                own event now.
                <a href="${localUrl(CREATE_PAGE)}">Request your own event</a>`
            : ''
        }
      </p>
      ${whoSees(status)}`;
  }
  if (state === 'later') {
    return html`<p>${requestLater(status)}</p>`;
  }
  return html`<p>
      ${status.feedback?.step === 'done' ? 'Your host has answered. ' : ''}Pick
      a date and tell us your plan. Leadership checks every request.
    </p>
    <p>${requestLink(status)}</p>`;
}

/** Each event they are down to co-host, with the way to its request. */
const cohostingLines = (cohosting: CohostedEvent[]) =>
  html`${cohosting.map(
    ({ title, dateTime, href }) =>
      html`<p>
        You're co-hosting <a href="${href}">${memberText(title)}</a> on
        ${dateLabel(dateTime)}.
      </p>`,
  )}`;

/** What the co-host step always has: their own co-hosting, and the way to the open events. */
const cohostLines = ({ open, cohosting = [] }: CohostStep) =>
  html`${cohostingLines(cohosting)}
    <p>${openEventsNote(open)}</p>`;

/** How many events need a co-host, in words. */
function openEventsWords(open: number): string {
  if (open === 0) {
    return 'No events need a co-host right now.';
  }
  return open === 1
    ? '1 event needs a co-host right now.'
    : `${open} events need a co-host right now.`;
}

/**
 * The five steps on the Become a host page (Hai's call, D41 A). One list:
 * on a phone every title shows with its mark, the current step open and
 * any other opening on a tap; on a computer the same list is laid across
 * as ticks with one step's words under them. Each step is a details, so
 * it opens with scripting off; the ticks-across layout waits for the
 * script (PATH_STEPS_READY), which also keeps one step open at a time.
 */
function stepper(status: PathStatus, cohost: CohostStep): SafeHtml {
  const current = currentStep(status);
  const states = PATH_STEPS.map((step) => stepState(step, status, current));
  // With no step to mark, the one that could not be read is the one to show.
  const shown =
    current ?? PATH_STEPS[states.indexOf('unknown')] ?? PATH_STEPS[0];
  return html`<ol class="stepper">
    ${PATH_STEPS.map((step, index) => {
      const state = states[index];
      const summary = html`<summary>
        ${stepMark(state, index)}<span class="t">${STEP_NAMES[step]}</span
        >${STATE_BADGE[state]}<span class="chev" aria-hidden="true"></span>
      </summary>`;
      const detail = html`<div class="d">
        <p class="k">
          Step ${index + 1} of ${PATH_STEPS.length} ${STATE_BADGE[state]}
        </p>
        <p class="h">${STEP_NAMES[step]}</p>
        ${stepDetail(step, state, status, cohost)}
      </div>`;
      // The open attribute is a literal: two templates, never an interpolation.
      const fold =
        step === shown || state === 'open'
          ? html`<details open>${summary}${detail}</details>`
          : html`<details>${summary}${detail}</details>`;
      return step === current
        ? html`<li class="${`st-${state} cur`}" aria-current="step">
            ${fold}
          </li>`
        : html`<li class="${`st-${state}`}">${fold}</li>`;
    })}
  </ol>`;
}

/** Before the first paint: lets the stylesheet lay the steps across on a computer. */
export const PATH_STEPS_READY = staticRaw`document.documentElement.classList.add('steps-js');`;

/**
 * On a computer one step shows at a time: opening one closes the others,
 * and the open one does not close on a second click (the space under the
 * ticks would go empty). A phone's list is left alone, and so is a fold
 * inside a step ("Who sees what your host says?").
 */
export const PATH_STEPS_SCRIPT = staticRaw`(function(){
var list=document.querySelector('ol.stepper');
if(!list||!window.matchMedia){return;}
var wide=window.matchMedia('(min-width:768px)');
var all=list.querySelectorAll('li>details');
function only(keep){for(var i=0;i!==all.length;i++){if(all[i]!==keep){all[i].open=false;}}}
function tidy(){
if(!wide.matches){return;}
var open=list.querySelectorAll('li>details[open]');
var keep=(open.length===1&&open[0])||list.querySelector('li[aria-current]>details')||open[0]||all[0];
if(keep){keep.open=true;only(keep);}
}
function step(el){return el.parentNode&&el.parentNode.parentNode===list;}
list.addEventListener('toggle',function(e){if(wide.matches&&e.target.open&&step(e.target)){only(e.target);}},true);
list.addEventListener('click',function(e){
if(!wide.matches){return;}
var s=e.target.closest&&e.target.closest('summary');
if(!s||!step(s.parentNode)){return;}
if(s.parentNode.open){e.preventDefault();}else{only(s.parentNode);}
});
if(wide.addEventListener){wide.addEventListener('change',tidy);}
tidy();
})();`;

const guideLink = () =>
  html`<a class="button ghost" href="${localUrl(GUIDE_PAGE)}"
    >Read the guide</a
  >`;
/** Take the quiz; or, for a leader who passed, read it again to check the wording. */
function quizLink(status: PathStatus): SafeHtml | '' {
  if (canTakeQuiz(status)) {
    return html`<a class="button" href="${localUrl(QUIZ_PAGE)}"
      >Take the quiz</a
    >`;
  }
  return status.quizPassed && status.isLeader
    ? html`<a class="button ghost" href="${localUrl(QUIZ_PAGE)}"
        >Read the quiz questions</a
      >`
    : '';
}

/** Who to tell about a low count; nothing for hosts, who don't need the events. */
function lowCount(isHost: boolean): SafeHtml | '' {
  return isHost ? '' : html`<p>Number looks too low? Tell an Organizer.</p>`;
}

/** Home's card for a member in the audience; nothing for anyone else. */
export async function pathCard(
  deps: PathPageDeps,
  res: Response,
): Promise<SafeHtml | ''> {
  const { session, showPath } = hostLocals(res);
  if (!showPath) {
    return '';
  }
  const [status, cohost] = await Promise.all([
    statusOf(deps, session),
    cohostStep(deps, session),
  ]);
  return html`<div class="card">
    <h2>Become a host</h2>
    ${stepList(status, cohost)}
    <div class="actions">
      ${requestLink(status)} ${quizLink(status)} ${guideLink()}
      <a class="button ghost" href="${localUrl(PATH_PAGE)}"
        >Go to Become a host</a
      >
    </div>
  </div>`;
}

/** The way to the request form, on the page and on Home's card alike. */
function requestLink(status: PathStatus): SafeHtml | '' {
  return mayRequest(status)
    ? html`<a class="button" href="${localUrl(CREATE_PAGE)}">Host an event</a>`
    : '';
}

const resultsLink = () =>
  html`<p>
    <a href="${localUrl(RESULTS_PAGE)}">See the quiz answers and tips</a>
  </p>`;

function pathBody(
  status: PathStatus,
  cohost: CohostStep,
  notes: PathNote[] | undefined,
): SafeHtml {
  // The dumpling sits by the title, not in the steps (Hai's call, D55).
  return html`<div class="card">
      <div class="with-dumpling tight">
        ${dumpling('point', 44)}
        <h1>Become a host</h1>
      </div>
      <p>
        ${
          status.isHost && !asked(status)
            ? "You already host events with us, so you don't need these steps. New hosts start here."
            : 'New hosts are always welcome. Take it one step at a time.'
        }
      </p>
      ${stepper(status, cohost)}
    </div>
    ${noteCards(notes)}`;
}

const QUIZ_OPENS = `The quiz opens after ${EVENTS_NEEDED} events.`;

/** Under the guide: the quiz, when it opens, or why it is not offered. */
function guideNext(status: PathStatus): SafeHtml {
  if (canTakeQuiz(status)) {
    return html`<div class="actions">${quizLink(status)}</div>`;
  }
  let text = `${QUIZ_OPENS} You can read this any time.`;
  if (status.quizPassed) {
    text = 'You passed the quiz.';
  } else if (status.attended === undefined) {
    text = EVENTS_UNAVAILABLE;
  } else if (status.attended >= EVENTS_NEEDED) {
    text = QUIZ_UNAVAILABLE;
  }
  const link = quizLink(status);
  return html`<p class="note">${text}</p>
    ${link === '' ? '' : html`<div class="actions">${link}</div>`}`;
}

const backToPath = () =>
  html`<p><a href="${localUrl(PATH_PAGE)}">Back to Become a host</a></p>`;

/**
 * Text with the link's words made a link, as other links off the site are.
 * Every part is escaped; an address safeHref refuses leaves plain text.
 */
export function linkedText(text: string, link?: TextLink): SafeHtml {
  const href = link && safeHref(link.url);
  const at = link ? text.toLowerCase().indexOf(link.words.toLowerCase()) : -1;
  if (!link || !href || at === -1) {
    return html`${text}`;
  }
  const end = at + link.words.length;
  return html`${text.slice(0, at)}<a
      href="${href}"
      rel="noopener noreferrer"
      target="_blank"
      >${text.slice(at, end)}</a
    >${text.slice(end)}`;
}

/** /guest-host is our short link to the wiki's guide, GUEST_HOST_GUIDE_URL. */
function guideBody(status: PathStatus): SafeHtml {
  return html`<div class="card">
      <h1>How to host</h1>
      <p>The short version, in four parts. The quiz asks about these.</p>
      <p>
        <a href="/guest-host" rel="noopener noreferrer" target="_blank"
          >Read the full guide on our wiki</a
        >
      </p>
      ${canTakeQuiz(status) ? guideNext(status) : ''}
    </div>
    ${GUIDE_SECTIONS.map(
      ({ title, points }) =>
        html`<div class="card">
          <h2>${title}</h2>
          <ul>
            ${points.map((point) => {
              const text =
                typeof point === 'string'
                  ? point
                  : linkedText(point.text, point.link);
              return html`<li>${text}</li>`;
            })}
          </ul>
        </div>`,
    )}
    <div class="card">
      <h2>Next</h2>
      ${guideNext(status)} ${backToPath()}
    </div>`;
}

type Answers = Record<string, string | undefined>;

/** Answers by question id; a missing or repeated field is undefined. */
function answersIn(body: unknown): Answers {
  const fields = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    QUIZ_QUESTIONS.map((question) => {
      // The name quizRadio gives it.
      const value = fields[`q${question.field}`];
      return [question.id, typeof value === 'string' ? value : undefined];
    }),
  );
}

function questionField(
  question: QuizQuestion,
  index: number,
  answers: Answers,
  message: SafeHtml | '',
): SafeHtml {
  const chosen = chosenAnswer(question, answers[question.id]);
  // In the legend, so a screen reader hears the message with the question.
  return html`${quizTarget(question.field)}
    <fieldset class="quiz">
      <legend>${index + 1}. ${question.text} ${message}</legend>
      ${question.answers.map(
        (answer, i) =>
          html`<label class="check"
            >${quizRadio(question.field, i, i === chosen)}
            <span>${answer.text}</span></label
          >`,
      )}
    </fieldset>`;
}

/** `notice` and `messages` (by question id) after a try; neither before one. */
function quizBody(
  csrf: string,
  answers: Answers = {},
  notice: SafeHtml | '' = '',
  messages: Record<string, SafeHtml> = {},
): SafeHtml {
  return html`<div class="card">
    <h1>Host quiz</h1>
    <p>
      ${QUIZ_QUESTIONS.length} questions, and you need them all right. Try as
      many times as you like. The answers are in the
      <a href="${localUrl(GUIDE_PAGE)}">guide</a>.
    </p>
    ${notice}
    <form method="post" action="${localUrl(QUIZ_PAGE)}">
      <input type="hidden" name="_csrf" value="${csrf}" />
      ${QUIZ_QUESTIONS.map((q, i) => questionField(q, i, answers, messages[q.id] ?? ''))}
      <button type="submit">Check my answers</button>
    </form>
    ${backToPath()}
  </div>`;
}

const ALREADY_PASSED = 'You already passed the quiz. It never expires.';
const STILL_PASSED =
  'You passed the quiz. It never expires, and another try does not change that.';

/** Under a question after a failed try: about the answer they chose, never another. */
function answerMessage(question: QuizQuestion, answers: Answers): SafeHtml {
  const chosen = chosenAnswer(question, answers[question.id]);
  if (chosen === undefined) {
    return html`<span class="field-error">Choose an answer.</span>`;
  }
  const message = linkedText(question.answers[chosen].message, question.link);
  return chosen === question.correct
    ? html`<span class="field-ok">${message}</span>`
    : html`<span class="field-error">${message}</span>`;
}

/** `quizPassed` as in PathStatus: undefined is "could not be read". */
function failedTry(
  csrf: string,
  answers: Answers,
  { wrong, missing }: { wrong: string[]; missing: string[] },
  quizPassed: boolean | undefined,
): SafeHtml {
  const right = QUIZ_QUESTIONS.length - wrong.length - missing.length;
  const toFix = QUIZ_QUESTIONS.flatMap((q, i) => {
    const unanswered = missing.includes(q.id);
    return unanswered || wrong.includes(q.id)
      ? [
          html`<li>
            <a href="${quizAnchor(q.field)}">${i + 1}. ${q.text}</a>
            ${unanswered ? '(not answered)' : ''}
          </li>`,
        ]
      : [];
  });
  const notice = html`${
      quizPassed ? html`<p class="note info">${STILL_PASSED}</p>` : ''
    }
    <div class="note attn">
      <div class="with-dumpling">
        ${dumpling('point', 64)}
        <p>
          ${quizPassed === false ? 'Not passed yet' : 'This try'}: ${right} of
          ${QUIZ_QUESTIONS.length} correct. Your answers are still here. Fix
          these and try again:
        </p>
      </div>
      <ul>
        ${toFix}
      </ul>
    </div>`;
  const messages = Object.fromEntries(
    QUIZ_QUESTIONS.map((q) => [q.id, answerMessage(q, answers)]),
  );
  return quizBody(csrf, answers, notice, messages);
}

/** For someone who passed, and only them: it has every answer. */
function resultsBody(justPassed: boolean): SafeHtml {
  const onward = html`<div class="actions">
    <a class="button" href="${localUrl(PATH_PAGE)}"
      >Continue to Become a host</a
    >
  </div>`;
  return html`<div class="card">
    <h1>Host quiz</h1>
    ${
      justPassed
        ? html`<div class="with-dumpling">
            ${dumpling('cheer', 88)}
            <p class="note info">
              You passed! All ${QUIZ_QUESTIONS.length} correct.
            </p>
          </div>`
        : html`<p class="note info">You passed the quiz.</p>`
    }
    ${onward}
    ${QUIZ_QUESTIONS.map(({ text, answers, correct, link }, i) => {
      const answer = answers[correct];
      return html`<div class="quiz-result">
        <h2>${i + 1}. ${text}</h2>
        <p>Answer: ${answer.text}</p>
        <p class="field-ok">${linkedText(answer.message, link)}</p>
      </div>`;
    })}
    ${onward}
  </div>`;
}

/** The quiz page without the quiz, and why. */
function noQuiz(
  res: Response,
  status: number,
  text: string,
  more: SafeHtml | '' = '',
) {
  hostPage(res, {
    title: 'Host quiz',
    current: 'path',
    status,
    body: html`<div class="card">
      <h1>Host quiz</h1>
      <p>${text}</p>
      ${more}
      <div class="actions">${guideLink()}</div>
      ${backToPath()}
    </div>`,
  });
}

/**
 * /host/path, behind the hosting-path flag. Register it before the other
 * pages: it also decides, once per request, whether they show the nav item.
 */
export function registerPathPages(
  router: express.Router,
  deps: PathPageDeps,
): void {
  router.use((async (_req, res, next) => {
    const { session } = hostLocals(res);
    // Never rejects: a flag that cannot be read hides the feature.
    res.locals.showPath = await deps.features.enabled('hosting-path', {
      meetupMemberId: session.userId,
      leadership: isLeader(session),
    });
    next();
  }) as RequestHandler);

  /** Outside the audience these addresses do not exist: the normal 404. */
  const inAudience: RequestHandler = (_req, res, next) => {
    next(hostLocals(res).showPath ? undefined : 'route');
  };

  router.get('/path', inAudience, (async (_req, res) => {
    const { session } = hostLocals(res);
    const [status, cohost, notes] = await Promise.all([
      statusOf(deps, session),
      cohostStep(deps, session),
      orUndefined(deps, 'notes', async () => deps.notes(session.userId)),
    ]);
    hostPage(res, {
      title: 'Become a host',
      current: 'path',
      body: pathBody(status, cohost, notes),
      headScript: PATH_STEPS_READY,
      script: PATH_STEPS_SCRIPT,
    });
  }) as RequestHandler);

  router.get('/path/guide', inAudience, (async (_req, res) => {
    const status = await statusOf(deps, hostLocals(res).session);
    hostPage(res, {
      title: 'How to host',
      current: 'path',
      body: guideBody(status),
    });
  }) as RequestHandler);

  router.get('/path/quiz', inAudience, (async (_req, res) => {
    const { session } = hostLocals(res);
    const { attended, quizPassed, isHost } = await statusOf(deps, session);
    if (quizPassed && isLeader(session)) {
      hostPage(res, {
        title: 'Host quiz',
        current: 'path',
        body: quizBody(
          session.csrfToken,
          {},
          html`<p class="note info">${STILL_PASSED}</p>`,
        ),
      });
    } else if (quizPassed) {
      noQuiz(res, 200, ALREADY_PASSED, resultsLink());
    } else if (attended === undefined) {
      noQuiz(res, 503, EVENTS_UNAVAILABLE);
    } else if (attended < EVENTS_NEEDED) {
      noQuiz(res, 200, QUIZ_OPENS, lowCount(isHost));
    } else if (quizPassed === undefined) {
      noQuiz(res, 503, QUIZ_UNAVAILABLE);
    } else {
      hostPage(res, {
        title: 'Host quiz',
        current: 'path',
        body: quizBody(session.csrfToken),
      });
    }
  }) as RequestHandler);

  // The saved pass is the permission; ?passed=1 only changes the words.
  router.get('/path/quiz/results', inAudience, (async (req, res) => {
    const passed = await quizPassedBy(deps, hostLocals(res).session);
    if (passed === undefined) {
      noQuiz(res, 503, QUIZ_UNAVAILABLE);
      return;
    }
    if (!passed) {
      res.redirect(PATH_PAGE);
      return;
    }
    const justPassed = req.query.passed === '1';
    hostPage(res, {
      title: justPassed ? 'You passed: Host quiz' : 'Host quiz results',
      current: 'path',
      body: resultsBody(justPassed),
    });
  }) as RequestHandler);

  // CSRF, Origin and the action rate limit are the router's unsafe-method
  // guard. The bar is checked again here: the form is not the permission.
  router.post('/path/quiz', inAudience, (async (req, res) => {
    const { session } = hostLocals(res);
    const { attended, quizPassed, isHost } = await statusOf(deps, session);
    if (attended === undefined) {
      noQuiz(res, 503, `${EVENTS_UNAVAILABLE} Nothing was saved.`);
      return;
    }
    if (attended < EVENTS_NEEDED) {
      noQuiz(res, 403, `${QUIZ_OPENS} Nothing was saved.`, lowCount(isHost));
      return;
    }
    const answers = answersIn(req.body);
    const grade = gradeQuiz(answers);
    if (!grade.passed && quizPassed && !isLeader(session)) {
      noQuiz(res, 200, ALREADY_PASSED, resultsLink());
      return;
    }
    if (!grade.passed) {
      hostPage(res, {
        title: `${quizPassed === false ? 'Not passed yet' : 'This try'}: Host quiz`,
        current: 'path',
        status: 422,
        body: failedTry(session.csrfToken, answers, grade, quizPassed),
      });
      return;
    }
    try {
      // One that lands after the deadline is harmless: saving is idempotent.
      await withDeadline(deps.deadlineMs ?? READ_DEADLINE_MS, async () =>
        (await deps.quiz()).recordPass(session.userId, QUIZ_VERSION),
      );
    } catch (error: unknown) {
      logger.warn(
        `Hosting quiz pass not saved: ${error instanceof Error ? error.name : 'Error'}`,
      );
      hostPage(res, {
        title: 'Host quiz',
        current: 'path',
        status: 503,
        body: quizBody(
          session.csrfToken,
          answers,
          html`<p class="note attn">
            All your answers are correct, but we could not save that. Try again
            in a minute.
          </p>`,
        ),
      });
      return;
    }
    res.redirect(303, `${RESULTS_PAGE}?passed=1`);
  }) as RequestHandler);
}
