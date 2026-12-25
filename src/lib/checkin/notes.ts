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
  return {
    title: words.titles[note.kind],
    description: words.lastLine,
    fields,
  };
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
  }): Promise<CheckinNoteClaim['state']>;
  /** Gives a claim back when its note did not go, so it can be sent again. */
  release(input: {
    eventId: string;
    kind: CheckinNoteKind;
    memberId: string | null;
    sentBy: string;
  }): Promise<unknown>;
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
 */
export async function sendCheckinNote(
  deps: CheckinNoteDeps,
  note: CheckinNote,
): Promise<'sent' | 'already-sent' | 'limit' | 'moved' | 'not-sent'> {
  const claim = {
    eventId: note.eventId,
    kind: note.kind,
    // A note with the sender's words is about someone who is not a member here.
    memberId: 'text' in note ? null : note.memberId,
    sentBy: note.sentBy,
  };
  const claimed = await deps.claim(claim);
  if (claimed !== 'claimed') {
    return claimed === 'already' ? 'already-sent' : claimed;
  }
  try {
    if ((await deps.post(checkinNoteEntry(note))) !== false) {
      return 'sent';
    }
    logger.warn(`Check-in note (${note.kind}) was not posted`);
  } catch (error: unknown) {
    logger.warn(
      `Check-in note (${note.kind}) failed to post: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
  try {
    await deps.release(claim);
  } catch (error: unknown) {
    logger.warn(
      `Check-in note (${note.kind}) claim was not given back: ${error instanceof Error ? error.name : 'Error'}`,
    );
  }
  return 'not-sent';
}
