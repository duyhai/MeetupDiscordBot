/**
 * Pure logic behind the monthly No Show report. The policy encoded here is
 * the group's moderation policy — see the Policy section of
 * docs/superpowers/specs/2026-09-24-monthly-reports-automation-design.md:
 *
 * - Count no-shows from the last 12 months (measured back from today), and
 *   only those after the member's most recent suspension.
 * - 1 countable no-show → warning; 2+ → suspension candidate.
 * - Suspension length: 30 days × 2^(prior suspensions).
 * - Act 3–5 days before the member's next RSVP'd event.
 * - A candidate's upcoming RSVPs are all listed, and any that may involve
 *   payment flagged, so a suspension doesn't cost someone an event they
 *   paid for without a moderator having looked.
 *
 * Every date comparison is by Seattle calendar day: suspensions are stored as
 * date-only values, and an evening event is already the next day in UTC.
 */
import dayjs from 'dayjs';

import { EventSummary } from '../client/meetup/types.js';
import { SuspensionRecord } from '../repositories/types.js';
import { MemberRef } from '../reports/types.js';
import { linkStr } from '../../util/discord.js';
import { tz } from '../../util/timezone.js';
import { utcDateOnly } from './suspensionList.js';

/** An event's (or instant's) calendar day in the group's timezone. */
function localDay(dateTime: string | dayjs.Dayjs): string {
  return tz(dayjs(dateTime)).format('YYYY-MM-DD');
}

/** Only called with the count that survives `countableNoShows`. */
export function classifyNoShowCount(count: number): 'warning' | 'suspension' {
  // A count of zero means there is nothing to act on; classifying it as a
  // warning would warn a member who did nothing wrong.
  if (count < 1) {
    throw new RangeError(
      `classifyNoShowCount needs a count >= 1, got ${count}`,
    );
  }
  return count >= 2 ? 'suspension' : 'warning';
}

export function recommendedSuspensionDays(priorSuspensions: number): number {
  return 30 * 2 ** priorSuspensions;
}

export interface SuspensionHistory {
  priorCount: number;
  /** YYYY-MM-DD of the most recent suspension, if any. */
  lastSuspendedDay?: string;
}

/**
 * Summarises a member's (non-voided) suspension records. Every record counts
 * as prior: the suspension this report leads to will be dated today or
 * later, after all of them.
 */
export function suspensionHistory(
  records: SuspensionRecord[],
): SuspensionHistory {
  if (records.length === 0) {
    return { priorCount: 0 };
  }
  const days = records.map((record) => utcDateOnly(record.suspendedAt));
  return {
    priorCount: records.length,
    lastSuspendedDay: days.sort().at(-1),
  };
}

/** No-shows count only on days strictly after `day`. */
export interface CountingSince {
  day: string;
  reason: 'twelve-months' | 'last-suspension';
}

/**
 * The no-shows that count toward the next action: after 12 months ago and
 * after the most recent suspension (whichever is later), up to today.
 * The no-shows that led to a suspension never count toward the next one.
 */
export function countableNoShows(
  noShows: EventSummary[],
  history: SuspensionHistory,
  now: dayjs.Dayjs,
): { counted: EventSummary[]; since: CountingSince } {
  const twelveMonthsAgo = tz(now).subtract(12, 'month').format('YYYY-MM-DD');
  const since: CountingSince =
    history.lastSuspendedDay !== undefined &&
    history.lastSuspendedDay > twelveMonthsAgo
      ? { day: history.lastSuspendedDay, reason: 'last-suspension' }
      : { day: twelveMonthsAgo, reason: 'twelve-months' };
  const today = localDay(now);
  const byId = new Map(noShows.map((event) => [event.id, event]));
  const counted = [...byId.values()]
    .filter((event) => {
      const day = localDay(event.dateTime);
      return day > since.day && day <= today;
    })
    .sort((a, b) => dayjs(a.dateTime).valueOf() - dayjs(b.dateTime).valueOf());
  return { counted, since };
}

/**
 * The suspension should land at least 3 days before the next event, by
 * Seattle calendar day. Act now once that day has come.
 */
export function actByDate(
  nextEventIso: string,
  now: dayjs.Dayjs,
): { actBy: string; actNow: boolean } {
  const actBy = tz(dayjs(nextEventIso)).subtract(3, 'day').format('YYYY-MM-DD');
  return { actBy, actNow: actBy <= localDay(now) };
}

/** The `events` still ahead of `now`, earliest first. */
export function upcomingEvents(
  events: EventSummary[],
  now: dayjs.Dayjs,
): EventSummary[] {
  return events
    .filter((event) => dayjs(event.dateTime).isAfter(now))
    .sort((a, b) => dayjs(a.dateTime).valueOf() - dayjs(b.dateTime).valueOf());
}

// Most paid events here are settled by Venmo outside Meetup, so the fee
// alone misses them. Deliberately broad: an unmarked paid event is the costly
// mistake, a marked free one ("no need to pay") only costs a second look.
// Matches pay/pays/payment/paid/prepaid, Venmo, Zelle, Cash App and a dollar
// amount, but not "unpaid".
const PAYMENT_MENTION =
  /\b(?:pre-?)?(?:pay|paid)|\bvenmo\w*|\bzelle\b|\bcash ?app\b|\$\s?\d/i;

/**
 * Whether a description mentions paying for the event. Checked a sentence
 * at a time, skipping any that is about parking: a parking cost isn't lost
 * when a member is suspended, so it is no reason to hold one up.
 */
function mentionsPayment(description: string): boolean {
  return description
    .split(/[\n.;!?]+/)
    .some(
      (sentence) =>
        !/\bparking\b/i.test(sentence) && PAYMENT_MENTION.test(sentence),
    );
}

/**
 * Why an event may have cost the member money, if it may have: the fee
 * Meetup lists, or else a mention of paying in the description. Neither
 * shows that this member actually paid.
 */
export function paymentNote(event: EventSummary): string | undefined {
  const fee = event.feeSettings;
  // Number(): not confirmed whether Meetup sends the amount as a number or a
  // string, and one odd value must not fail the whole report.
  const feeAmount = Number(fee?.amount);
  if (fee && Number.isFinite(feeAmount) && feeAmount > 0) {
    const amount = Number.isInteger(feeAmount)
      ? String(feeAmount)
      : feeAmount.toFixed(2);
    return `${
      fee.currency === 'USD' ? `$${amount}` : `${amount} ${fee.currency}`
    } event fee`;
  }
  return mentionsPayment(event.description ?? '')
    ? 'description mentions payment'
    : undefined;
}

export type NoShowTally = Map<
  string,
  { member: MemberRef; events: EventSummary[] }
>;

export function tallyNoShows(
  resultsPerEvent: {
    event: EventSummary;
    rsvps: { member: MemberRef }[];
  }[],
): NoShowTally {
  const tally: NoShowTally = new Map();
  for (const { event, rsvps } of resultsPerEvent) {
    for (const { member } of rsvps) {
      const entry = tally.get(member.id) ?? { member, events: [] };
      entry.events.push(event);
      tally.set(member.id, entry);
    }
  }
  return tally;
}

export interface NoShowCase {
  member: MemberRef;
  /** The countable no-shows, oldest first. */
  counted: EventSummary[];
  since: CountingSince;
  classification: 'warning' | 'suspension';
  priorSuspensions?: number;
  recommendedDays?: number;
  /** Upcoming YES RSVPs in the group, earliest first. */
  upcomingRsvps?: EventSummary[];
  /** YYYY-MM-DD, from the earliest upcoming RSVP. */
  actBy?: string;
  actNow?: boolean;
}

/**
 * A member with month no-shows but none that count any more: they were
 * suspended after them, or (with no `lastSuspendedDay`) they are more than
 * 12 months old.
 */
export interface ClearedMember {
  member: MemberRef;
  lastSuspendedDay?: string;
  /**
   * The month's no-shows, oldest first. Missing from snapshots stored
   * before it was kept.
   */
  events?: EventSummary[];
}

export interface NoShowCases {
  cases: NoShowCase[];
  cleared: ClearedMember[];
  /** No longer in the group, so their history can't be read. */
  departed: MemberRef[];
}

/**
 * Classifies everyone with a no-show in the report month.
 *
 * `noShowsByMember` is each member's own no-show list (undefined when they
 * have left the group). The month's no-shows are merged in, so an event the
 * per-member list happens to omit still counts.
 */
export function buildNoShowCases({
  monthTally,
  noShowsByMember,
  historyByMember,
  now,
}: {
  monthTally: NoShowTally;
  noShowsByMember: Map<string, EventSummary[] | undefined>;
  historyByMember: Map<string, SuspensionHistory>;
  now: dayjs.Dayjs;
}): NoShowCases {
  const result: NoShowCases = { cases: [], cleared: [], departed: [] };
  for (const [memberId, { member, events: monthEvents }] of monthTally) {
    const memberNoShows = noShowsByMember.get(memberId);
    if (memberNoShows === undefined) {
      result.departed.push(member);
      continue;
    }
    const history = historyByMember.get(memberId) ?? { priorCount: 0 };
    const { counted, since } = countableNoShows(
      [...memberNoShows, ...monthEvents],
      history,
      now,
    );
    if (counted.length === 0) {
      result.cleared.push({
        member,
        lastSuspendedDay: history.lastSuspendedDay,
        events: oldestFirst(monthEvents),
      });
      continue;
    }
    const classification = classifyNoShowCount(counted.length);
    result.cases.push({
      member,
      counted,
      since,
      classification,
      ...(classification === 'suspension' && {
        priorSuspensions: history.priorCount,
        recommendedDays: recommendedSuspensionDays(history.priorCount),
      }),
    });
  }
  return result;
}

/** One copy of each event, oldest first. */
function oldestFirst(events: EventSummary[]): EventSummary[] {
  return [...new Map(events.map((event) => [event.id, event])).values()].sort(
    (a, b) => dayjs(a.dateTime).valueOf() - dayjs(b.dateTime).valueOf(),
  );
}

function readableDay(day: string): string {
  return dayjs(day).format('ll');
}

function formatEventLine(event: EventSummary, indent = '    '): string {
  return `${indent}${linkStr(event.title, event.eventUrl)} ${tz(
    dayjs(event.dateTime),
  ).format('LLL')}`;
}

function formatUpcomingLine(event: EventSummary): string {
  const note = paymentNote(event);
  return `${formatEventLine(event, '        ')}${note ? ` — 💵 ${note}` : ''}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function formatCase(noShowCase: NoShowCase): string {
  const { member, counted, since } = noShowCase;
  const reason =
    since.reason === 'last-suspension' ? 'last suspension' : '12 months ago';
  const lines = [
    `**${linkStr(member.name, member.memberUrl)} ID: ${member.id}** — ${
      counted.length
    } no-show${counted.length === 1 ? '' : 's'} since ${since.day} (${reason})`,
  ];
  if (noShowCase.classification === 'suspension') {
    lines.push(
      `    prior suspensions: ${noShowCase.priorSuspensions} → recommended: ${noShowCase.recommendedDays} days`,
    );
    // Headed and indented apart from the upcoming RSVPs, so a past no-show
    // is never mistaken for an event the member is still due at.
    const countedLines = [
      `    No-shows counted (${counted.length}):`,
      ...counted.map((event) => formatEventLine(event, '        ')),
    ];
    const upcoming = noShowCase.upcomingRsvps ?? [];
    const next = upcoming.at(0);
    if (!next || !noShowCase.actBy) {
      lines.push(
        '    no upcoming RSVPs in the group — suspend at any time',
        ...countedLines,
      );
      return lines.join('\n');
    }
    lines.push(
      noShowCase.actNow
        ? `    **ACT NOW** (${next.title}, the next RSVP, is 3 days away or less)`
        : `    act by ${readableDay(noShowCase.actBy)} (aim for 3–5 days before ${
            next.title
          }, the next RSVP)`,
    );
    const mayInvolvePayment = upcoming.filter(paymentNote).length;
    if (mayInvolvePayment > 0) {
      lines.push(
        `    ⚠️ ${plural(
          mayInvolvePayment,
          'upcoming RSVP',
        )} may involve payment — check whether they paid before suspending`,
      );
    }
    lines.push(
      ...countedLines,
      `    Upcoming RSVPs (${upcoming.length}), earliest first:`,
      ...upcoming.map(formatUpcomingLine),
    );
    return lines.join('\n');
  }
  lines.push(...counted.map((event) => formatEventLine(event)));
  return lines.join('\n');
}

/** Shared with the dashboard's month page, so the two read the same. */
export const CLEARED_HEADING = 'Already suspended for these no-shows';
export const CLEARED_EXPLAINER =
  "These members were suspended after these no-shows, so the no-shows can't " +
  'count toward another suspension. Nothing to do for them this month.';
export const TOO_OLD_HEADING = 'More than 12 months old';
export const TOO_OLD_EXPLAINER =
  'These no-shows are too old to count toward a suspension. Nothing to do ' +
  'for them this month.';

/**
 * Cleared members in two groups, so each heading is true of every row:
 * those suspended after the no-shows (with a `lastSuspendedDay`), and those
 * whose no-shows are only too old.
 */
export function splitCleared<T extends { lastSuspendedDay?: unknown }>(
  cleared: T[],
): { suspended: T[]; tooOld: T[] } {
  // A string check, not truthiness: the dashboard reads stored payloads.
  const suspended = (c: T) =>
    typeof c.lastSuspendedDay === 'string' && c.lastSuspendedDay !== '';
  return {
    suspended: cleared.filter(suspended),
    tooOld: cleared.filter((c) => !suspended(c)),
  };
}

/**
 * The member line ("· suspended <day> for:" in the suspended group), then
 * the month's no-shows as the cases list them.
 */
function formatCleared({
  member,
  lastSuspendedDay,
  events = [],
}: ClearedMember): string {
  const name = `${linkStr(member.name, member.memberUrl)} ID: ${member.id}`;
  const head = lastSuspendedDay
    ? `${name} · suspended ${lastSuspendedDay}${events.length ? ' for:' : ''}`
    : name;
  return [head, ...events.map((event) => formatEventLine(event))].join('\n');
}

/**
 * The moderation log's counts for a report run. "Too old to count" only when
 * there are any, as on the dashboard and in the report.
 */
export function noShowLogFields({
  cases,
  cleared,
  departed,
}: NoShowCases): { name: string; value: string; inline: boolean }[] {
  const { suspended, tooOld } = splitCleared(cleared);
  const field = (name: string, value: number) => ({
    name,
    value: String(value),
    inline: true,
  });
  return [
    field(
      'Warnings',
      cases.filter((c) => c.classification === 'warning').length,
    ),
    field(
      'Suspension candidates',
      cases.filter((c) => c.classification === 'suspension').length,
    ),
    field('Already suspended', suspended.length),
    ...(tooOld.length > 0 ? [field('Too old to count', tooOld.length)] : []),
    field('No longer in the group', departed.length),
  ];
}

const PAYMENT_LEGEND =
  '💵 marks an upcoming RSVP whose event appears to cost money (a fee on ' +
  'Meetup, or payment mentioned in the description). It does not mean the ' +
  'member paid, and an unmarked event is not guaranteed free.';

export function formatNoShowReport(
  periodLabel: string,
  { cases, cleared, departed }: NoShowCases,
): string {
  const warnings = cases.filter((c) => c.classification === 'warning');
  const suspensions = cases.filter((c) => c.classification === 'suspension');
  const sections = [
    `**No Show report for ${periodLabel}**`,
    'Counted: no-shows in the last 12 months, after the member’s most recent suspension.',
    PAYMENT_LEGEND,
    `__Warnings (1 no-show): ${warnings.length}__`,
    ...(warnings.length ? [warnings.map(formatCase).join('\n')] : []),
    `__Suspension candidates (2+ no-shows): ${suspensions.length}__`,
    ...(suspensions.length ? [suspensions.map(formatCase).join('\n')] : []),
  ];
  const { suspended, tooOld } = splitCleared(cleared);
  for (const [group, heading, explainer] of [
    [suspended, CLEARED_HEADING, CLEARED_EXPLAINER],
    [tooOld, TOO_OLD_HEADING, TOO_OLD_EXPLAINER],
  ] as const) {
    if (group.length) {
      sections.push(
        `__${heading}: ${group.length}__\n${explainer}`,
        group.map(formatCleared).join('\n'),
      );
    }
  }
  if (departed.length) {
    sections.push(
      `__No longer in the group — not classified: ${departed.length}__`,
      departed
        .map(
          (member) =>
            `${linkStr(member.name, member.memberUrl)} ID: ${member.id}`,
        )
        .join('\n'),
    );
  }
  return sections.join('\n\n');
}

/**
 * Quotes a CSV field per RFC 4180, and defuses values a spreadsheet would
 * run as a formula: moderators edit this file in one before uploading it.
 */
function csvField(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * A ready-to-edit CSV of the suspension candidates, in the format
 * /meetup_record_suspension accepts. `suspended_at` is deliberately blank:
 * the recorder refuses the file until the moderator enters the day each
 * suspension was actually applied, so a guessed date can't be recorded by
 * accident. Returns undefined when nobody is a suspension candidate.
 */
export function formatSuspensionCsv(cases: NoShowCase[]): string | undefined {
  const suspensions = cases.filter((c) => c.classification === 'suspension');
  if (suspensions.length === 0) {
    return undefined;
  }
  const rows = suspensions.map((c) => {
    const upcoming = c.upcomingRsvps ?? [];
    const mayInvolvePayment = upcoming.filter(paymentNote).length;
    // Kept in the notes column: the recorder accepts only its exact header,
    // so a new column would make this file unuploadable.
    const notes = [
      ...(c.actBy ? [`act by ${c.actBy}`] : []),
      ...(upcoming.length
        ? [
            `upcoming RSVPs: ${upcoming.length}${
              mayInvolvePayment
                ? ` (${mayInvolvePayment} may involve payment)`
                : ''
            }`,
          ]
        : []),
      `${c.counted.length} no-shows since ${c.since.day}`,
      `prior suspensions: ${c.priorSuspensions}`,
    ].join('; ');
    return [c.member.id, c.member.name, String(c.recommendedDays), '', notes]
      .map(csvField)
      .join(',');
  });
  return [
    'member_id,member_name,duration_days,suspended_at,notes',
    ...rows,
  ].join('\n');
}
