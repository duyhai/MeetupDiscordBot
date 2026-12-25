/**
 * Why a host forgave a no-show, in their own words. Optional, plain text, one
 * line. Only the event's hosts and the Leadership Team may read it: never the
 * person it is about, and it goes into no log, report or Discord message.
 */
export const FORGIVE_REASON_MAX = 200;

/** One line: control characters, line breaks and characters that turn the text around are spaces. */
const oneLine = (text: string): string =>
  text
    .replace(
      /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();

/** What was typed, as it is kept: undefined for nothing. It may be too long (isReason). */
export const reasonOf = (typed: string): string | undefined =>
  oneLine(typed) || undefined;

/** Whether this is a reason as it is kept. */
export const isReason = (text: string): boolean =>
  text !== '' && text.length <= FORGIVE_REASON_MAX && oneLine(text) === text;
