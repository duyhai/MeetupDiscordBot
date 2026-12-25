import type { EventRsvps } from '../fees/rsvpRead.js';
import {
  HostNoShow,
  NoShowSide,
  hostNoShow,
  isMarked,
  standingOf,
} from './forgive.js';
import {
  CheckinEventState,
  CheckinMark,
  CheckinNoteRecord,
  HostAnswer,
} from './types.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Check-in opens this long before the start. */
export const OPENS_BEFORE_START_MS = HOUR_MS;
/** Marks can be changed for this long after the end; then the page is read-only. */
export const CHANGE_WINDOW_MS = 7 * DAY_MS;
/** An event Meetup gives no length for is taken to run this long. */
export const DEFAULT_EVENT_LENGTH_MS = 3 * HOUR_MS;

/** An event's going list, with when it ends. */
export interface CheckinEvent extends EventRsvps {
  /** The event's id as Meetup gives it back: what check-in stores under. */
  eventId: string;
  endsAt: Date;
  /** Where it is held, as Meetup names it; null when Meetup has none. */
  venue: string | null;
  /**
   * Who Meetup itself has marked, by member id. Used only while marks from
   * both places count; absent when the reader does not say.
   */
  meetupSays?: ReadonlyMap<string, 'no-show' | 'attended'>;
  /** When this read of Meetup began; absent when it may be missing someone. */
  readAt?: Date;
}

export interface CheckinPerson {
  memberId: string;
  name: string;
  /** People they bring: shown as a tag, never asked about. */
  guests: number;
  /** One of the event's hosts or co-hosts. */
  isHost: boolean;
  /** Has a photo on file to compare with. */
  hasPhoto: boolean;
  mark: CheckinMark | null;
  /** A quiet note about them was sent from this event. */
  noted: boolean;
  /** The "host was not sure" note about them was posted. */
  notSureTold: boolean;
  /**
   * What a no-show of theirs comes to. Absent with none, and always while
   * marks from both places do not count or cannot be read.
   */
  noShow?: HostNoShow;
}

export type NoteState = 'sending' | 'sent' | 'failed';

/** A note about somebody who is not on the list. */
export interface ReportedNote {
  /** Which person; none on a note from before numbers. */
  person?: number;
  /** The host it is from. */
  by?: string;
  state: NoteState;
  /** What became of the last words each host added to it. */
  words: ReadonlyMap<string, NoteState>;
}

export type CheckinPhase = 'before' | 'open' | 'after' | 'closed';

export interface CheckinView {
  eventId: string;
  title: string;
  eventUrl: string;
  venue: string | null;
  startsAt: Date;
  endsAt: Date;
  /** When check-in opens, and when marks can no longer be changed. */
  opensAt: Date;
  closesAt: Date;
  phase: CheckinPhase;
  /** Going and not yet checked against their photo, by name. */
  photoCheck: CheckinPerson[];
  /** Everyone else who is going, by name. */
  others: CheckinPerson[];
  /** People who were marked and are no longer on the going list. */
  leftList: CheckinPerson[];
  /** Going people (not their guests), and how many of them are marked. */
  total: number;
  marked: number;
  unmarked: CheckinPerson[];
  here: number;
  /** No-shows that are not forgiven. */
  noShows: number;
  forgiven: number;
  /** The event's hosts by member id, to say who forgave a no-show. */
  hostNames: ReadonlyMap<string, string>;
  /** Whether no-shows can be forgiven here: `down` when that cannot be read. */
  forgiving: 'on' | 'off' | 'down';
  finished: boolean;
  /** "Someone is not on the list" notes sent so far. */
  notOnListNotes: number;
  /** The newest of those notes: the only one words can be added to. */
  newestNote: string | null;
  /** Each of those notes by its id, oldest first, also those that did not go. */
  reported: ReadonlyMap<string, ReportedNote>;
  /** Whose "not sure" note was posted: the member, and the host it is from. */
  doubtsTold: ReadonlyMap<string, string | undefined>;
  /** Times words were added to it. */
  noteAdditions: number;
  /** The photo store could not be read: nobody's photo can be shown now. */
  photosDown: boolean;
}

function stateOfNote(note: CheckinNoteRecord): NoteState {
  if (note.failed) {
    return 'failed';
  }
  return note.sending ? 'sending' : 'sent';
}

function reportedNotes(
  notes: readonly CheckinNoteRecord[],
): Map<string, ReportedNote> {
  const all = notes.filter((note) => note.memberId === null);
  return new Map(
    all
      .filter((note) => note.kind === 'not-on-list')
      .map((note) => [
        note.id,
        {
          person: note.person,
          by: note.by,
          state: stateOfNote(note),
          words: new Map(
            all
              .slice(all.indexOf(note) + 1)
              .filter(
                (added) =>
                  added.kind === 'not-on-list-add' &&
                  added.by !== undefined &&
                  added.person === note.person,
              )
              .map((added) => [added.by ?? '', stateOfNote(added)]),
          ),
        },
      ]),
  );
}

const byName = (a: CheckinPerson, b: CheckinPerson) =>
  a.name.localeCompare(b.name, 'en') || a.memberId.localeCompare(b.memberId);

export const opensAt = (event: Pick<CheckinEvent, 'startsAt'>): Date =>
  new Date(event.startsAt.getTime() - OPENS_BEFORE_START_MS);

export function phaseOf(startsAt: Date, endsAt: Date, now: Date): CheckinPhase {
  const at = now.getTime();
  if (at < startsAt.getTime() - OPENS_BEFORE_START_MS) {
    return 'before';
  }
  if (at < endsAt.getTime()) {
    return 'open';
  }
  return at < endsAt.getTime() + CHANGE_WINDOW_MS ? 'after' : 'closed';
}

/**
 * Everything the page shows, from the going list and what is stored. Pure:
 * no clock but `now`, no store.
 *
 * - Photo check: going, not a host of this event, and not photo-checked
 *   before this event. Someone this event's host answered "matches" for
 *   stays in the section, so the host sees their own answer where they
 *   gave it.
 * - Everyone else: the rest of the going list, hosts included.
 * - Nobody is counted as here or as a no-show without a mark. Once marks
 *   from both places count, a no-show on Meetup is one too.
 */
export function buildCheckinView(input: {
  eventId: string;
  event: CheckinEvent;
  marks: readonly CheckinMark[];
  /** Members already photo-checked. */
  checked: ReadonlySet<string>;
  state: CheckinEventState;
  /** Members with a photo on file. */
  photos: ReadonlySet<string>;
  notes?: readonly CheckinNoteRecord[];
  /** Names for people who left the list, where known. */
  names?: ReadonlyMap<string, string>;
  /** The photo store could not be read just now. */
  photosDown?: boolean;
  /**
   * The answers about this event's no-shows; absent while marks from both
   * places do not count, `down` when that cannot be read just now.
   */
  noShows?: NoShowSide | 'down';
  now: Date;
}): CheckinView {
  const { event, now } = input;
  const side = input.noShows === 'down' ? undefined : input.noShows;
  const marks = new Map(input.marks.map((mark) => [mark.memberId, mark]));
  const notes = (input.notes ?? []).filter((note) => !note.failed);
  const noted = new Set(
    notes
      .filter((note) => !note.sending)
      .map((note) => note.memberId)
      .filter((memberId): memberId is string => memberId !== null),
  );
  const doubtsTold = new Map(
    notes
      .filter((note) => note.kind === 'not-sure' && !note.sending)
      .map((note) => [note.memberId ?? '', note.by]),
  );
  const hosts = new Set(event.hostIds);
  const going = new Set(event.going.map((g) => g.meetupMemberId));
  const person = (
    memberId: string,
    name: string,
    people: number,
  ): CheckinPerson => {
    const mark = marks.get(memberId) ?? null;
    const noShow =
      side &&
      hostNoShow({
        eventId: input.eventId,
        memberId,
        startsAt: event.startsAt,
        answer: mark?.answer ?? null,
        meetup: event.meetupSays?.get(memberId),
        side,
      });
    return {
      memberId,
      name,
      guests: Math.max(0, people - 1),
      isHost: hosts.has(memberId),
      hasPhoto: input.photos.has(memberId),
      mark,
      noted: noted.has(memberId),
      notSureTold: doubtsTold.has(memberId),
      ...(noShow && { noShow }),
    };
  };
  const everyone = event.going.map((g) =>
    person(g.meetupMemberId, g.name, g.people),
  );
  const inPhotoCheck = (p: CheckinPerson) =>
    !p.isHost &&
    (!input.checked.has(p.memberId) ||
      p.mark?.answer === 'matched' ||
      p.mark?.answer === 'not-sure');
  const photoCheck = everyone.filter(inPhotoCheck).sort(byName);
  const others = everyone.filter((p) => !inPhotoCheck(p)).sort(byName);
  const leftList = input.marks
    .filter((mark) => !going.has(mark.memberId))
    .map((mark) =>
      person(mark.memberId, input.names?.get(mark.memberId) ?? 'A member', 1),
    )
    .sort(byName);
  const unmarked = [...photoCheck, ...others].filter((p) => !isMarked(p));
  // Oldest first, as the store gives them.
  const kinds = notes.map((note) => note.kind);
  const standings = everyone.map(standingOf);
  const howMany = (...which: ReturnType<typeof standingOf>[]) =>
    standings.filter((standing) => which.includes(standing)).length;
  return {
    eventId: input.eventId,
    title: event.title,
    eventUrl: event.eventUrl,
    venue: event.venue,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    opensAt: opensAt(event),
    closesAt: new Date(event.endsAt.getTime() + CHANGE_WINDOW_MS),
    phase: phaseOf(event.startsAt, event.endsAt, now),
    photoCheck,
    others,
    leftList,
    total: everyone.length,
    marked: everyone.length - unmarked.length,
    unmarked,
    here: howMany('here', 'were-there'),
    noShows: howMany('no-show'),
    forgiven: howMany('forgiven'),
    hostNames: new Map(event.hosts.map((h) => [h.meetupMemberId, h.name])),
    forgiving: input.noShows === 'down' ? 'down' : input.noShows ? 'on' : 'off',
    finished: input.state.finishedAt !== null,
    notOnListNotes: kinds.filter((kind) => kind === 'not-on-list').length,
    newestNote: notes[kinds.lastIndexOf('not-on-list')]?.id ?? null,
    reported: reportedNotes(input.notes ?? []),
    doubtsTold,
    noteAdditions: kinds
      .slice(kinds.lastIndexOf('not-on-list') + 1)
      .filter((kind) => kind === 'not-on-list-add').length,
    photosDown: input.photosDown === true,
  };
}

/** Someone on the going list, wherever the page shows them. */
export function personOf(
  view: CheckinView,
  memberId: string,
): { person: CheckinPerson; photoCheck: boolean } | undefined {
  const first = view.photoCheck.find((p) => p.memberId === memberId);
  if (first) {
    return { person: first, photoCheck: true };
  }
  const other = view.others.find((p) => p.memberId === memberId);
  return other ? { person: other, photoCheck: false } : undefined;
}

/**
 * The answers a viewer may give for someone on the going list right now.
 * None before check-in opens or once it is closed, and none for the
 * viewer's own row: nobody marks themself, as here or as a no-show,
 * whoever they are. The photo answers only where there is a photo
 * question.
 */
export function allowedAnswers(
  view: CheckinView,
  memberId: string,
  viewerId: string,
): HostAnswer[] {
  const found = personOf(view, memberId);
  if (
    !found ||
    memberId === viewerId ||
    view.phase === 'before' ||
    view.phase === 'closed'
  ) {
    return [];
  }
  return found.photoCheck && found.person.hasPhoto
    ? ['matched', 'not-sure', 'no-show']
    : ['here', 'no-show'];
}

/**
 * The answers a mark may carry: what the page offers now, and what it
 * offered before someone was photo-checked, or stopped being so, away from
 * this event. A page or a phone without signal may still hold the old
 * question, and its answer must not be lost. "Here" records no photo check,
 * so the next host is still asked. Never a photo answer with no photo, or
 * about a host of the event.
 */
export function acceptedAnswers(
  view: CheckinView,
  memberId: string,
  viewerId: string,
): HostAnswer[] {
  const offered = allowedAnswers(view, memberId, viewerId);
  const person = personOf(view, memberId)?.person;
  return offered.length === 0 || !person || person.isHost || !person.hasPhoto
    ? offered
    : ['here', 'matched', 'not-sure', 'no-show'];
}

/**
 * Whether opening the page counts this viewer as here: their own row on the
 * going list, as a host or co-host of the event, with no mark yet, while
 * check-in is open. Opening it after the end is not proof of having been
 * there. The store decides again when it writes: a mark someone took away
 * stays away.
 */
export function countsOnOpening(view: CheckinView, viewerId: string): boolean {
  const own = personOf(view, viewerId)?.person;
  return (
    view.phase === 'open' &&
    !view.finished &&
    own !== undefined &&
    own.isHost &&
    !isMarked(own)
  );
}

/**
 * Whether a mark may be taken away (left unmarked) rather than changed:
 * only while check-in is open or within the change window, and not after
 * Finish, since a finished check-in has an answer for everyone.
 */
export function canUndo(view: CheckinView, memberId: string): boolean {
  return (
    (view.phase === 'open' || view.phase === 'after') &&
    !view.finished &&
    personOf(view, memberId) !== undefined
  );
}

export type FinishRefusal = 'too-early' | 'unmarked' | 'closed' | 'nobody';

/**
 * The people this viewer still has to mark before Finish: everyone
 * unmarked but the viewer, who cannot mark themself.
 */
export function leftToMark(
  view: CheckinView,
  viewerId: string,
): CheckinPerson[] {
  return view.unmarked.filter((p) => p.memberId !== viewerId);
}

/**
 * Finish opens when the event ends, and only once the viewer has marked
 * everyone they can. Their own row does not hold it back (a host who is
 * the only one able to check in could never finish otherwise); it stays
 * unmarked, counted neither as here nor as a no-show, until someone else
 * marks it.
 */
export function canFinish(
  view: CheckinView,
  viewerId: string,
): { ok: true } | { ok: false; reason: FinishRefusal } {
  if (view.phase === 'before' || view.phase === 'open') {
    return { ok: false, reason: 'too-early' };
  }
  if (view.phase === 'closed') {
    return { ok: false, reason: 'closed' };
  }
  if (view.total === 0) {
    return { ok: false, reason: 'nobody' };
  }
  return leftToMark(view, viewerId).length > 0
    ? { ok: false, reason: 'unmarked' }
    : { ok: true };
}
