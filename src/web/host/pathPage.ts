import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import type { FeatureService } from '../../lib/features/service.js';
import {
  EVENTS_NEEDED,
  PATH_STEPS,
  PathStep,
  pathProgress,
} from '../../lib/hostingPath/progress.js';
import type { PostgresHostingPathRepository } from '../../lib/repositories/postgresHostingPathRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { SafeHtml, html, localUrl } from '../html.js';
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

const attendedOf = (deps: PathPageDeps, session: HostSession) =>
  orUndefined(deps, 'attendance', async () => deps.attended(session.userId));

async function statusOf(
  deps: PathPageDeps,
  session: HostSession,
): Promise<PathStatus> {
  const [attended, quizPassed] = await Promise.all([
    attendedOf(deps, session),
    orUndefined(deps, 'quiz', async () =>
      (await deps.quiz()).hasPassed(session.userId),
    ),
  ]);
  return { attended, quizPassed, isHost: session.role === 'host' };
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
    return SOON;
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
function quizLink(status: PathStatus): SafeHtml | '' {
  return canTakeQuiz(status)
    ? html`<a class="button" href="${localUrl(QUIZ_PAGE)}">Take the quiz</a>`
    : '';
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

function pathBody(status: PathStatus): SafeHtml {
  return html`<div class="card">
    <h1>Your path to hosting</h1>
    <p>
      ${
        status.isHost
          ? 'You already host events with us, so you can skip the steps before the last one. This is what new hosts see.'
          : 'New hosts are always welcome. Take it one step at a time.'
      }
    </p>
    ${stepList(status)}
    <p class="muted">
      We count past events you said you were going to on Meetup. The number
      updates once a day.
    </p>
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
      leadership: session.staffRoles?.includes('leadership') === true,
    });
    next();
  }) as RequestHandler);

  /** Outside the audience these addresses do not exist: the normal 404. */
  const inAudience: RequestHandler = (_req, res, next) => {
    next(hostLocals(res).showPath ? undefined : 'route');
  };

  router.get('/path', inAudience, (async (_req, res) => {
    const status = await statusOf(deps, hostLocals(res).session);
    hostPage(res, {
      title: 'Hosting path',
      current: 'path',
      body: pathBody(status),
    });
  }) as RequestHandler);
}
