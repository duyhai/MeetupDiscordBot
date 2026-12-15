import dayjs from 'dayjs';
import { NO_SHOW_APPEAL_LINK, NO_SHOW_POLICY_LINK } from '../../constants.js';
import { tz } from '../../util/timezone.js';
import { neutralizeMentions } from '../helpers/neutralizeMentions.js';
import { recommendedSuspensionDays } from '../helpers/noShowReport.js';
import { parseUtcDateStrict } from '../helpers/suspensionCsv.js';
import { lastSuspendedDay } from '../helpers/suspensionList.js';
import type { SuspensionRecord } from '../repositories/types.js';

/**
 * Every word members will be messaged lives in this module, for Melissa and
 * Stacey to review. The text is plain: staff copy it into a Meetup or Discord
 * DM. Member-supplied values (names, event titles) pass through
 * neutralizeMentions so pasting never pings anyone; the page escapes the whole
 * text when it renders. The fixed wording has no "@", "<#" or "</".
 */
const SIGNATURE = '1.5 Gen Asians Organizers';

export const feeDollars = (prior: number): number => 10 * 2 ** prior;

export function firstName(memberName: string): string {
  const word = (typeof memberName === 'string' ? memberName : '')
    .trim()
    .split(/\s+/)[0];
  return word ? word : 'there';
}

/** 'September 3, 2026' in the group's timezone. Never renders "Invalid Date". */
const pacificDay = (dateTime: string): string => {
  const parsed = typeof dateTime === 'string' ? dayjs(dateTime) : undefined;
  if (!parsed || !parsed.isValid()) {
    throw new RangeError('dateTime must be a valid date');
  }
  return tz(parsed).format('MMMM D, YYYY');
};

/** Never renders "NaN" days or fees. */
function checkPrior(prior: number): void {
  if (!Number.isInteger(prior) || prior < 0) {
    throw new RangeError('priorSuspensions must be a non-negative integer');
  }
}

/** A stored YYYY-MM-DD (UTC midnight convention) as 'October 30, 2026'. */
const calendarDay = (day: string): string =>
  dayjs.utc(`${day}T00:00:00Z`).format('MMMM D, YYYY');

/**
 * The policy and appeal links, each on its own line with a space before it
 * and nothing after it: Meetup's linkifier takes a touching '.', ',' or ')'
 * into the URL (or cuts it short), which broke these links before. Full
 * https:// addresses, so the "1." of 1.5genasians.org is kept.
 */
const linkLines = (closing: string): string[] => [
  `Our Attendance & No-Show Policy: ${NO_SHOW_POLICY_LINK}`,
  `If you think this was a mistake, you can appeal here: ${NO_SHOW_APPEAL_LINK}`,
  closing,
];

const greeting = (memberName: string): string =>
  neutralizeMentions(firstName(memberName));

export function warningMessage(input: {
  memberName: string;
  event: { title: string; dateTime: string };
  priorSuspensions: number;
  hostWaiver: boolean;
}): string {
  checkPrior(input.priorSuspensions);
  const days = recommendedSuspensionDays(input.priorSuspensions);
  const penalty = input.hostWaiver
    ? `a ${days}-day suspension from the group.`
    : `a ${days}-day suspension from the group and a $${feeDollars(input.priorSuspensions)} admin fee to rejoin, ` +
      'which you can donate to any Asian charity of your choice (or pay to 1.5 Gen Asians).';
  return [
    `Hello ${greeting(input.memberName)}, our records show you RSVP'd to ${neutralizeMentions(input.event.title)} on ` +
      `${pacificDay(input.event.dateTime)} but were marked as a no-show. Cancellations within 48 hours also count ` +
      'as no-shows, so please update your RSVP at least 2 days ahead if your plans change. This is a friendly ' +
      `warning: a second no-show results in ${penalty}`,
    ...linkLines('Thank you!'),
    SIGNATURE,
  ].join('\n');
}

/**
 * The part both suspension messages share: the length, the end date (the
 * last suspended day, lastSuspendedDay's arithmetic) and the fee; callers add the links.
 */
function suspensionTerms(input: {
  priorSuspensions: number;
  hostWaiver: boolean;
  suspendedOn: string;
  days: number;
}): { days: number; endDate: string; fee: string } {
  checkPrior(input.priorSuspensions);
  if (!Number.isInteger(input.days) || input.days <= 0) {
    throw new RangeError('durationDays must be a positive integer');
  }
  const start = parseUtcDateStrict(input.suspendedOn);
  if (start === undefined) {
    throw new RangeError('suspendedOn must be YYYY-MM-DD');
  }
  // lastSuspendedDay reads only these two fields; it is the one place that owns the arithmetic.
  const span: Pick<SuspensionRecord, 'suspendedAt' | 'durationDays'> = {
    suspendedAt: start,
    durationDays: input.days,
  };
  const endDate = calendarDay(lastSuspendedDay(span as SuspensionRecord));
  const fee = input.hostWaiver
    ? ''
    : `Rejoining requires a $${feeDollars(input.priorSuspensions)} admin fee, which you can donate to any Asian ` +
      'charity of your choice (or pay to 1.5 Gen Asians). ';
  return { days: input.days, endDate, fee };
}

/** The next suspension of a case: its counted no-shows, and the length the prior count recommends. */
export function suspensionMessage(input: {
  memberName: string;
  counted: { title: string; dateTime: string }[];
  priorSuspensions: number;
  hostWaiver: boolean;
  /** YYYY-MM-DD, the first day of the suspension. */
  suspendedOn: string;
}): string {
  checkPrior(input.priorSuspensions);
  if (!Array.isArray(input.counted) || input.counted.length === 0) {
    throw new RangeError('counted must list at least one no-show');
  }
  const { days, endDate, fee } = suspensionTerms({
    ...input,
    days: recommendedSuspensionDays(input.priorSuspensions),
  });
  return [
    `Hello ${greeting(input.memberName)}, our records show ${input.counted.length} no-shows:`,
    ...input.counted.map(
      (e) => `- ${neutralizeMentions(e.title)}, ${pacificDay(e.dateTime)}`,
    ),
    '',
    (
      `Under our Attendance & No-Show Policy, you are being suspended from the group for ` +
      `${days} days. Your current RSVPs will be removed. After ${endDate}, you can reapply to join on Meetup. ` +
      fee
    ).trimEnd(),
    ...linkLines('Thank you for understanding.'),
    SIGNATURE,
  ].join('\n');
}

/**
 * A recorded suspension's message, for a suspended card. Everything comes
 * from the record (its date and its own length) and the live records before
 * it (the fee). It lists no no-shows: a rebuild of the open month after the
 * suspension counts only later ones, so the stored report no longer says
 * which events led to it.
 */
export function recordedSuspensionMessage(input: {
  memberName: string;
  priorSuspensions: number;
  hostWaiver: boolean;
  /** YYYY-MM-DD, the record's first day. */
  suspendedOn: string;
  durationDays: number;
}): string {
  const { days, endDate, fee } = suspensionTerms({
    ...input,
    days: input.durationDays,
  });
  return [
    (
      `Hello ${greeting(input.memberName)}, because of your no-shows, under our Attendance & No-Show Policy, ` +
      `you are being suspended from the group for ${days} days. Your current RSVPs will ` +
      `be removed. After ${endDate}, you can reapply to join on Meetup. ${fee}`
    ).trimEnd(),
    ...linkLines('Thank you for understanding.'),
    SIGNATURE,
  ].join('\n');
}
