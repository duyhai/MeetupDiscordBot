/**
 * Host check-in: what a host can say about one person at one event.
 *
 * - `matched`: here, and looks like their Meetup photo. The only answer that
 *   records the member as photo-checked.
 * - `not-sure`: here, but the host was not sure about the photo. They stay
 *   on the photo check for the next host.
 * - `here`: here, with no photo answer (already photo-checked, or no photo
 *   on Meetup to compare with). Never records a photo check.
 * - `no-show`: on the going list and did not come.
 * - `forgiven` and `came-anyway` are kept for people who dropped out late.
 *   The page cannot set them yet: the bot cannot see late drop-outs.
 */
export const CHECKIN_ANSWERS = [
  'matched',
  'not-sure',
  'here',
  'no-show',
  'forgiven',
  'came-anyway',
] as const;
export type CheckinAnswer = (typeof CHECKIN_ANSWERS)[number];

/** The answers a host can give today (see CHECKIN_ANSWERS). */
export const HOST_ANSWERS = ['matched', 'not-sure', 'here', 'no-show'] as const;
export type HostAnswer = (typeof HOST_ANSWERS)[number];

export const isHostAnswer = (value: unknown): value is HostAnswer =>
  typeof value === 'string' &&
  (HOST_ANSWERS as readonly string[]).includes(value);

/** Answers that mean the person came. */
export const CAME_ANSWERS: readonly CheckinAnswer[] = [
  'matched',
  'not-sure',
  'here',
  'came-anyway',
];
export const saysTheyCame = (answer: string): boolean =>
  (CAME_ANSWERS as readonly string[]).includes(answer);

/**
 * A Meetup event id or member id as check-in takes one: digits, no leading
 * zero, so one event or member has exactly one spelling.
 */
export const CHECKIN_ID = /^[1-9][0-9]{0,19}$/;

export type PhotoCheckSource = 'host' | 'backfill' | 'leadership';

export interface CheckinMark {
  eventId: string;
  memberId: string;
  answer: CheckinAnswer;
  /** The Meetup member id of whoever marked it. */
  markedBy: string;
  markedAt: Date;
  /**
   * Nobody pressed anything: a host was counted as here because they
   * opened check-in (`markedBy` is then the host). Absent on every mark a
   * person gave.
   */
  automatic?: true;
}

export interface CheckinEventState {
  eventId: string;
  finishedAt: Date | null;
  finishedBy: string | null;
}

/** A quiet note to leadership that was sent for an event. */
export const NOTE_KINDS = [
  'not-sure',
  'not-on-list',
  /** Words the host added to their newest not-on-the-list note. */
  'not-on-list-add',
  'pass-on',
] as const;
export type CheckinNoteKind = (typeof NOTE_KINDS)[number];

export interface CheckinNoteRecord {
  id: string;
  kind: CheckinNoteKind;
  /** Who the note is about; null for someone who is not on the list. */
  memberId: string | null;
  /** The host it is from. */
  by?: string;
  /** On its way; absent once it is posted. */
  sending?: true;
  /**
   * It did not go, or was cut off on its way. Only notes about somebody not
   * on the list are given back like this: they count toward no limit, and
   * their host is asked to send them again.
   */
  failed?: true;
  /**
   * Someone not on the list: which one, counted from 1 at this event. Words
   * added carry their note's. Absent on notes from before it was kept.
   */
  person?: number;
}

/**
 * Whether a note may be sent. `sending`: the same note is on its way
 * already. `moved`: words for a note that is not the event's newest (any
 * more), so they would read as being about somebody else. `id` is the
 * note's own, the first one's when it was sent already.
 */
export interface CheckinNoteClaim {
  state: 'claimed' | 'sending' | 'already' | 'limit' | 'moved';
  id?: string;
  /** Someone not on the list: which one at this event. */
  person?: number;
}

/** "Someone is here who is not on the list": at most this many notes an event. */
export const NOT_ON_LIST_NOTES_MAX = 5;
/**
 * "Add to the note": at most this many additions to one note. They are not
 * notes, so they never count toward NOT_ON_LIST_NOTES_MAX.
 */
export const NOTE_ADDITIONS_MAX = 3;
