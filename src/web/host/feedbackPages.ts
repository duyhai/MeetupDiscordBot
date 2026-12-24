/**
 * "How did your co-host do?": the row on Home and its one-question form.
 * The asks come from the feedback tick (src/lib/hostingPath/feedbackTick.ts).
 * Only the person asked can open one; to everyone else, and to the person it
 * is about, the address does not exist. The answer and the private note go
 * to leadership only (the staff dashboard reads them); nothing here ever
 * shows them to anyone but the person who wrote them.
 */
import dayjs from 'dayjs';
import express, { RequestHandler, Response } from 'express';
import { Logger } from 'tslog';

import { readOrUndefined } from '../../lib/hostingPath/readOrUndefined.js';
import {
  COMFORTS,
  Comfort,
  FEEDBACK_NOTE_MAX,
  FeedbackAsk,
  PostgresFeedbackRepository,
  SharedNote,
} from '../../lib/repositories/postgresFeedbackRepository.js';
import { withDeadline } from '../../util/deadline.js';
import { tz } from '../../util/timezone.js';
import { COMFORT_LABELS, comfortBadge, isComfort } from '../comfort.js';
import {
  SafeHtml,
  SafeUrl,
  html,
  localUrl,
  memberText,
  pageLink,
} from '../html.js';
import { CHAT_ICON, LOCK_ICON } from '../ui/icons.js';
import { field, plainText } from './cohostKit.js';
import { dateLabel, hostPage } from './hostPageKit.js';
import { hostLocals } from './hostRouter.js';
import { HOST_BASE } from './hostSession.js';
import { PATH_PAGE } from './pathPage.js';

const logger = new Logger({ name: 'hostDashboard' });

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest the page waits for the store. */
const DEADLINE_MS = 2_000;

export const FEEDBACK_PAGE = `${HOST_BASE}/path/feedback`;
export const feedbackLink = (askId: string, result?: string): SafeUrl =>
  pageLink(FEEDBACK_PAGE, { ask: askId, result });

export interface FeedbackPageDeps {
  /** Rejects when it cannot answer. */
  store: () => Promise<
    Pick<PostgresFeedbackRepository, 'openFor' | 'get' | 'answer' | 'notesFor'>
  >;
  /** Names by Meetup id; without one the page says "your co-host". */
  names: () => Promise<Map<string, string>>;
  /** The flag is not Off. Never rejects. */
  active: () => Promise<boolean>;
  /**
   * The person the ask is about can open the page where a note to them is
   * shown. False, or a failure: there is no box for a note.
   */
  canRead: (aboutId: string) => Promise<boolean>;
  /**
   * Tells the co-host a note was left for them: the event and a link,
   * never the text. Called once, when the note is first saved. Its failure
   * is only logged.
   */
  tellNote: (
    aboutId: string,
    event: { id: string; title: string },
  ) => Promise<void>;
  now: () => Date;
  /** Tests only. */
  deadlineMs?: number;
}

const eventDay = (date: Date) => tz(dayjs(date)).format('ddd, MMM D');
const shortDay = (date: Date) => tz(dayjs(date)).format('MMM D');
const tooLong = (text: string) => Array.from(text).length > FEEDBACK_NOTE_MAX;
const TOO_LONG = html`<span class="field-error"
  >Please use up to ${FEEDBACK_NOTE_MAX} characters.</span
>`;

const nameOf = (names: Map<string, string> | undefined, id: string) =>
  names?.get(id) ?? 'your co-host';

/**
 * One open ask on Home. Kept on its own: Home's "Needs you" box takes rows
 * like it. `name` undefined: the co-host's name is not on record.
 */
export function feedbackRow(
  ask: FeedbackAsk,
  name: string | undefined,
): SafeHtml {
  // The day too: two asks about one co-host at same-titled events differ.
  const day = dateLabel(ask.eventAt.toISOString());
  return html`<li class="needs-row">
    <div class="needs-what">
      <strong
        >${
          name === undefined
            ? 'How did your co-host do?'
            : html`How did ${memberText(name)} do as a co-host?`
        }</strong
      >
      <span class="muted"
        >${memberText(ask.eventTitle)} · ${day} · one question, only leadership
        sees it</span
      >
    </div>
    <a class="button" href="${feedbackLink(ask.id)}"
      >Answer<span class="sr-only">
        about ${name === undefined ? 'your co-host' : memberText(name)},
        ${memberText(ask.eventTitle)}, ${day}</span
      ></a
    >
  </li>`;
}

/** How long Home points at a note left for someone. */
export const NOTE_ON_HOME_DAYS = 14;

/**
 * A note a host left for the person signed in: who and which event, with
 * the way to their page. Never the note itself. `name` undefined: the host
 * is not on record.
 */
export function noteRow(
  note: { eventTitle: string },
  name: string | undefined,
): SafeHtml {
  return html`<li class="needs-row">
    <div class="needs-what">
      <strong>${memberText(name ?? 'A host')} left you a note</strong>
      <span class="muted">About ${memberText(note.eventTitle)}</span>
    </div>
    <a class="button" href="${localUrl(PATH_PAGE)}">Read it</a>
  </li>`;
}

/**
 * An answer that can still be changed: the way back to it. Kept on its
 * own, like feedbackRow.
 */
export function answeredLine(ask: FeedbackAsk, name: string): SafeHtml {
  return html`<p class="muted needs-answered-line">
    You answered about ${memberText(name)}.
    <a href="${feedbackLink(ask.id)}"
      >You can change it until ${shortDay(ask.closesAt)}.</a
    >
  </p>`;
}

/**
 * What feedback adds to Home, in parts, so the host's Home can put the open
 * asks in its one "Needs you" list beside the co-host requests.
 */
export interface FeedbackOnHome {
  /** The thanks after an answer, or that the asks can't be read. */
  top: SafeHtml | '';
  /** One row per ask still to answer. */
  rows: SafeHtml[];
  /** One line per answer that can still be changed. */
  answered: SafeHtml[];
  /** A note a host left them: its own quiet card, never a task. */
  noteCard: SafeHtml | '';
  /**
   * Whether the asks were really read (or there are none to read, with the
   * flag Off). False after a failed read: empty `rows` then says nothing
   * about what waits.
   */
  read: boolean;
}

/** Nothing from feedback: the flag Off, or a Home that does not wire it. */
export const NO_FEEDBACK: FeedbackOnHome = Object.freeze({
  top: '',
  rows: Object.freeze([]) as unknown as SafeHtml[],
  answered: Object.freeze([]) as unknown as SafeHtml[],
  noteCard: '',
  read: true,
});

/**
 * The parts of Home that come from feedback. Empty with nothing open or
 * the flag Off. A failed read is said, and never breaks Home.
 */
export async function feedbackOnHome(
  deps: FeedbackPageDeps,
  res: Response,
  query: unknown,
): Promise<FeedbackOnHome> {
  if (!(await deps.active())) {
    return NO_FEEDBACK;
  }
  const thanks =
    (query as Record<string, unknown> | undefined)?.feedback === 'saved'
      ? html`<p class="note info">Thanks. Leadership can read your answer.</p>`
      : '';
  const { session, showPath } = hostLocals(res);
  const deadlineMs = deps.deadlineMs ?? DEADLINE_MS;
  const now = deps.now();
  let open: FeedbackAsk[];
  let notes: SharedNote[];
  try {
    [open, notes] = await withDeadline(deadlineMs, async () => {
      const store = await deps.store();
      return Promise.all([
        store.openFor(session.userId, now),
        // Only for someone who can open the page the row links to.
        showPath ? store.notesFor(session.userId) : [],
      ]);
    });
  } catch (error: unknown) {
    logger.warn(
      `Feedback asks read failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return {
      ...NO_FEEDBACK,
      read: false,
      top: html`${thanks}
        <p class="note">We can't check for feedback questions right now.</p>`,
    };
  }
  const recent = notes.filter(
    (note) =>
      now.getTime() - note.sharedAt.getTime() < NOTE_ON_HOME_DAYS * DAY_MS,
  );
  if (open.length === 0 && recent.length === 0) {
    return { ...NO_FEEDBACK, top: thanks };
  }
  const names = await readOrUndefined('host names', deps.names, deadlineMs);
  return {
    read: true,
    top: thanks,
    rows: open
      .filter((ask) => ask.answer === null)
      .map((ask) => feedbackRow(ask, names?.get(ask.aboutId))),
    answered: open
      .filter((ask) => ask.answer !== null)
      .map((ask) => answeredLine(ask, nameOf(names, ask.aboutId))),
    // A kind note is not a task: its own quiet card, after what needs them.
    noteCard:
      recent.length === 0
        ? ''
        : html`<div class="card note-for-you">
            <ul class="needs-list">
              ${recent.map((note) => noteRow(note, names?.get(note.askedId)))}
            </ul>
          </div>`,
  };
}

/**
 * The same parts as one block, first on the page, for a Home with no list
 * of its own (a member's): a "Needs you" card with a row per ask still to
 * answer, the thanks after one, and the quiet card for a note.
 */
export function feedbackBlock({
  top,
  rows,
  answered,
  noteCard,
}: FeedbackOnHome): SafeHtml | '' {
  if (rows.length === 0) {
    return html`${top}${
      answered.length === 0
        ? ''
        : html`<div class="card needs-answered">${answered}</div>`
    }${noteCard}`;
  }
  return html`${top}
    <div class="card needs-you">
      <h2>Needs you</h2>
      <ul class="needs-list">
        ${rows}
      </ul>
      ${answered}
    </div>
    ${noteCard}`;
}

interface Draft {
  answer: Comfort | '';
  privateNote: string;
  sharedNote: string;
}

interface FormView {
  ask: FeedbackAsk;
  name: string;
  /** Whether a note for the co-host can be written now. */
  noteBox: boolean;
  csrf: string;
  /**
   * The ask's version when this person opened the form. Every re-render
   * carries it on, so a tab left open cannot overwrite a newer answer.
   */
  version: number;
}

/** What was posted is what is stored already: a second click on Send. */
const VERSION = /^[1-9][0-9]{0,8}$/;

const sameAsStored = (ask: FeedbackAsk, draft: Draft) =>
  ask.answer !== null &&
  ask.answer === draft.answer &&
  (ask.privateNote ?? '') === draft.privateNote &&
  (draft.sharedNote === '' || ask.sharedNote === draft.sharedNote);

const eyebrow = (ask: FeedbackAsk) =>
  html`<p class="eyebrow">
    ${memberText(ask.eventTitle)} · ${eventDay(ask.eventAt)}
  </p>`;

function formBody(
  view: FormView,
  draft: Draft,
  errors: { answer?: boolean; privateNote?: boolean; sharedNote?: boolean },
  notice: SafeHtml | '',
): SafeHtml {
  const { ask, name } = view;
  const who = memberText(name);
  const picks = COMFORTS.map((value) => {
    const { label, hint } = COMFORT_LABELS[value];
    const input =
      draft.answer === value
        ? html`<input type="radio" name="answer" value="${value}" checked />`
        : html`<input type="radio" name="answer" value="${value}" />`;
    return html`<label class="fb-pick"
      >${input}<span
        ><strong>${label}</strong><small>${hint}</small></span
      ></label
    >`;
  });
  let noteSection: SafeHtml | '' = '';
  if (ask.sharedNote !== null) {
    noteSection = html`<section class="fb-sec fb-open">
      <h2>${CHAT_ICON}<span>Your note to ${who}</span></h2>
      <p class="fb-said">${memberText(ask.sharedNote)}</p>
      <p class="muted fb-small">It was sent. It can't be changed.</p>
    </section>`;
  } else if (view.noteBox) {
    noteSection = html`<section class="fb-sec fb-open">
      <h2>${CHAT_ICON}<span>A note for ${who}</span></h2>
      <p class="fb-small">
        ${who} reads this, and leadership can see it too. Don't put your answer
        here.
      </p>
      <label class="field"
        >Your note to ${who} <span class="muted">Optional</span>
        <textarea name="shared_note" rows="3" maxlength="${FEEDBACK_NOTE_MAX}">
${draft.sharedNote}</textarea>
        ${errors.sharedNote ? TOO_LONG : ''}
      </label>
    </section>`;
  }
  const until = shortDay(ask.closesAt);
  return html`<div class="card fb-card">
    ${eyebrow(ask)}
    <h1>How did ${who} do?</h1>
    ${notice}
    <form method="post" action="${pageLink(FEEDBACK_PAGE)}">
      <input type="hidden" name="_csrf" value="${view.csrf}" />
      <input type="hidden" name="ask" value="${ask.id}" />
      <input type="hidden" name="version" value="${view.version}" />
      <section class="fb-sec fb-priv">
        <h2>${LOCK_ICON}For leadership only</h2>
        <p class="muted fb-small">${who} can't see this part.</p>
        <fieldset class="fb-picks">
          <legend>
            Would you be comfortable with them hosting on their own?
          </legend>
          ${picks}
          ${
            errors.answer
              ? html`<span class="field-error">Pick an answer.</span>`
              : ''
          }
        </fieldset>
        <label class="field"
          >Anything leadership should know?
          <span class="muted">Optional</span>
          <textarea
            name="private_note"
            rows="3"
            maxlength="${FEEDBACK_NOTE_MAX}"
          >
${draft.privateNote}</textarea>
          ${errors.privateNote ? TOO_LONG : ''}
        </label>
      </section>
      ${noteSection}
      ${
        view.noteBox && ask.sharedNote === null
          ? ''
          : html`<p class="muted fb-small">Only leadership reads this.</p>`
      }
      <div class="actions">
        <button type="submit">
          ${view.noteBox && ask.sharedNote === null ? 'Continue' : 'Send'}
        </button>
        <a class="button ghost" href="${pageLink(HOST_BASE)}">Not now</a>
      </div>
      <p class="muted fb-small">
        You can change your answer until
        ${until}.${
          view.noteBox && ask.sharedNote === null
            ? " A note can't be changed once it is sent."
            : ''
        }
      </p>
    </form>
  </div>`;
}

/** Before a note for the co-host is sent: each text under who reads it. */
function reviewBody(view: FormView, draft: Draft & { answer: Comfort }) {
  const { ask, name } = view;
  const who = memberText(name);
  const carried = html`<input type="hidden" name="_csrf" value="${view.csrf}" />
    <input type="hidden" name="ask" value="${ask.id}" />
    <input type="hidden" name="version" value="${view.version}" />
    <input type="hidden" name="answer" value="${draft.answer}" />
    <input type="hidden" name="private_note" value="${draft.privateNote}" />
    <input type="hidden" name="shared_note" value="${draft.sharedNote}" />`;
  return html`<div class="card fb-card">
    ${eyebrow(ask)}
    <h1>Check who reads what</h1>
    <p>Nothing is sent yet.</p>
    <section class="fb-sec fb-priv">
      <h2>${LOCK_ICON}Only leadership reads</h2>
      <p>${comfortBadge(draft.answer)}</p>
      ${
        draft.privateNote === ''
          ? ''
          : html`<p class="fb-said">${memberText(draft.privateNote)}</p>`
      }
    </section>
    <section class="fb-sec fb-open">
      <h2>${CHAT_ICON}<span>${who} reads</span></h2>
      <p class="fb-said">${memberText(draft.sharedNote)}</p>
      <p class="muted fb-small">Leadership can see this note too.</p>
    </section>
    <form method="post" action="${pageLink(FEEDBACK_PAGE)}">
      ${carried}
      <div class="actions">
        <button type="submit" name="confirmed" value="1">Send</button>
        <button type="submit" class="ghost" name="change" value="1">
          Change it
        </button>
      </div>
    </form>
  </div>`;
}

/** After it closed: what they said, to them alone. */
function closedBody(view: FormView): SafeHtml {
  const { ask, name } = view;
  const who = memberText(name);
  return html`<div class="card fb-card">
    ${eyebrow(ask)}
    <h1>How did ${who} do?</h1>
    <p class="note">This question is closed.</p>
    ${
      ask.answer === null
        ? html`<p class="muted">You didn't answer it.</p>`
        : html`<section class="fb-sec fb-priv">
            <h2>${LOCK_ICON}You told leadership</h2>
            <p>${comfortBadge(ask.answer)}</p>
            ${
              ask.privateNote === null
                ? ''
                : html`<p class="fb-said">${memberText(ask.privateNote)}</p>`
            }
          </section>`
    }
    ${
      ask.sharedNote === null
        ? ''
        : html`<section class="fb-sec fb-open">
            <h2>${CHAT_ICON}<span>Your note to ${who}</span></h2>
            <p class="fb-said">${memberText(ask.sharedNote)}</p>
          </section>`
    }
    <div class="actions">
      <a class="button ghost" href="${pageLink(HOST_BASE)}">Back to Home</a>
    </div>
  </div>`;
}

function unavailable(res: Response, error: unknown) {
  logger.warn(
    `Feedback store failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  hostPage(res, {
    title: 'Unavailable',
    status: 503,
    body: html`<div class="card">
      <h1>Unavailable</h1>
      <p>
        This question can't be read or saved right now. Please try again in a
        few minutes.
      </p>
    </div>`,
  });
}

const STALE = html`<p class="note attn">
  Nothing was saved. Your answer was changed somewhere else since you opened
  this page. Check it below and send it again.
</p>`;

/** GET and POST /path/feedback. */
export function registerFeedbackPages(
  router: express.Router,
  deps: FeedbackPageDeps,
): void {
  const deadlineMs = deps.deadlineMs ?? DEADLINE_MS;

  /**
   * The ask, for the person asked only. 'none': the normal 404, the same
   * for an unknown ask, someone else's, one about them, and the flag Off.
   */
  const load = async (
    id: string,
    res: Response,
  ): Promise<FormView | 'none'> => {
    if (!(await deps.active())) {
      return 'none';
    }
    const { session } = hostLocals(res);
    const ask = await withDeadline(deadlineMs, async () =>
      (await deps.store()).get(id),
    );
    if (ask === undefined || ask.askedId !== session.userId) {
      return 'none';
    }
    const [names, canRead] = await Promise.all([
      readOrUndefined('host names', deps.names, deadlineMs),
      readOrUndefined(
        'feedback reader',
        () => deps.canRead(ask.aboutId),
        deadlineMs,
      ),
    ]);
    return {
      ask,
      name: nameOf(names, ask.aboutId),
      noteBox: canRead === true && ask.sharedNote === null,
      csrf: session.csrfToken,
      version: ask.version,
    };
  };

  const show = (res: Response, body: SafeHtml, status = 200) =>
    hostPage(res, { title: 'How did it go?', current: 'home', status, body });

  router.get('/path/feedback', (async (req, res, next) => {
    let view: FormView | 'none';
    try {
      view = await load(
        typeof req.query.ask === 'string' ? req.query.ask : '',
        res,
      );
    } catch (error: unknown) {
      unavailable(res, error);
      return;
    }
    if (view === 'none') {
      next('route');
      return;
    }
    const { ask } = view;
    if (ask.closesAt <= deps.now()) {
      show(res, closedBody(view));
      return;
    }
    show(
      res,
      formBody(
        view,
        {
          answer: ask.answer ?? '',
          privateNote: ask.privateNote ?? '',
          sharedNote: '',
        },
        {},
        req.query.result === 'stale' ? STALE : '',
      ),
    );
  }) as RequestHandler);

  router.post('/path/feedback', (async (req, res, next) => {
    const body: unknown = req.body;
    let view: FormView | 'none';
    try {
      view = await load(field(body, 'ask'), res);
    } catch (error: unknown) {
      unavailable(res, error);
      return;
    }
    if (view === 'none') {
      next('route');
      return;
    }
    // Anything that is not a version number is a stale form (0 is never one).
    const posted = field(body, 'version');
    const seenVersion = VERSION.test(posted) ? Number(posted) : 0;
    view = { ...view, version: seenVersion };
    const { ask } = view;
    if (ask.closesAt <= deps.now()) {
      // Closed: back to the page, which shows what was said and no form.
      res.redirect(303, feedbackLink(ask.id).href);
      return;
    }
    const picked = field(body, 'answer');
    const draft: Draft = {
      answer: isComfort(picked) ? picked : '',
      privateNote: plainText(field(body, 'private_note')),
      sharedNote: plainText(field(body, 'shared_note')),
    };
    // A second click on Send arrives after the first one saved: the same
    // answer, from the version before. It is saved; say so, once.
    if (
      seenVersion !== ask.version &&
      field(body, 'change') !== '1' &&
      sameAsStored(ask, draft)
    ) {
      res.redirect(303, pageLink(HOST_BASE, { feedback: 'saved' }).href);
      return;
    }
    if (seenVersion === 0) {
      res.redirect(303, feedbackLink(ask.id, 'stale').href);
      return;
    }
    // A note where none can be written (they cannot read it, or one was
    // already sent) is refused, never dropped without a word.
    if (draft.sharedNote !== '' && !view.noteBox) {
      show(
        res,
        formBody(
          view,
          { ...draft, sharedNote: '' },
          {},
          html`<p class="note attn">
            Nothing was saved. A note can't be sent to them from here.
          </p>`,
        ),
        400,
      );
      return;
    }
    const errors = {
      answer: draft.answer === '',
      privateNote: tooLong(draft.privateNote),
      sharedNote: tooLong(draft.sharedNote),
    };
    if (errors.answer || errors.privateNote || errors.sharedNote) {
      show(res, formBody(view, draft, errors, ''), 400);
      return;
    }
    if (field(body, 'change') === '1') {
      show(res, formBody(view, draft, {}, ''));
      return;
    }
    const answer = draft.answer as Comfort;
    if (draft.sharedNote !== '' && field(body, 'confirmed') !== '1') {
      show(res, reviewBody(view, { ...draft, answer }));
      return;
    }
    // The note is saved once and never changed: only that save tells them.
    const firstNote = ask.sharedNote === null && draft.sharedNote !== '';
    let outcome: 'saved' | 'stale' | 'closed';
    try {
      outcome = await withDeadline(deadlineMs, async () => {
        const store = await deps.store();
        const result = await store.answer(
          ask.id,
          hostLocals(res).session.userId,
          seenVersion,
          {
            answer,
            privateNote: draft.privateNote === '' ? null : draft.privateNote,
            sharedNote: draft.sharedNote === '' ? null : draft.sharedNote,
          },
          deps.now(),
        );
        if (result === 'saved' && firstNote) {
          // Fire and forget: the answer is saved whatever Discord does,
          // also when the sender throws before it returns a promise.
          Promise.resolve()
            .then(() =>
              deps.tellNote(ask.aboutId, {
                id: ask.eventId,
                title: ask.eventTitle,
              }),
            )
            .catch((error: unknown) => {
              logger.warn(
                `Note message not sent: ${error instanceof Error ? error.name : 'Error'}`,
              );
            });
        }
        if (result !== 'stale') {
          return result;
        }
        // Two sends that overlapped: the other one saved first. The same
        // answer is saved; only a different one is a stale form.
        const stored = await store.get(ask.id);
        return stored !== undefined && sameAsStored(stored, draft)
          ? 'saved'
          : 'stale';
      });
    } catch (error: unknown) {
      unavailable(res, error);
      return;
    }
    if (outcome === 'saved') {
      res.redirect(303, pageLink(HOST_BASE, { feedback: 'saved' }).href);
      return;
    }
    res.redirect(
      303,
      feedbackLink(ask.id, outcome === 'stale' ? 'stale' : undefined).href,
    );
  }) as RequestHandler);
}
