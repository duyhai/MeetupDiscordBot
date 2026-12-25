import crypto from 'node:crypto';

import { Logger } from 'tslog';

import type { LogEntry } from '../helpers/discordLogger.js';
import { checkinNoteLinks } from './noteLinks.js';
import type { CheckinNoteClaim, CheckinNoteKind } from './types.js';

const logger = new Logger({ name: 'checkin' });

/** The sender's own words in a note: at most this many characters. */
export const NOTE_TEXT_MAX = 200;

/** Who sent a note: a host of the event, or leadership looking in. */
export interface NoteSender {
  /** Their Meetup member id. */
  sentBy: string;
  via: 'host' | 'leadership';
}

/**
 * A quiet note to leadership. It carries ids, never an attendee's name, and
 * nothing in it says why anyone is checked.
 */
export type CheckinNote = NoteSender &
  (
    | {
        /** A note, or words added to the sender's newest one. */
        kind: 'not-on-list' | 'not-on-list-add';
        eventId: string;
        eventTitle: string;
        eventUrl: string;
        /** The sender's optional words; empty when they gave none. */
        text: string;
        /**
         * Which person who is not on the list, counted from 1 at this event:
         * a number and nothing else about them. The store gives it.
         */
        person?: number;
      }
    | {
        kind: 'not-sure' | 'pass-on';
        eventId: string;
        eventTitle: string;
        eventUrl: string;
        memberId: string;
      }
  );

const TITLES: Record<CheckinNoteKind, string> = {
  'not-on-list': 'Check-in: someone not on the list',
  'not-on-list-add': 'Check-in: more about someone not on the list',
  'not-sure': 'Check-in: host was not sure about a photo',
  'pass-on': 'Check-in: host has something to pass on',
};

/** A note's words, by who sent it: leadership is never called the host. */
const WORDS: Record<
  NoteSender['via'],
  {
    titles: Record<CheckinNoteKind, string>;
    sender: string;
    saw: string;
    lastLine: string;
  }
> = {
  host: {
    titles: TITLES,
    sender: 'Host',
    saw: 'What the host saw',
    lastLine: 'The host has been told not to confront anyone.',
  },
  leadership: {
    titles: {
      ...TITLES,
      'not-sure': 'Check-in: leadership was not sure about a photo',
      'pass-on': 'Check-in: leadership has something to pass on',
    },
    sender: 'Sent by leadership',
    saw: 'What they saw',
    lastLine: 'They have been told not to confront anyone.',
  },
};

/**
 * A note's title. Leadership tells one person who is not on the list from
 * another by the number, in the first note and in the words added to it;
 * a note with no number (from before they were kept) says "someone".
 */
export function noteTitle(note: CheckinNote): string {
  if (!('text' in note) || note.person === undefined) {
    return WORDS[note.via].titles[note.kind];
  }
  return note.kind === 'not-on-list'
    ? `Check-in: person ${note.person} is not on the list`
    : `Check-in: more about person ${note.person}, who is not on the list`;
}

/**
 * Text someone typed, made safe to show in Discord as plain words:
 *
 * - one line: control characters, zero-width characters, the byte-order
 *   mark and every character that changes the direction of the text
 *   around it (overrides, embeddings, isolates) become a space;
 * - cut to `max` whole characters, so an emoji is kept or dropped and
 *   never left as half a pair;
 * - no backticks, and no markdown that could hide a link or a mention;
 * - an at sign and an opening angle bracket get a zero-width space after
 *   them, so a mention of everyone, of a user or of a channel is shown as
 *   typed and names nobody (the alerts channel already sends with no
 *   mentions allowed; this is the second lock);
 * - a bare link is broken the same way (after "://" is split, and after a
 *   dot that runs straight into the next word), so Discord shows the
 *   address as words and makes nothing to click.
 */
export function plainForDiscord(text: string, max: number): string {
  const oneLine = text
    .replace(
      /[\u0000-\u001f\u007f\u061c\u200b-\u200f\u2028-\u202f\u2060-\u2069\ufeff]+/g,
      ' ',
    )
    .trim();
  return [...oneLine]
    .slice(0, max)
    .join('')
    .trim()
    .replace(/`/g, "'")
    .replace(/[\\*_~|>[\]()#]/g, '\\$&')
    .replace(/[@<]/g, '$&\u200b')
    .replace(/:\/\//g, ':\u200b//')
    .replace(/\.(?=[\p{L}\p{N}])/gu, '.\u200b');
}

export function checkinNoteEntry(note: CheckinNote): LogEntry {
  const words = WORDS[note.via];
  const fields = [
    {
      name: 'Event',
      value: `[${plainForDiscord(note.eventTitle, 200)}](${note.eventUrl})`,
    },
    {
      name: words.sender,
      value: `Meetup member ${note.sentBy}`,
      inline: true,
    },
  ];
  if ('text' in note) {
    const text = plainForDiscord(note.text, NOTE_TEXT_MAX);
    if (text !== '') {
      fields.push({ name: words.saw, value: text });
    }
  } else {
    fields.push({
      name: 'Attendee',
      value: `Meetup member ${note.memberId}`,
      inline: true,
    });
  }
  const open = checkinNoteLinks(note);
  if (open !== undefined) {
    fields.push({ name: 'Open', value: open });
  }
  return { title: noteTitle(note), description: words.lastLine, fields };
}

/**
 * One value for every try of one note, so Discord posts it once when a try
 * went through and its answer was lost. Discord looks back a few minutes
 * only. A hash, so nothing can be read in it. A note about somebody not on
 * the list is known by its number, which a new try keeps; added words by
 * their own id, as several may be about one person.
 */
function nonceOf(note: CheckinNote, id = '', person?: number): string {
  const which =
    'memberId' in note
      ? note.memberId
      : note.kind === 'not-on-list' && person !== undefined
        ? `person ${person}`
        : `note ${id}`;
  return crypto
    .createHash('sha256')
    .update(`checkin:${note.eventId}:${note.kind}:${which}`)
    .digest('base64url')
    .slice(0, 22);
}

export interface CheckinNoteDeps {
  /** The alerts channel: an embed, no content, no mentions. */
  post(entry: LogEntry): Promise<unknown>;
  /** Records the note before it is sent, so one is never sent twice. */
  claim(input: {
    eventId: string;
    kind: CheckinNoteKind;
    memberId: string | null;
    sentBy: string;
  }): Promise<CheckinNoteClaim>;
  /** Records that the note with this id was posted. */
  sent(noteId: string): Promise<unknown>;
  /** Gives a claim back when its note did not go, so it can be sent again. */
  release(noteId: string): Promise<unknown>;
}

export type CheckinNoteOutcome =
  | 'sent'
  | 'already-sent'
  /** The same note is on its way, from another request. */
  | 'sending'
  | 'limit'
  | 'moved'
  | 'not-sent';

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Sends one note, once. A note about a member goes once per event and kind;
 * not-on-the-list notes stop at the store's limit, and so do the words
 * added to one (which are not counted as notes). Words for a note that is
 * not the newest are `moved`, and are not posted.
 *
 * A post that fails or throws is logged (the error's class only), its
 * claim is given back so the note can be sent again, and the answer is
 * `not-sent`: the host is told, never left believing leadership knows.
 * Rejects only when the store cannot say whether the note may go.
 *
 * `id` and `person` are the store's: this note's, or for `already-sent`
 * and `sending` those of the one that went first.
 */
export async function sendCheckinNote(
  deps: CheckinNoteDeps,
  note: CheckinNote,
): Promise<{ sent: CheckinNoteOutcome; id?: string; person?: number }> {
  const { state, id, person } = await deps.claim({
    eventId: note.eventId,
    kind: note.kind,
    // A note with the sender's words is about someone who is not a member here.
    memberId: 'text' in note ? null : note.memberId,
    sentBy: note.sentBy,
  });
  if (state !== 'claimed') {
    return { sent: state === 'already' ? 'already-sent' : state, id, person };
  }
  const settle = async (how: 'sent' | 'release') => {
    // Tried twice: a posted note that is not recorded as posted would be
    // taken for one that was cut off, and go again minutes later.
    for (let left = 1; id !== undefined && left >= 0; left -= 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- one after the other
        await deps[how](id);
        return;
      } catch (error: unknown) {
        logger.warn(
          `Check-in note (${note.kind}) was not recorded as ${how === 'sent' ? 'posted' : 'not posted'}: ${nameOf(error)}`,
        );
      }
    }
  };
  try {
    const numbered = 'text' in note ? { ...note, person } : note;
    const entry = {
      ...checkinNoteEntry(numbered),
      nonce: nonceOf(note, id, person),
    };
    if ((await deps.post(entry)) !== false) {
      await settle('sent');
      return { sent: 'sent', id, person };
    }
    logger.warn(`Check-in note (${note.kind}) was not posted`);
  } catch (error: unknown) {
    logger.warn(
      `Check-in note (${note.kind}) failed to post: ${nameOf(error)}`,
    );
  }
  await settle('release');
  return { sent: 'not-sent', id, person };
}
