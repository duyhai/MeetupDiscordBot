/**
 * The dashboard's Add suspension: one record typed by Leadership, written
 * through the same path as /meetup_record_suspension's CSV (recordCsvRows
 * over insertMany, under the member lock with the ban check), so a record
 * from here is the same row, counts the same and is listed the same.
 *
 * Two steps. reviewSuspension checks the form and asks Meetup who the id
 * is, so a mistyped id is caught before anything is written; it writes
 * nothing. recordSuspensionFromForm asks again and records.
 */
import { Logger } from 'tslog';

import { PUBLIC_APP_ORIGIN } from '../../constants.js';
import { withDeadline } from '../../util/deadline.js';
import { looksLikeDiscordId } from '../helpers/discordIdShape.js';
import type { LogEntry } from '../helpers/discordLogger.js';
import { recommendedSuspensionDays } from '../helpers/noShowReport.js';
import {
  RecorderRepository,
  recordCsvRows,
} from '../helpers/recordSuspensions.js';
import { parseUtcDateStrict } from '../helpers/suspensionCsv.js';
import {
  lastSuspendedDay,
  pacificToday,
  utcDateOnly,
} from '../helpers/suspensionList.js';
import { DASHBOARD_PATHS, dashboardPath } from '../reports/dashboardPaths.js';
import type { PostgresBanRepository } from '../repositories/postgresBanRepository.js';
import type { SuspensionRecord } from '../repositories/types.js';
import { postWithoutWaiting } from '../workspace/service.js';
import { FIRST_SUSPENSION_DAY } from './dateEdit.js';

const logger = new Logger({ name: 'suspensionAdd' });

/** Notes are the reason; capped as the other staff reasons are (ban lift, void). */
export const SUSPENSION_NOTES_MAX = 500;
/** Ten years: a sanity cap so a typo cannot overflow the column. */
export const SUSPENSION_DAYS_MAX = 3650;
/** How long each step waits for Meetup's answer before refusing. */
export const SUSPENSION_LOOKUP_MS = 5_000;

export type AddSuspensionCode =
  | 'recorded'
  | 'invalid'
  | 'bad-member-id'
  | 'member-id-looks-like-discord'
  | 'bad-duration'
  | 'bad-date'
  | 'notes-required'
  | 'notes-too-long'
  | 'already-suspended'
  | 'overlaps'
  | 'banned'
  | 'lookup-unavailable';

export interface AddSuspensionDeps {
  now(): Date;
  repository(): Promise<RecorderRepository>;
  bans(): Promise<Pick<PostgresBanRepository, 'activeMemberIds'>>;
  /** The moderation log (logModeration: embed only, no pings); fire and forget. */
  moderationLog(entry: LogEntry): Promise<unknown>;
  /**
   * The member's name when Meetup lists them as a current member of the
   * group, else undefined. Rejects when Meetup cannot answer (no organizer
   * credential, an outage); bounded by SUSPENSION_LOOKUP_MS.
   */
  meetupMemberName(memberId: string): Promise<string | undefined>;
}

/** The form as posted: every field unchecked. */
export interface AddSuspensionInput {
  /** The signed-in Discord user id, never a form field. */
  actor: string;
  /** The caller asked Discord live, for this request: only Leadership gets here. */
  leadershipConfirmed: true;
  memberId: unknown;
  durationDays: unknown;
  suspendedOn: unknown;
  notes: unknown;
}

export interface CheckedSuspension {
  memberId: string;
  durationDays: number;
  /** YYYY-MM-DD. */
  suspendedOn: string;
  /** UTC midnight of suspendedOn, as the CSV stores it. */
  suspendedAt: Date;
  notes: string;
}

/** What the review page shows before anything is written. */
export interface SuspensionReview extends CheckedSuspension {
  /** The last suspended day, inclusive (YYYY-MM-DD). */
  lastDay: string;
  /** Meetup's name for them; undefined when not a current member. */
  memberName: string | undefined;
  /** Live suspensions before this date: the policy's doubling count. */
  priorCount: number;
  /** 30 days × 2^priorCount. */
  expectedDays: number;
  /** An active ban refuses the record (as the CSV import). */
  banned: boolean;
  /** The member's earliest live record sharing a day with this one. */
  conflict?: { id: number; from: string; through: string; covers: boolean };
}

const DISCORD_ID = /^[0-9]{17,20}$/;
/** As Add ban: 1-20 digits, no leading zero. */
const MEMBER_ID = /^[1-9][0-9]{0,19}$/;
/** As the CSV's duration_days: digits only (not Number(): "1e1" is not 10). */
const WHOLE_NUMBER = /^[0-9]{1,6}$/;

/** Length as a person counts it: an emoji's surrogate pair is one. */
export const codePoints = (text: string): number => [...text].length;

/** A text field: a string trimmed with CRLF as LF; anything else (or a NUL) undefined. */
export function formText(value: unknown): string | undefined {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.includes('\u0000')) return undefined;
  return value.replace(/\r\n/g, '\n').trim();
}

/** The form's checks, in field order: the checked values, or the first code. */
export function checkSuspensionForm(
  input: Omit<AddSuspensionInput, 'actor' | 'leadershipConfirmed'>,
  today: string,
):
  | { ok: true; value: CheckedSuspension }
  | { ok: false; code: AddSuspensionCode } {
  const memberId = formText(input.memberId);
  const days = formText(input.durationDays);
  const day = formText(input.suspendedOn);
  const notes = formText(input.notes);
  if (
    memberId === undefined ||
    days === undefined ||
    day === undefined ||
    notes === undefined
  ) {
    return { ok: false, code: 'invalid' };
  }
  if (!MEMBER_ID.test(memberId)) {
    return { ok: false, code: 'bad-member-id' };
  }
  if (looksLikeDiscordId(memberId)) {
    return { ok: false, code: 'member-id-looks-like-discord' };
  }
  const durationDays = Number(days);
  if (
    !WHOLE_NUMBER.test(days) ||
    durationDays < 1 ||
    durationDays > SUSPENSION_DAYS_MAX
  ) {
    return { ok: false, code: 'bad-duration' };
  }
  const suspendedAt = parseUtcDateStrict(day);
  if (suspendedAt === undefined || day < FIRST_SUSPENSION_DAY || day > today) {
    return { ok: false, code: 'bad-date' };
  }
  if (notes === '') {
    return { ok: false, code: 'notes-required' };
  }
  if (codePoints(notes) > SUSPENSION_NOTES_MAX) {
    return { ok: false, code: 'notes-too-long' };
  }
  return {
    ok: true,
    value: { memberId, durationDays, suspendedOn: day, suspendedAt, notes },
  };
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Meetup's answer for the id: `{ name }` (undefined when not a current
 * member), or undefined when Meetup could not answer in time. Nothing is
 * recorded without an answer: as the CSV command, an outage must not pass
 * for "not a member", and the review exists to catch a mistyped id.
 */
async function lookUp(
  deps: AddSuspensionDeps,
  memberId: string,
): Promise<{ name: string | undefined } | undefined> {
  try {
    const name = await withDeadline(SUSPENSION_LOOKUP_MS, () =>
      deps.meetupMemberName(memberId),
    );
    const clean = typeof name === 'string' ? formText(name) : '';
    return { name: clean ? clean : undefined };
  } catch (error: unknown) {
    logger.warn(`Suspension member lookup failed: ${errorClass(error)}`);
    return undefined;
  }
}

const validGate = (input: AddSuspensionInput): boolean =>
  input.leadershipConfirmed === true &&
  typeof input.actor === 'string' &&
  DISCORD_ID.test(input.actor);

const recordDay = (record: SuspensionRecord) => utcDateOnly(record.suspendedAt);

/** Step one: the review, or the code to answer. Writes nothing. */
export async function reviewSuspension(
  deps: AddSuspensionDeps,
  input: AddSuspensionInput,
): Promise<
  { code: 'review'; review: SuspensionReview } | { code: AddSuspensionCode }
> {
  if (!validGate(input)) {
    return { code: 'invalid' };
  }
  const checked = checkSuspensionForm(input, pacificToday(deps.now()));
  if (checked.ok === false) {
    return { code: checked.code };
  }
  const { value } = checked;
  const member = await lookUp(deps, value.memberId);
  if (member === undefined) {
    return { code: 'lookup-unavailable' };
  }
  const [records, bannedIds] = await Promise.all([
    (await deps.repository()).listByMemberId(value.memberId),
    (await deps.bans()).activeMemberIds([value.memberId]),
  ]);
  const lastDay = lastSuspendedDay(value);
  const priorCount = records.filter(
    (r) => r.suspendedAt.getTime() < value.suspendedAt.getTime(),
  ).length;
  // The repository's OVERLAPPING_SQL in memory, for the page; the record
  // step asks again under the member lock.
  const conflict = records
    .filter(
      (r) =>
        recordDay(r) <= lastDay && lastSuspendedDay(r) >= value.suspendedOn,
    )
    .sort((a, b) => a.suspendedAt.getTime() - b.suspendedAt.getTime())[0];
  return {
    code: 'review',
    review: {
      ...value,
      lastDay,
      memberName: member.name,
      priorCount,
      expectedDays: recommendedSuspensionDays(priorCount),
      banned: bannedIds.has(value.memberId),
      ...(conflict && {
        conflict: {
          id: conflict.id,
          from: recordDay(conflict),
          through: lastSuspendedDay(conflict),
          covers: recordDay(conflict) <= value.suspendedOn,
        },
      }),
    },
  };
}

/** `${PUBLIC_APP_ORIGIN}/dashboard/suspensions`. */
const SUSPENSIONS_URL = `${PUBLIC_APP_ORIGIN}${dashboardPath(DASHBOARD_PATHS.suspensions)}`;

/**
 * The moderation-log embed for a record from the dashboard: the record id,
 * member id, dates and length, and the checks the CSV summary reports. Never
 * the name or the notes (as the ban log: staff text often names the
 * member). No content, so nothing pings; logModeration parses no mentions.
 */
export function suspensionAddedEntry(
  record: {
    id: number;
    memberId: string;
    suspendedOn: string;
    lastDay: string;
    durationDays: number;
  },
  actor: string,
  checks: { notInGroup: boolean; expectedDays?: number; priorCount?: number },
): LogEntry {
  const fields: NonNullable<LogEntry['fields']> = [
    { name: 'Member', value: record.memberId },
    { name: 'Dates', value: `${record.suspendedOn} through ${record.lastDay}` },
    { name: 'Length', value: `${record.durationDays} days` },
  ];
  if (checks.expectedDays !== undefined) {
    fields.push({
      name: 'Length to check',
      value: `${checks.expectedDays} days expected (prior suspensions ${checks.priorCount ?? 0})`,
    });
  }
  if (checks.notInGroup) {
    fields.push({
      name: 'Member to check',
      value: 'Not a current member of the group on Meetup',
    });
  }
  return {
    title: 'Suspension recorded',
    description:
      `<@${actor}> recorded suspension #${record.id} on the dashboard.\n` +
      SUSPENSIONS_URL,
    fields,
  };
}

/**
 * Step two: records through recordCsvRows, refusing an overlap under the
 * member lock. A repository error propagates; the route answers it.
 */
export async function recordSuspensionFromForm(
  deps: AddSuspensionDeps,
  input: AddSuspensionInput,
): Promise<{ code: AddSuspensionCode; recordId?: number }> {
  if (!validGate(input)) {
    return { code: 'invalid' };
  }
  const checked = checkSuspensionForm(input, pacificToday(deps.now()));
  if (checked.ok === false) {
    return { code: checked.code };
  }
  const { value } = checked;
  // Asked again, never taken from the form: the stored name is Meetup's.
  const member = await lookUp(deps, value.memberId);
  if (member === undefined) {
    return { code: 'lookup-unavailable' };
  }
  const knownMembers = new Map<string, string>();
  if (member.name !== undefined) {
    knownMembers.set(value.memberId, member.name);
  }
  const outcome = await recordCsvRows(
    await deps.repository(),
    [
      {
        memberId: value.memberId,
        memberName: member.name ?? null,
        durationDays: value.durationDays,
        suspendedAt: value.suspendedAt,
        notes: value.notes,
        rowNumber: 1,
      },
    ],
    knownMembers,
    { refuseOverlapping: true },
  );
  if (outcome.banned.length > 0) {
    return { code: 'banned' };
  }
  const overlap = outcome.overlapping[0];
  if (overlap !== undefined) {
    return {
      code:
        overlap.existing.suspendedAt.getTime() <= value.suspendedAt.getTime()
          ? 'already-suspended'
          : 'overlaps',
    };
  }
  const recorded = outcome.recorded[0];
  if (recorded === undefined) {
    // Same member and date on file (the insert's ON CONFLICT).
    return { code: 'already-suspended' };
  }
  const mismatch = outcome.durationMismatches[0];
  const lastDay = lastSuspendedDay(recorded);
  postWithoutWaiting(
    deps,
    suspensionAddedEntry(
      {
        id: recorded.id,
        memberId: value.memberId,
        suspendedOn: value.suspendedOn,
        lastDay,
        durationDays: value.durationDays,
      },
      input.actor,
      {
        notInGroup: outcome.notInGroup.length > 0,
        ...(mismatch && {
          expectedDays: mismatch.expectedDays,
          priorCount: mismatch.priorCount,
        }),
      },
    ),
  );
  logger.info(`Suspension #${recorded.id} recorded from the dashboard`);
  return { code: 'recorded', recordId: recorded.id };
}
