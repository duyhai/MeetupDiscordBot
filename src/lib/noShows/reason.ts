/**
 * Why a host forgave a no-show, in their own words. Optional, plain text, one
 * line. Only the event's hosts and the Leadership Team may read it: never the
 * person it is about, and it goes into no log, report or Discord message.
 */
export const FORGIVE_REASON_MAX = 200;

/**
 * Characters of no width that nothing needs. The two joiners (U+200C, U+200D)
 * stay inside a reason: some emoji and scripts are written with them.
 */
const NO_WIDTH = /[\u061c\u180e\u200b\u2060-\u2064\ufeff]+/gu;
/** Spaces and joiners at either end. */
const ENDS = /^(?:\s|\u200c|\u200d)+|(?:\s|\u200c|\u200d)+$/gu;

/**
 * One line: characters of no width go; control characters, line breaks and
 * characters that turn the text around are spaces.
 */
const oneLine = (text: string): string =>
  text
    .replace(NO_WIDTH, '')
    .replace(
      /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .replace(ENDS, '');

/** Whether anything in it can be seen. U+2800 is a blank that is no space. */
const isVisible = (text: string): boolean =>
  text.replace(/[\p{Default_Ignorable_Code_Point}\s\u2800]+/gu, '') !== '';

/** What was typed, as it is kept: undefined for nothing. It may be too long (isReason). */
export const reasonOf = (typed: string): string | undefined => {
  const text = oneLine(typed);
  return isVisible(text) ? text : undefined;
};

/** Whether this is a reason as it is kept. */
export const isReason = (text: string): boolean =>
  isVisible(text) &&
  text.length <= FORGIVE_REASON_MAX &&
  oneLine(text) === text;
