import dayjs from 'dayjs';

import {
  canRemoveLate,
  isLateCorrection,
  lateAnswers,
} from '../../lib/checkin/late.js';
import { isMarked, standingOf } from '../../lib/checkin/forgive.js';
import {
  CheckinPerson,
  CheckinView,
  ReportedNote,
  allowedAnswers,
  canFinish,
  leftToMark,
  canUndo,
} from '../../lib/checkin/service.js';
import {
  CheckinAnswer,
  HostAnswer,
  NOTE_ADDITIONS_MAX,
  NOT_ON_LIST_NOTES_MAX,
} from '../../lib/checkin/types.js';
import { NOTE_TEXT_MAX } from '../../lib/checkin/notes.js';
import { tz } from '../../util/timezone.js';
import {
  SafeHtml,
  SafeUrl,
  checkinAnchor,
  checkinTarget,
  html,
  safeHref,
  staticHtml,
} from '../html.js';
import {
  ForgiveContext,
  forgiveFailedLine,
  forgiveHelp,
  forgivePart,
  forgivingDownLine,
  staffForgiveLine,
  unchangedWords,
} from './checkinForgive.js';
import {
  checkinAction,
  checkinPageUrl,
  checkinPath,
  checkinPhotoUrl,
} from './checkinKit.js';

/** What the page was asked to show on top of the list. */
export interface CheckinPageContext extends ForgiveContext {
  /** The person whose mark is being changed (their buttons show again). */
  change?: string;
  /** After Finish: show the "Change" links again. */
  edit?: boolean;
  /** The person just marked: a short confirmation with Undo. */
  marked?: string;
  /** The person whose mark leadership just removed, after they left the list. */
  removed?: string;
  /**
   * The viewer is on the Leadership Team and may correct what hosts cannot
   * (late.ts); `unsure` when Discord could not say. Absent for anyone else.
   */
  corrects?: 'yes' | 'unsure';
  /** What became of the last quiet note. */
  noted?: 'sent' | 'limit' | 'failed' | 'add-failed';
  /**
   * The not-on-the-list note the page is about: what words are added to, or
   * the one that did not go and can be sent again (see noteShown).
   */
  note?: string;
  /** New for every page: the same form sent twice is one note. */
  once?: string;
  /** The person a note that failed was about; none for a not-on-the-list note. */
  about?: string;
  /** Tells this sign-in's kept marks from another's (see queueMarker). */
  queueMarker?: string;
  /** A member's photo address; the page's own route unless a preview passes another. */
  photoSrc?: (memberId: string) => SafeUrl;
}

// eslint-disable-next-line @stylistic/max-len -- one drawn tick
const CHECK = staticHtml`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>`;

const dayTime = (at: Date) => tz(dayjs(at)).format('ddd, MMM D [at] h:mm A');
const clock = (at: Date) => tz(dayjs(at)).format('h:mm A');
const when = (at: Date) => tz(dayjs(at)).format('ddd, MMM D · h:mm A');

function people(n: number): string {
  return n === 1 ? '1 person' : `${n} people`;
}
const badge = (kind: 'ok' | 'attn' | 'neutral' | 'info', text: string) =>
  html`<span class="badge ${kind}">${text}</span>`;

const ANSWER_BADGE: Record<CheckinAnswer, SafeHtml> = {
  matched: badge('ok', 'Here, photo matched'),
  'not-sure': badge('neutral', 'Here, not sure'),
  here: badge('ok', 'Here'),
  'came-anyway': badge('ok', 'Here'),
  'no-show': badge('attn', 'No-show'),
  forgiven: badge('neutral', 'No-show, forgiven'),
};

const BUTTON: Record<
  HostAnswer,
  { text: string; label: (name: string) => string }
> = {
  matched: {
    text: 'Here, matches',
    label: (name) => `${name} is here and matches the photo`,
  },
  'not-sure': {
    text: 'Here, not sure',
    label: (name) => `${name} is here, not sure about the photo`,
  },
  here: { text: 'Here', label: (name) => `Mark ${name} as here` },
  'no-show': {
    text: 'No-show',
    label: (name) => `Mark ${name} as a no-show`,
  },
};

/** What the confirmation says after a mark. */
export const MARKED_AS: Record<CheckinAnswer, string> = {
  matched: 'is marked here.',
  'not-sure': 'is marked here.',
  here: 'is marked here.',
  'came-anyway': 'is marked here.',
  'no-show': 'is marked as a no-show.',
  forgiven: 'is forgiven.',
};

/** What a host reads about a "not sure" that leadership was told of. */
export const TOLD_WORDS = 'Leadership knows you were not sure.';
/** The same before its note was posted (runDoubtTick keeps sending it). */
export const TOLD_LATER =
  'The note to leadership has not gone yet. This site keeps trying.';

interface Draw {
  view: CheckinView;
  ctx: CheckinPageContext;
  /** Rows show buttons and "Change" links. */
  editable: boolean;
  photoSrc: (memberId: string) => SafeUrl;
}

function guestTag(p: CheckinPerson): SafeHtml | '' {
  return p.guests > 0
    ? badge('neutral', `+${p.guests} ${p.guests === 1 ? 'guest' : 'guests'}`)
    : '';
}

/** What the row says they are: the mark, and what became of a no-show. */
function standBadge(p: CheckinPerson): SafeHtml {
  switch (standingOf(p)) {
    case 'unmarked':
      return badge('info', 'Not marked');
    case 'forgiven':
      return ANSWER_BADGE.forgiven;
    case 'were-there':
      return badge('neutral', 'They were there');
    case 'no-show':
      return ANSWER_BADGE['no-show'];
    default:
      return ANSWER_BADGE[p.mark?.answer ?? 'here'];
  }
}

/** A no-show that only Meetup has: nobody marked it on this page. */
function meetupTag(p: CheckinPerson): SafeHtml | '' {
  return p.noShow?.meetupOnly ? badge('neutral', 'Marked on Meetup') : '';
}

/** The round picture beside a name; the name is next to it, so it says nothing itself. */
function avatar(d: Draw, p: CheckinPerson): SafeHtml {
  return p.hasPhoto
    ? html`<img
        class="ci-av"
        src="${d.photoSrc(p.memberId)}"
        alt=""
        width="48"
        height="48"
        loading="lazy"
      />`
    : html`<span class="ci-av" aria-hidden="true"
        >${p.name.trim().charAt(0).toUpperCase()}</span
      >`;
}

/** The photo the host compares the person with. */
function comparePhoto(d: Draw, p: CheckinPerson): SafeHtml {
  return p.hasPhoto
    ? html`<img
        class="ci-photo"
        src="${d.photoSrc(p.memberId)}"
        alt="${`Meetup photo of ${p.name}`}"
        width="96"
        height="96"
      />`
    : html`<span
        class="ci-photo"
        role="img"
        aria-label="${
          d.view.photosDown
            ? `${p.name}, photo not available right now`
            : `${p.name}, no photo on Meetup`
        }"
        >${d.view.photosDown ? 'Photo not available' : 'No photo on Meetup'}</span
      >`;
}

function answerButton(
  p: CheckinPerson,
  answer: HostAnswer,
  extra = '',
): SafeHtml {
  const pressed = p.mark?.answer === answer ? 'true' : 'false';
  const cls = [answer === 'no-show' ? 'ci-ns' : '', extra]
    .filter(Boolean)
    .join(' ');
  return html`<button
    type="submit"
    name="answer"
    value="${answer}"
    class="${cls}"
    aria-label="${BUTTON[answer].label(p.name)}"
    aria-pressed="${pressed}"
  >
    ${BUTTON[answer].text}
  </button>`;
}

const hidden = (d: Draw, memberId: string) =>
  html`<input type="hidden" name="_csrf" value="${d.ctx.csrfToken}" /><input
      type="hidden"
      name="memberId"
      value="${memberId}"
    />`;

/** The answer the page is showing: sent with a mark, so none is replaced unseen. */
const seen = (p: CheckinPerson) =>
  html`<input type="hidden" name="seen" value="${p.mark?.answer ?? ''}" />`;

/** Here and No-show (or only Here, for the viewer's own row). */
function hereNoShow(
  d: Draw,
  p: CheckinPerson,
  answers: HostAnswer[],
): SafeHtml {
  return html`<form
    method="post"
    action="${checkinAction(d.view.eventId, 'mark')}"
    class="${answers.length === 1 ? 'ci-acts solo' : 'ci-acts'}"
    role="group"
    aria-label="${p.name}"
    data-ci-mark
    data-ci-member="${p.memberId}"
  >
    ${hidden(d, p.memberId)}${seen(p)}${answers.map((a) => answerButton(p, a))}
  </form>`;
}

function changeLink(d: Draw, p: CheckinPerson): SafeHtml | '' {
  // Nobody changes their own mark.
  return d.editable && p.memberId !== d.ctx.viewerId ? changeAnchor(d, p) : '';
}

function changeAnchor(d: Draw, p: CheckinPerson): SafeHtml {
  return html`<a
    class="ci-link"
    href="${checkinPageUrl(
      d.view.eventId,
      // The note box stays open, with the words the page script kept.
      {
        change: p.memberId,
        noted:
          d.ctx.noted === 'sent' || d.ctx.noted === 'add-failed'
            ? '1'
            : undefined,
        note: d.ctx.note,
      },
      p.memberId,
    )}"
    aria-label="${`Change the mark for ${p.name}`}"
    data-ci-change="${p.memberId}"
    >Change</a
  >`;
}

function todoTag(d: Draw): SafeHtml | '' {
  return d.view.phase === 'after' ? badge('info', 'Not marked yet') : '';
}

/**
 * Whether this person's buttons show: not marked yet (even after Finish,
 * for someone who joined the list late), or being changed.
 */
function asking(d: Draw, p: CheckinPerson): boolean {
  return !isMarked(p)
    ? d.view.phase === 'open' || d.view.phase === 'after'
    : d.editable && d.ctx.change === p.memberId;
}

/**
 * "Sample Ana is marked here." with Undo, after a mark: a line in that
 * person's own row, in the flow of the page, so it can never sit over a
 * button. Empty for anyone but the person just marked.
 */
function confirmation(d: Draw, p: CheckinPerson): SafeHtml | '' {
  if (
    d.ctx.marked !== p.memberId ||
    p.memberId === d.ctx.viewerId ||
    !p.mark ||
    !d.editable
  ) {
    return '';
  }
  const unchanged = unchangedWords(d, p);
  if (unchanged) {
    return html`<p class="note ci-full" role="status">${unchanged}</p>`;
  }
  return html`<div class="ci-confirm ci-full" role="status" data-ci-confirm>
    <span>${p.name} ${MARKED_AS[p.mark.answer]}</span>
    ${
      canUndo(d.view, p.memberId)
        ? html`<form
            method="post"
            action="${checkinAction(d.view.eventId, 'mark')}"
            data-ci-mark
          >
            ${hidden(d, p.memberId)}${seen(p)}<input
              type="hidden"
              name="answer"
              value=""
            /><button
              type="submit"
              class="ghost"
              aria-label="${`Undo the mark for ${p.name}`}"
            >
              Undo
            </button>
          </form>`
        : ''
    }
  </div>`;
}

/**
 * Under a "not sure" answer: that leadership knows, or, when the note has
 * not gone, that it has not, with a button to send it again.
 */
function notSureLine(d: Draw, p: CheckinPerson): SafeHtml | '' {
  if (p.mark?.answer !== 'not-sure' || !d.editable) {
    return '';
  }
  if (p.notSureTold) {
    return html`<p class="ci-after ci-full">
      Checked in. ${TOLD_WORDS} Nothing else for you to do.
    </p>`;
  }
  return html`<div class="ci-after ci-full">
    <p role="status">Checked in. ${TOLD_LATER}</p>
    <form method="post" action="${checkinAction(d.view.eventId, 'note')}">
      ${hidden(d, p.memberId)}<input
        type="hidden"
        name="kind"
        value="not-sure"
      /><button
        type="submit"
        class="ghost"
        aria-label="${`Send the note to leadership about ${p.name} again`}"
      >
        Send the note again
      </button>
    </form>
  </div>`;
}

/** On a host's row: nobody marked them, opening check-in did. */
function countedLine(p: CheckinPerson): SafeHtml | '' {
  return p.mark?.automatic
    ? html`<p class="ci-after ci-full">
        Counted as here when they opened check-in.
      </p>`
    : '';
}

/** The viewer's own row: someone else marks it, or changes the mark. */
function ownLine(d: Draw, p: CheckinPerson): SafeHtml | '' {
  if (
    p.memberId !== d.ctx.viewerId ||
    (d.view.phase !== 'open' && d.view.phase !== 'after')
  ) {
    return countedLine(p);
  }
  return p.mark?.automatic
    ? html`<p class="ci-after ci-full">
        This is you. You were counted as here when you opened check-in. A
        co-host or leadership can change it.
      </p>`
    : html`<p class="ci-after ci-full">
        This is you. You cannot mark yourself: a co-host or leadership can.
      </p>`;
}

const notSentLine = staticHtml`<p class="note attn ci-full" role="alert">The note was not sent. Please try again.</p>`;

/** One person in the photo check. */
function photoCard(d: Draw, p: CheckinPerson): SafeHtml {
  const answers = allowedAnswers(d.view, p.memberId, d.ctx.viewerId);
  if (!asking(d, p) || answers.length === 0) {
    return html`<div
      class="ci-card done"
      data-ci-answer="${p.mark?.answer ?? ''}"
    >
      ${checkinTarget(p.memberId)}${avatar(d, p)}
      <div class="ci-who">
        <span class="ci-name">${p.name}</span>
        <span class="ci-tags"
          >${standBadge(p)}${meetupTag(p)}${guestTag(p)}</span
        >
      </div>
      ${isMarked(p) ? changeLink(d, p) : ''}${notSureLine(d, p)}${ownLine(d, p)}
      ${confirmation(d, p)}${forgivePart(d, p)}
    </div>`;
  }
  const who = html`${checkinTarget(p.memberId)}${comparePhoto(d, p)}
    <div class="ci-who">
      <span class="ci-name big">${p.name}</span>
      <span class="ci-tags"
        >${isMarked(p) ? '' : todoTag(d)}${meetupTag(p)}${guestTag(p)}</span
      >
      <span class="ci-small muted"
        >${
          p.hasPhoto
            ? 'Does the person look like this photo?'
            : d.view.photosDown
              ? 'Their photo cannot be shown right now. Mark them like anyone else.'
              : 'There is no photo to compare. Mark them like anyone else.'
        }</span
      >
    </div>`;
  if (!p.hasPhoto) {
    return html`<div class="ci-card" data-ci-answer="${p.mark?.answer ?? ''}">
      ${who}${hereNoShow(d, p, answers)}
      ${d.ctx.noted === 'failed' && d.ctx.about === p.memberId ? notSentLine : ''}
      ${
        p.noted
          ? html`<p class="ci-after ci-full">
              Leadership has been told. Nothing else for you to do.
            </p>`
          : html`<form
              method="post"
              action="${checkinAction(d.view.eventId, 'note')}"
              class="ci-pass"
            >
              ${hidden(d, p.memberId)}<input
                type="hidden"
                name="kind"
                value="pass-on"
              /><button
                type="submit"
                class="ci-link"
                aria-label="${`Tell leadership quietly about ${p.name}`}"
              >
                Something to pass on? Tell leadership
              </button>
            </form>`
      }
    </div>`;
  }
  const noShow = answers.includes('no-show');
  return html`<div class="ci-card" data-ci-answer="${p.mark?.answer ?? ''}">
    ${who}
    <form
      method="post"
      action="${checkinAction(d.view.eventId, 'mark')}"
      class="ci-photo-acts"
      role="group"
      aria-label="${p.name}"
      data-ci-mark
      data-ci-member="${p.memberId}"
    >
      ${hidden(d, p.memberId)}${seen(p)}${answerButton(p, 'matched')}${answerButton(
        p,
        'not-sure',
        'ghost',
      )}
      <div class="ci-last">
        <span class="ci-small muted">Either Here answer checks them in.</span
        >${noShow ? answerButton(p, 'no-show') : ''}
      </div>
    </form>
  </div>`;
}

/** One person in "Everyone else". */
function row(d: Draw, p: CheckinPerson): SafeHtml {
  const answers = allowedAnswers(d.view, p.memberId, d.ctx.viewerId);
  if (!asking(d, p) || answers.length === 0) {
    return html`<li data-ci-answer="${p.mark?.answer ?? ''}">
      ${checkinTarget(p.memberId)}${avatar(d, p)}
      <div class="ci-who">
        <span class="ci-name">${p.name}</span>
        <span class="ci-tags"
          >${standBadge(p)}${meetupTag(p)}${guestTag(p)}</span
        >
      </div>
      ${isMarked(p) ? changeLink(d, p) : ''}${ownLine(d, p)}${confirmation(d, p)}${forgivePart(d, p)}
    </li>`;
  }
  const todo = !isMarked(p) && d.view.phase === 'after';
  return html`<li
    class="${todo ? 'todo' : ''}"
    data-ci-answer="${p.mark?.answer ?? ''}"
  >
    ${checkinTarget(p.memberId)}${avatar(d, p)}
    <div class="ci-who">
      <span class="ci-name">${p.name}</span>
      <span class="ci-tags"
        >${isMarked(p) ? '' : todoTag(d)}${meetupTag(p)}${guestTag(p)}</span
      >
    </div>
    ${hereNoShow(d, p, answers)}
  </li>`;
}

/**
 * The note this page is about: the one its address names, or else the
 * viewer's own newest one that is on its way or did not go, so a host whose
 * answer never came (or who went Back) still sees it. What is said of it is
 * always what the store knows, never what the address claims.
 */
function noteShown(d: Draw): (ReportedNote & { id: string }) | undefined {
  const { reported } = d.view;
  const { note, noted, viewerId } = d.ctx;
  const asked =
    noted !== undefined && note !== undefined ? reported.get(note) : undefined;
  if (note !== undefined && asked) {
    return { id: note, ...asked };
  }
  const own = [...reported]
    .filter(([, { by, state }]) => by === viewerId && state !== 'sent')
    .pop();
  return own && { id: own[0], ...own[1] };
}

/** "Someone is here who is not on the list", and what became of the note. */
function notOnList(d: Draw): SafeHtml {
  const action = checkinAction(d.view.eventId, 'note');
  const kind = html`<input
      type="hidden"
      name="_csrf"
      value="${d.ctx.csrfToken}"
    /><input type="hidden" name="kind" value="not-on-list" />${
      d.ctx.once
        ? html`<input type="hidden" name="once" value="${d.ctx.once}" />`
        : ''
    }`;
  const { noted } = d.ctx;
  const full =
    noted === 'limit' || d.view.notOnListNotes >= NOT_ON_LIST_NOTES_MAX;
  const shown = noteShown(d);
  const words = shown?.words.get(d.ctx.viewerId);
  const wordsFailed = words ? words === 'failed' : noted === 'add-failed';
  const sending = shown?.state === 'sending' || words === 'sending';
  const failed =
    shown?.state === 'failed' ||
    (noted === 'failed' &&
      d.ctx.about === undefined &&
      d.ctx.note === undefined);
  if (full && (failed || wordsFailed)) {
    return html`<div class="ci-extra">
      <span id="ci-note" class="ci-target"></span>
      <p class="note attn" role="alert">
        The note was not sent. Please message leadership.
      </p>
    </div>`;
  }
  if (shown && !failed && (!full || sending)) {
    // Words go to the event's newest note only, and never to another one
    // than the host is looking at.
    const moved = shown.id !== d.view.newestNote;
    // Which person: the number leadership reads in Discord. A note from
    // before numbers has none.
    const person = shown.person ? `person ${shown.person}` : undefined;
    return html`<div class="ci-extra">
      <span id="ci-note" class="ci-target"></span>
      <div class="note ci-note-box" role="status">
        <p>
          <strong
            >${
              sending
                ? `Thanks. The note${person ? ` about ${person}` : ''} is on its way to leadership.`
                : `Thanks. Leadership has been told${person ? ` about ${person}` : ''}.`
            }</strong
          >
        </p>
        <p>
          Carry on with the event. You do not need to say anything to the
          person.
        </p>
        ${wordsFailed ? notSentLine : ''}
        ${
          moved
            ? html`<p>
                Another person was reported after this one, so no words can be
                added to this note.
              </p>`
            : ''
        }
        ${
          !moved && !full && d.view.noteAdditions < NOTE_ADDITIONS_MAX
            ? html`<form method="post" action="${action}">
                ${kind}<input type="hidden" name="add" value="1" /><input
                  type="hidden"
                  name="note"
                  value="${shown.id}"
                />
                <label class="field"
                  >${person ? `A short note about ${person} (optional)` : 'A short note (optional)'}
                  <input
                    type="text"
                    name="text"
                    maxlength="${NOTE_TEXT_MAX}"
                    autocomplete="off"
                /></label>
                <button type="submit" class="ghost">Add to the note</button>
              </form>`
            : ''
        }
      </div>
      ${
        full
          ? ''
          : html`<form method="post" action="${action}">
              ${kind}<button type="submit" class="ci-quiet">
                Tell leadership about another person
              </button>
            </form>`
      }
    </div>`;
  }
  if (full) {
    return html`<div class="ci-extra">
      <span id="ci-note" class="ci-target"></span>
      <p class="note" role="status">Leadership already has your notes.</p>
    </div>`;
  }
  return html`<div class="ci-extra">
    <span id="ci-note" class="ci-target"></span>
    ${failed ? notSentLine : ''}
    <form method="post" action="${action}">
      ${kind}${
        // The one that did not go: the person keeps their number.
        failed && shown
          ? html`<input type="hidden" name="note" value="${shown.id}" />`
          : ''
      }<button type="submit" class="ci-quiet">
        Someone is here who is not on the list
      </button>
    </form>
    <p class="ci-small muted">
      This sends a quiet note to leadership. You do not need to say anything to
      the person.
    </p>
  </div>`;
}

function unmarkedList(d: Draw): SafeHtml {
  return html`<ul class="ci-names">
    ${leftToMark(d.view, d.ctx.viewerId).map(
      (p) =>
        html`<li><a href="${checkinAnchor(p.memberId)}">${p.name}</a></li>`,
    )}
  </ul>`;
}

function finishCard(d: Draw): SafeHtml | '' {
  const { view } = d;
  if (view.finished) {
    return '';
  }
  if (view.phase === 'open') {
    return html`<section class="card ci-finish">
      <h2 class="ci-h">Finish</h2>
      <p class="ci-help">
        When the event ends at ${clock(view.endsAt)}, mark anyone left and
        finish.
      </p>
      <button type="button" disabled>
        Finish opens at ${clock(view.endsAt)}
      </button>
    </section>`;
  }
  const own = view.unmarked.some((p) => p.memberId === d.ctx.viewerId);
  if (!canFinish(view, d.ctx.viewerId).ok) {
    const n = leftToMark(view, d.ctx.viewerId).length;
    return html`<section class="card ci-finish">
      <h2 class="ci-h">Finish</h2>
      <p>
        <strong>${people(n)} ${n === 1 ? 'is' : 'are'} not marked yet.</strong>
        Nobody is counted as here or as a no-show until you mark them.
      </p>
      ${unmarkedList(d)}
      <button type="button" disabled>Finish when everyone is marked</button>
    </section>`;
  }
  return html`<section class="card ci-finish">
    <h2 class="ci-h">Finish</h2>
    <p class="ci-help">
      ${
        own
          ? 'Everyone you can mark is marked. You are not marked yourself: a co-host or leadership can do that, before or after you finish.'
          : view.total === 1
            ? 'The 1 person is marked.'
            : `All ${view.total} are marked.`
      }
    </p>
    <form method="post" action="${checkinAction(view.eventId, 'finish')}">
      <input type="hidden" name="_csrf" value="${d.ctx.csrfToken}" />
      <button type="submit">Finish check-in</button>
    </form>
  </section>`;
}

const sumBadges = (view: CheckinView) =>
  html`<p class="ci-sum">
    ${badge('ok', `${view.here} here`)}${badge(
      'attn',
      view.noShows === 1 ? '1 no-show' : `${view.noShows} no-shows`,
    )}${view.forgiven > 0 ? badge('neutral', `${view.forgiven} forgiven`) : ''}${
      view.unmarked.length > 0
        ? badge('info', `${view.unmarked.length} not marked`)
        : ''
    }
  </p>`;

/**
 * Ready but hidden, on a finished page too: the page script says here what
 * was not saved, and "Sign in again".
 */
const offlineBox = staticHtml`<div class="note ci-note-box" role="alert" data-ci-offline data-ci-own="box" hidden>
      <span id="ci-not-saved" class="ci-target"></span>
      <p><strong data-ci-offline-title></strong></p>
      <p data-ci-offline-text></p>
      <button type="button" class="ghost" data-ci-retry>Try again</button>
      <button type="button" class="ghost" data-ci-ok="all">OK</button>
    </div>`;

/** Ready but hidden: words typed in the note that were not sent. */
const unsentWords = staticHtml`<div class="note ci-unsent" data-ci-words data-ci-own="words" hidden>
      <span></span>
      <button type="button" class="ghost" data-ci-ok="words">OK</button>
    </div>`;

/**
 * Ready but hidden: stays in sight while the list scrolls, names the person
 * whose mark was refused and links to the row. Not read out by itself: the
 * box at the top is.
 */
const toldBar = staticHtml`<div class="ci-told" data-ci-told data-ci-own="told" hidden>
      <span></span>
      <button type="button" class="ghost" data-ci-ok="one" aria-label="OK, I have seen this">OK</button>
    </div>`;

/** Under the title: the count and the bar, or what Finish recorded. */
function top(d: Draw): SafeHtml {
  const { view, ctx } = d;
  const left = leftToMark(view, ctx.viewerId);
  if (view.finished) {
    return html`<div class="note ci-note-box" role="status">
        <p><strong>Check-in finished. Thank you.</strong></p>
        ${sumBadges(view)}
        <p class="ci-small">
          This is saved on this site. You can change a mark
          ${ctx.via === 'host' && view.forgiving === 'on' ? 'or forgive a no-show ' : ''}until
          ${dayTime(view.closesAt)}.
        </p>
        ${
          left.length > 0
            ? html`<p class="ci-small">
                  ${people(left.length)} ${left.length === 1 ? 'is' : 'are'} on
                  the list and not marked:
                </p>
                ${unmarkedList(d)}`
            : ''
        }
        ${
          ctx.edit || left.length > 0
            ? ''
            : html`<a
                class="button ghost"
                href="${checkinPageUrl(view.eventId, { edit: '1' })}"
                >Change a mark</a
              >`
        }
      </div>
      ${offlineBox}`;
  }
  return html`<p class="ci-status" role="status">
      <span><b>${view.marked} of ${view.total}</b> marked</span>
      <span class="ci-saved" data-ci-saved>${CHECK}Saved</span>
      <span class="ci-unsaved" data-ci-unsaved hidden></span>
    </p>
    <progress
      class="ci-bar"
      max="${view.total}"
      value="${view.marked}"
      aria-hidden="true"
    ></progress>
    ${offlineBox}`;
}

/** One line when the photo store cannot be read: said once, not per person. */
function photosDownLine(view: CheckinView): SafeHtml | '' {
  return view.photosDown
    ? html`<p class="note attn" role="status" data-ci-photos-down>
        Photos cannot be shown right now. You can still mark everyone; nobody is
        recorded as photo-checked until photos are back.
      </p>`
    : '';
}

const header = (view: CheckinView) =>
  html`<h1>Check-in</h1>
    <p class="ci-event">
      <strong>${view.title}</strong
      ><span class="muted"
        >${when(view.startsAt)}${view.venue ? ` · ${view.venue}` : ''}</span
      >
    </p>`;

function meetupLink(view: CheckinView): SafeHtml | '' {
  const href = safeHref(view.eventUrl);
  return href
    ? html`<a
        class="button ghost"
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        >View the event on Meetup</a
      >`
    : '';
}

/** Before check-in opens, or with nobody going: one card and nothing to mark. */
function waitingCard(view: CheckinView): SafeHtml {
  const opens =
    view.phase === 'before'
      ? `Check-in opens ${dayTime(view.opensAt)}, one hour before the start.`
      : '';
  return html`<section class="card">
    ${header(view)}
    ${
      view.total === 0
        ? html`<p><strong>No one is on the list yet.</strong></p>
            <p class="muted">
              People who RSVP on Meetup show up here. ${opens}
            </p>`
        : html`<p><strong>${opens}</strong></p>
            <p class="muted">
              ${people(view.total)} ${view.total === 1 ? 'is' : 'are'} going so
              far.
            </p>`
    }
    ${meetupLink(view)}
  </section>`;
}

const leadershipUnknown = html`Discord did not answer, so we cannot check that
you are on the Leadership Team. You cannot change this now. Please try again in
a minute.`;

function lateTag(view: CheckinView, p: CheckinPerson): SafeHtml | '' {
  return isLateCorrection(view, p.mark)
    ? badge('neutral', 'Late correction')
    : '';
}

/** Here and No-show, and for someone who left the list, taking the mark away. */
function lateForms(d: Draw, p: CheckinPerson): SafeHtml {
  const action = checkinAction(d.view.eventId, 'mark');
  // Plain forms, never the page script's: a refusal is a page that says why.
  return html`<form
      method="post"
      action="${action}"
      class="ci-acts"
      role="group"
      aria-label="${p.name}"
    >
      ${hidden(d, p.memberId)}${seen(p)}${lateAnswers(
        d.view,
        p.memberId,
        d.ctx.viewerId,
      ).map((a) => answerButton(p, a))}
    </form>
    ${
      p.mark?.answer === 'matched'
        ? html`<p class="ci-after ci-full">
            Either answer takes back the photo match made at this event.
          </p>`
        : ''
    }${
      canRemoveLate(d.view, p.memberId, d.ctx.viewerId)
        ? html`<div class="ci-after ci-full">
            <p>
              Removing the mark takes them off this page. It cannot be put back.
            </p>
            <form method="post" action="${action}">
              ${hidden(d, p.memberId)}${seen(p)}<input
                type="hidden"
                name="answer"
                value=""
              /><button
                type="submit"
                class="ghost"
                aria-label="${`Remove the mark for ${p.name}`}"
              >
                Remove the mark
              </button>
            </form>
          </div>`
        : ''
    }`;
}

/** One person whose mark is leadership's to correct (late.ts), for leadership. */
function lateRow(d: Draw, p: CheckinPerson): SafeHtml {
  const { view, ctx } = d;
  const may = lateAnswers(view, p.memberId, ctx.viewerId).length > 0;
  const changing = may && ctx.change === p.memberId;
  return html`<li data-ci-answer="${p.mark?.answer ?? ''}">
    ${checkinTarget(p.memberId)}${avatar(d, p)}
    <div class="ci-who">
      <span class="ci-name">${p.name}</span>
      <span class="ci-tags"
        >${standBadge(p)}${meetupTag(p)}${lateTag(view, p)}${guestTag(p)}</span
      >
    </div>
    ${may && !changing ? changeAnchor(d, p) : ''}${countedLine(p)}${
      p.mark && p.memberId === ctx.viewerId
        ? html`<p class="ci-after ci-full">
            This is you. Someone else on the Leadership Team can change your
            mark.
          </p>`
        : ''
    }${changing ? lateForms(d, p) : ''}${
      may && ctx.marked === p.memberId && p.mark
        ? html`<div class="ci-confirm ci-full" role="status">
            <span
              >${p.name}
              ${MARKED_AS[p.mark.answer]}${
                isLateCorrection(view, p.mark)
                  ? ' This is saved as a late correction.'
                  : ''
              }</span
            >
          </div>`
        : ''
    }${changing ? '' : forgivePart(d, p)}
  </li>`;
}

/** What the closed page says about changing a mark, by who is looking. */
function closedWords(d: Draw): SafeHtml {
  const when_ = `It closed on ${dayTime(d.view.closesAt)}, seven days after the event.`;
  if (d.ctx.corrects === 'yes') {
    return html`<p>
        ${when_} Hosts cannot change a mark any more. You can, as leadership.
      </p>
      <p>
        It is saved as a late correction, with who changed it, when, and what it
        said before. Someone who was not marked stays that way.
        ${staffForgiveLine(d.view)}
      </p>`;
  }
  return d.ctx.corrects === 'unsure'
    ? html`<p>${when_}</p>
        <p>${leadershipUnknown}</p>`
    : html`<p>${when_} You can still see what was marked, but not change it.</p>
        <p>
          ${
            d.view.forgiving === 'off'
              ? 'To correct a mark'
              : 'To forgive a no-show or correct a mark'
          },
          message the Leadership Team on Discord.
        </p>`;
}

/**
 * Past the change window: one list, read-only for everyone but leadership.
 * A phone may still hold marks from before: the page script sends them (a
 * "not sure" still reaches leadership) and says here what was not saved.
 */
function closedCard(d: Draw): SafeHtml {
  const { view } = d;
  const everyone = [...view.photoCheck, ...view.others].sort(
    (a, b) =>
      a.name.localeCompare(b.name, 'en') ||
      a.memberId.localeCompare(b.memberId),
  );
  return html`<section class="card">
    ${header(view)}
    <input type="hidden" name="_csrf" value="${d.ctx.csrfToken}" />
    <div class="note ci-note-box" role="status">
      <p><strong>This check-in is closed.</strong></p>
      ${closedWords(d)}
    </div>
    ${forgiveFailedLine(d)}${offlineBox}${sumBadges(view)}${photosDownLine(view)}${forgivingDownLine(view)}
    <ul class="ci-list ci-cols">
      ${everyone.map((p) => {
        return d.ctx.corrects === 'yes'
          ? lateRow(d, p)
          : html`<li data-ci-answer="${p.mark?.answer ?? ''}">
              ${checkinTarget(p.memberId)}${avatar(d, p)}
              <div class="ci-who">
                <span class="ci-name">${p.name}</span>
                <span class="ci-tags"
                  >${meetupTag(p)}${lateTag(view, p)}${guestTag(p)}</span
                >
              </div>
              ${standBadge(p)}${countedLine(p)}${forgivePart(d, p)}
            </li>`;
      })}
    </ul>
  </section>`;
}

/**
 * People who were marked and then left the going list: shown, never counted.
 * For a host, rows can be landed on only once closed: in an open check-in the
 * page script takes a row's id to mean the person is still on the list.
 * Leadership's rows (`lateRow`) always can: a mark that was refused is then
 * told in the row, where they can correct it.
 */
function leftSection(d: Draw, closed = false): SafeHtml | '' {
  const { view, ctx } = d;
  const { removed } = ctx;
  const gone =
    ctx.corrects === 'yes' &&
    removed !== undefined &&
    ![...view.leftList, ...view.photoCheck, ...view.others].some(
      (p) => p.memberId === removed,
    )
      ? html`<div>
          ${checkinTarget(removed)}
          <p class="note" role="status">The mark was removed.</p>
        </div>`
      : '';
  if (view.leftList.length === 0) {
    return gone === '' ? '' : html`<section class="card">${gone}</section>`;
  }
  return html`<section class="card">
    <span id="ci-left" class="ci-target"></span>
    <h2 class="ci-h">No longer on the list (${view.leftList.length})</h2>
    <p class="ci-help">
      They were marked, and then left the going list on Meetup. They are not
      counted
      above.${
        ctx.corrects === 'yes'
          ? ' You can correct their mark, as leadership.'
          : ''
      }
    </p>
    ${
      ctx.corrects === 'unsure' && view.phase !== 'closed'
        ? html`<p class="ci-help">${leadershipUnknown}</p>`
        : ''
    }${gone}
    <ul class="ci-list">
      ${view.leftList.map((left) => {
        // The photo route serves only people on the going list.
        const p = { ...left, hasPhoto: false };
        return ctx.corrects === 'yes'
          ? lateRow(d, p)
          : html`<li data-ci-answer="${p.mark?.answer ?? ''}">
              ${closed ? checkinTarget(p.memberId) : ''}${avatar(d, p)}
              <div class="ci-who">
                <span class="ci-name">${p.name}</span>
                <span class="ci-tags"
                  >${standBadge(p)}${meetupTag(p)}${lateTag(view, p)}</span
                >
              </div>
              ${countedLine(p)}${forgivePart(d, p)}
            </li>`;
      })}
    </ul>
  </section>`;
}

/**
 * The check-in page for one event (layout: design card D57, option C2).
 * Every control is a plain form post that comes back to this page; the
 * page script (CHECKIN_SCRIPT) only saves marks in place.
 *
 * Nothing here says why photos are checked, and nothing is shown about
 * anyone beyond their name, Meetup photo, guests and today's mark.
 */
export function checkinBody(
  view: CheckinView,
  ctx: CheckinPageContext,
): SafeHtml {
  const d: Draw = {
    view,
    ctx,
    editable:
      (view.phase === 'open' || view.phase === 'after') &&
      (!view.finished || ctx.edit === true || ctx.change !== undefined),
    photoSrc:
      ctx.photoSrc ?? ((memberId) => checkinPhotoUrl(view.eventId, memberId)),
  };
  const leader =
    ctx.via === 'leadership'
      ? html`<p class="ci-small muted">
          You are not a host of this event. You can see and change its check-in
          as leadership.
          ${view.phase === 'after' || view.phase === 'open' ? staffForgiveLine(view) : ''}
        </p>`
      : '';
  // Whom this viewer was not sure about and leadership knows of: a phone may
  // still hold "has not gone yet" from when it answered. Only their own.
  const knows = [...view.doubtsTold]
    .filter(([, by]) => by === ctx.viewerId)
    .map(([memberId]) => memberId)
    .join(' ');
  if (view.phase === 'closed') {
    return html`<div
      data-ci-closed="${
        ctx.corrects === 'yes'
          ? 'As leadership you can change the marks in the list.'
          : 'To change a mark, message leadership.'
      }"
      data-ci-root
      data-ci-event="${view.eventId}"
      data-ci-page="${checkinPath(view.eventId)}"
      data-ci-mark-url="${checkinPath(view.eventId, 'mark')}"
      data-ci-who="${ctx.queueMarker ?? ''}"
      data-ci-knows="${knows}"
    >
      ${closedCard(d)}${leftSection(d, true)}${leader}${toldBar}
    </div>`;
  }
  if (view.phase === 'before' || view.total === 0) {
    return html`<div>
      ${waitingCard(view)}${view.phase === 'before' ? '' : leftSection(d)}${leader}
    </div>`;
  }
  const locked = !d.editable;
  return html`<div
    data-ci-root
    data-ci-event="${view.eventId}"
    data-ci-page="${checkinPath(view.eventId)}"
    data-ci-mark-url="${checkinPath(view.eventId, 'mark')}"
    data-ci-who="${ctx.queueMarker ?? ''}"
    data-ci-knows="${knows}"
  >
    <section class="card">
      ${header(view)}${forgiveFailedLine(d)}${top(d)}${photosDownLine(view)}${forgivingDownLine(view)}${leader}
    </section>
    ${
      view.photoCheck.length > 0
        ? html`<section class="card">
            <h2 class="ci-h">Photo check (${view.photoCheck.length})</h2>
            <p class="ci-help">
              ${
                locked
                  ? 'What you answered.'
                  : 'We have not checked these people against their photo yet. When they arrive, see if they look like it.'
              }
            </p>
            ${forgiveHelp(d, view.photoCheck)}
            <div class="ci-cards">
              ${view.photoCheck.map((p) => photoCard(d, p))}
            </div>
          </section>`
        : ''
    }
    <section class="card">
      <h2 class="ci-h">
        ${view.photoCheck.length > 0 ? 'Everyone else' : 'Everyone'}
        (${view.others.length})
      </h2>
      <p class="ci-help">
        ${
          locked
            ? 'What was marked.'
            : view.phase === 'open' && !view.finished
              ? 'Mark each person Here or No-show. Only a host who opens this page is counted automatically.'
              : 'Mark each person Here or No-show.'
        }
      </p>
      ${forgiveHelp(d, view.photoCheck) === '' ? forgiveHelp(d, view.others) : ''}
      <ul class="ci-list ci-cols">
        ${view.others.map((p) => row(d, p))}
      </ul>
      ${locked ? '' : notOnList(d)}${unsentWords}
    </section>
    ${leftSection(d)}${finishCard(d)}${toldBar}
  </div>`;
}
