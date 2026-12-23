import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';
import { dumpling } from '../ui/dumpling.js';

import type { FeatureService } from '../../lib/features/service.js';
import {
  EVENTS_NEEDED,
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
  /** Tests only. */
  deadlineMs?: number;
}

/** Where someone is; undefined is "could not be read", never 0 or "not passed". */
interface PathStatus {
  attended: number | undefined;
  quizPassed: boolean | undefined;
  isHost: boolean;
  isLeader: boolean;
}

export const EVENTS_UNAVAILABLE =
  "We can't check your events right now. Try again in a few minutes.";
export const QUIZ_UNAVAILABLE =
  "We can't check your quiz result right now. Try again in a few minutes.";

const orUndefined = <T>(
  deps: PathPageDeps,
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> => readOrUndefined(what, fn, deps.deadlineMs);

const isLeader = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

/** Undefined is "could not be read", as in PathStatus. */
const quizPassedBy = async (deps: PathPageDeps, session: HostSession) =>
  orUndefined(deps, 'quiz', async () =>
    (await deps.quiz()).hasPassed(session.userId),
  );

async function statusOf(
  deps: PathPageDeps,
  session: HostSession,
): Promise<PathStatus> {
  const [attended, quizPassed] = await Promise.all([
    orUndefined(deps, 'attendance', async () => deps.attended(session.userId)),
    quizPassedBy(deps, session),
  ]);
  return {
    attended,
    quizPassed,
    isHost: session.role === 'host',
    isLeader: isLeader(session),
  };
}

/** The step to mark; undefined when a failed read leaves it unknown. */
function currentStep(status: PathStatus): PathStep | undefined {
  const { attended, quizPassed, isHost } = status;
  if (isHost) {
    return 'request';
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
  feedback: 'Get feedback from your host',
  request: 'Request your own event',
};

const DONE = html`<span class="badge ok"
  ><span aria-hidden="true">✓ </span>Done</span
>`;
const NOW = html`<span class="badge info"
  ><span aria-hidden="true">→ </span>Now</span
>`;
const LATER = html`<span class="badge neutral">Later</span>`;
const NOT_NEEDED = html`<span class="badge neutral">Not needed</span>`;
const UNKNOWN = html`<span class="badge attn">Not available</span>`;

function stepBadge(
  step: PathStep,
  status: PathStatus,
  current: PathStep | undefined,
): SafeHtml {
  const { attended, quizPassed, isHost } = status;
  if (step === 'attend' && (attended ?? 0) >= EVENTS_NEEDED) {
    return DONE;
  }
  if (step === 'quiz' && quizPassed) {
    return DONE;
  }
  if (step === 'request') {
    return isHost ? NOW : LATER;
  }
  if (isHost) {
    return NOT_NEEDED;
  }
  if (
    (step === 'attend' && attended === undefined) ||
    (step === 'quiz' && quizPassed === undefined)
  ) {
    return UNKNOWN;
  }
  return step === current ? NOW : LATER;
}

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
        ${step === 'cohost' ? cohostNote(cohost) : ''}`;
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
      ${quizLink(status)} ${guideLink()}
      <a class="button ghost" href="${localUrl(PATH_PAGE)}"
        >Go to Become a host</a
      >
    </div>
  </div>`;
}

const resultsLink = () =>
  html`<p>
    <a href="${localUrl(RESULTS_PAGE)}">See the quiz answers and tips</a>
  </p>`;

function pathBody(status: PathStatus, cohost: CohostStep): SafeHtml {
  return html`<div class="card">
    <h1>Become a host</h1>
    <p>
      ${
        status.isHost
          ? "You already host events with us, so you don't need these steps. New hosts start here."
          : 'New hosts are always welcome. Take it one step at a time.'
      }
    </p>
    ${stepList(status, cohost)}
    <p class="muted">
      We count past events you said you were going to on Meetup. The number
      updates once a day.
    </p>
    ${
      status.attended !== undefined && status.attended < EVENTS_NEEDED
        ? lowCount(status.isHost)
        : ''
    }
    <div class="actions">
      ${
        status.isHost
          ? html`<a class="button" href="${localUrl(CREATE_PAGE)}"
              >Host an event</a
            >`
          : ''
      }
      ${quizLink(status)} ${guideLink()}
    </div>
    ${status.quizPassed ? resultsLink() : ''}
  </div>`;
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
    const [status, cohost] = await Promise.all([
      statusOf(deps, hostLocals(res).session),
      cohostStep(deps, hostLocals(res).session),
    ]);
    hostPage(res, {
      title: 'Become a host',
      current: 'path',
      body: pathBody(status, cohost),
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
