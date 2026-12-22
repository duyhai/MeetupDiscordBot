import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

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
  chosenAnswer,
  gradeQuiz,
  rightTip,
} from '../../lib/hostingPath/quiz.js';
import type { PostgresHostingPathRepository } from '../../lib/repositories/postgresHostingPathRepository.js';
import { withDeadline } from '../../util/deadline.js';
import {
  SafeHtml,
  html,
  localUrl,
  quizAnchor,
  quizRadio,
  quizTarget,
} from '../html.js';
import { hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE, HostSession } from './hostSession.js';

const logger = new Logger({ name: 'hostDashboard' });

const PATH_PAGE = `${HOST_BASE}/path`;
const GUIDE_PAGE = `${PATH_PAGE}/guide`;
const QUIZ_PAGE = `${PATH_PAGE}/quiz`;
const CREATE_PAGE = `${HOST_BASE}/create`;

/** The longest a page waits for attendance, the quiz result or a save. */
const READ_DEADLINE_MS = 2_000;

export interface PathPageDeps {
  features: FeatureService;
  /** Rejects when the count cannot be read; never 0 instead. */
  attended: (meetupMemberId: string) => Promise<number>;
  /** Rejects when Postgres cannot answer. */
  quiz: () => Promise<
    Pick<PostgresHostingPathRepository, 'hasPassed' | 'recordPass'>
  >;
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

const EVENTS_UNAVAILABLE =
  "We can't check your events right now. Try again in a few minutes.";
const QUIZ_UNAVAILABLE =
  "We can't check your quiz result right now. Try again in a few minutes.";

/** fn's answer, or undefined (and a log line) when it fails or takes too long. */
async function orUndefined<T>(
  deps: PathPageDeps,
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await withDeadline(deps.deadlineMs ?? READ_DEADLINE_MS, fn);
  } catch (error: unknown) {
    logger.warn(
      `Hosting path ${what} read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

const isLeader = (session: HostSession) =>
  session.staffRoles?.includes('leadership') === true;

async function statusOf(
  deps: PathPageDeps,
  session: HostSession,
): Promise<PathStatus> {
  const [attended, quizPassed] = await Promise.all([
    orUndefined(deps, 'attendance', async () => deps.attended(session.userId)),
    orUndefined(deps, 'quiz', async () =>
      (await deps.quiz()).hasPassed(session.userId),
    ),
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
const SOON = html`<span class="badge neutral">Coming soon</span>`;
const NEXT_SOON = html`<span class="badge info"
  ><span aria-hidden="true">→ </span>Next: coming soon</span
>`;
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
  // Until events can be opened to co-hosts.
  if (step === 'cohost') {
    return step === current ? NEXT_SOON : SOON;
  }
  return step === current ? NOW : LATER;
}

/** The five steps, each with its state in words, and what could not be read. */
function stepList(status: PathStatus): SafeHtml {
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
        ${stepBadge(step, status, current)}`;
        return step === current
          ? html`<li aria-current="step">${content}</li>`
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
  const status = await statusOf(deps, session);
  return html`<div class="card">
    <h2>Your path to hosting</h2>
    ${stepList(status)}
    <div class="actions">
      ${quizLink(status)} ${guideLink()}
      <a class="button ghost" href="${localUrl(PATH_PAGE)}">See your path</a>
    </div>
  </div>`;
}

/** Right after passing: every right answer's tip. */
const worthRemembering = () =>
  html`<div class="card">
    <h2>Worth remembering</h2>
    <ul>
      ${QUIZ_QUESTIONS.map(
        (question) =>
          html`<li>
            <strong>${question.topic}:</strong> ${rightTip(question)}
          </li>`,
      )}
    </ul>
  </div>`;

function pathBody(status: PathStatus, justPassed: boolean): SafeHtml {
  return html`<div class="card">
    <h1>Your path to hosting</h1>
    ${
      justPassed
        ? html`<p class="note info">You passed! Next, co-host an event.</p>`
        : ''
    }
    <p>
      ${
        status.isHost
          ? "You already host events with us, so you don't need these steps. New hosts start here."
          : 'New hosts are always welcome. Take it one step at a time.'
      }
    </p>
    ${stepList(status)}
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
  html`<p><a href="${localUrl(PATH_PAGE)}">Back to your path</a></p>`;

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
            ${points.map((point) => html`<li>${point}</li>`)}
          </ul>
        </div>`,
    )}
    <div class="card">
      <h2>Next</h2>
      ${guideNext(status)} ${backToPath()}
    </div>`;
}

/** The form field of the question at `index`: q1, q2 and so on. */
const fieldOf = (index: number) => `q${index + 1}`;

type Answers = Record<string, string | undefined>;

/** Answers by question id; a missing or repeated field is undefined. */
function answersIn(body: unknown): Answers {
  const fields = (body ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    QUIZ_QUESTIONS.map((question, i) => {
      const value = fields[fieldOf(i)];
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
  return html`${quizTarget(index + 1)}
    <fieldset class="quiz">
      <legend>${index + 1}. ${question.text} ${message}</legend>
      ${question.answers.map(
        (answer, i) =>
          html`<label class="check"
            >${quizRadio(index + 1, i, i === chosen)}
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
  const { message } = question.answers[chosen];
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
            <a href="${quizAnchor(i + 1)}">${i + 1}. ${q.text}</a>
            ${unanswered ? '(not answered)' : ''}
          </li>`,
        ]
      : [];
  });
  const notice = html`${
      quizPassed ? html`<p class="note info">${STILL_PASSED}</p>` : ''
    }
    <div class="note attn">
      <p>
        ${quizPassed === false ? 'Not passed yet' : 'This try'}: ${right} of
        ${QUIZ_QUESTIONS.length} right. Your answers are still here. Fix these
        and try again:
      </p>
      <ul>
        ${toFix}
      </ul>
    </div>`;
  const messages = Object.fromEntries(
    QUIZ_QUESTIONS.map((q) => [q.id, answerMessage(q, answers)]),
  );
  return quizBody(csrf, answers, notice, messages);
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

  router.get('/path', inAudience, (async (req, res) => {
    const status = await statusOf(deps, hostLocals(res).session);
    const justPassed = req.query.passed === '1' && status.quizPassed === true;
    hostPage(res, {
      title: 'Hosting path',
      current: 'path',
      body: html`${pathBody(status, justPassed)}
      ${justPassed ? worthRemembering() : ''}`,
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
      noQuiz(res, 200, ALREADY_PASSED);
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
      noQuiz(res, 200, ALREADY_PASSED);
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
            All your answers are right, but we could not save that. Try again in
            a minute.
          </p>`,
        ),
      });
      return;
    }
    res.redirect(303, `${PATH_PAGE}?passed=1`);
  }) as RequestHandler);
}
