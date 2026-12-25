/**
 * The recording logic behind /meetup_record_suspension, kept out of the
 * Discord handler so the rules are testable: which rows are recorded, which
 * are skipped, and which are recorded but flagged for a moderator to check.
 */
import {
  InsertManyOptions,
  SuspensionRecord,
  SuspensionRepository,
} from '../repositories/types.js';
import type { RowRefusal } from '../noShows/suspension.js';
import { recommendedSuspensionDays } from './noShowReport.js';
import { ParsedSuspensionRow } from './suspensionCsv.js';
import { utcDateOnly } from './suspensionList.js';

export type RecorderRepository = Pick<
  SuspensionRepository,
  'countSuspensionsBefore' | 'insertMany' | 'listByMemberId'
>;

/** A recorded row, with the id the insert gave it. */
export type RecordedSuspension = ParsedSuspensionRow & { id: number };

export interface SkippedSuspension {
  memberId: string;
  memberName: string | null;
  suspendedAt: Date;
  rowNumber: number;
  /** The duration the row asked for. */
  durationDays: number;
  /** The live record the row collided with, when it's on file. */
  existing?: { id: number; durationDays: number };
  /**
   * The earlier row in this same file that was recorded with the same
   * member and date. Set instead of `existing`: re-importing the file would
   * record that earlier row again, so it needs different advice.
   */
  repeatsRow?: { rowNumber: number; id: number; durationDays: number };
}

export interface FlaggedMember {
  memberId: string;
  memberName: string | null;
  rowNumber: number;
}

/** A recorded row whose duration isn't 30 days × 2^(prior suspensions). */
export type DurationMismatch = RecordedSuspension & {
  expectedDays: number;
  priorCount: number;
};

export interface RecordOutcome {
  recorded: RecordedSuspension[];
  /** Already on file for that member and date; not recorded again. */
  duplicates: SkippedSuspension[];
  /**
   * Recorded, but not a current member of the group: either a member who
   * has since left (backfill) or a mistyped ID.
   */
  notInGroup: FlaggedMember[];
  /** Recorded as written, but the duration doesn't follow the policy. */
  durationMismatches: DurationMismatch[];
  /**
   * Not recorded: the member has an active ban (Hai, 2026-10-22). Checked
   * under the member lock, so a ban recorded meanwhile is seen.
   */
  banned: FlaggedMember[];
  /**
   * Not recorded: a live record of the member already covers one of its
   * days. Only with `refuseOverlapping` (the dashboard's Add suspension);
   * the CSV import never sets it.
   */
  overlapping: (FlaggedMember & {
    suspendedAt: Date;
    durationDays: number;
    existing: SuspensionRecord;
  })[];
  /**
   * Not recorded: the suspension depends on a no-show that our site and
   * Meetup disagree about, and leadership has not answered. Only for the
   * CSV import; Add suspension is a person's own decision.
   */
  needsAnswer: FlaggedMember[];
  /**
   * Not recorded: too few no-shows count now for a suspension. `open`: one
   * of those that do still waits for an answer.
   */
  tooFew: (FlaggedMember & { open: boolean })[];
  /**
   * Recorded, but dated before a suspension case of theirs that is still
   * open: an older suspension, or a mistyped date.
   */
  beforeCase: RecordedSuspension[];
}

const rowKey = (memberId: string, suspendedAt: Date) =>
  `${memberId}|${suspendedAt.getTime()}`;

/**
 * Records every row in one transaction, as written. `knownMembers` is the
 * group-membership lookup (id -> name): it fills in missing names and flags
 * IDs that aren't current members, but never blocks a row.
 *
 * `refused`: the rows to leave out, by number; `beforeCase`: the ones to
 * name if they are recorded (both from checkRows).
 *
 * Durations are checked against the policy only after inserting, so prior
 * suspensions from earlier-dated rows in the same file count too.
 */
export async function recordCsvRows(
  repo: RecorderRepository,
  rows: ParsedSuspensionRow[],
  knownMembers: Map<string, string>,
  {
    refused = new Map(),
    beforeCase = new Set(),
    ...options
  }: InsertManyOptions & {
    refused?: ReadonlyMap<number, RowRefusal>;
    beforeCase?: ReadonlySet<number>;
  } = {},
): Promise<RecordOutcome> {
  const outcome: RecordOutcome = {
    recorded: [],
    duplicates: [],
    notInGroup: [],
    durationMismatches: [],
    banned: [],
    overlapping: [],
    needsAnswer: [],
    tooFew: [],
    beforeCase: [],
  };
  const allNamed = rows.map((row) => ({
    ...row,
    memberName: row.memberName ?? knownMembers.get(row.memberId) ?? null,
  }));
  const withNames = allNamed.filter((row) => !refused.has(row.rowNumber));
  for (const { memberId, memberName, rowNumber } of allNamed) {
    const refusal = refused.get(rowNumber);
    const flagged = { memberId, memberName, rowNumber };
    if (refusal?.why === 'needs-answer') {
      outcome.needsAnswer.push(flagged);
    } else if (refusal?.why === 'too-few') {
      outcome.tooFew.push({ ...flagged, open: refusal.open });
    }
  }

  const { inserted, banned, overlapping } = await repo.insertMany(
    withNames,
    options,
  );
  const bannedIds = new Set(banned);
  // Each refusal accounts for exactly one row, as each insert does.
  const unclaimedOverlaps = new Map<string, SuspensionRecord[]>();
  for (const { record, existing } of overlapping ?? []) {
    const key = rowKey(record.memberId, record.suspendedAt);
    unclaimedOverlaps.set(key, [
      ...(unclaimedOverlaps.get(key) ?? []),
      existing,
    ]);
  }
  // Each inserted key accounts for exactly one row, so a row repeated within
  // the file is reported as a duplicate rather than recorded twice.
  const unclaimed = new Map(
    inserted.map((record) => [
      rowKey(record.memberId, record.suspendedAt),
      record.id,
    ]),
  );
  const claimedBy = new Map<
    string,
    { rowNumber: number; id: number; durationDays: number }
  >();
  for (const row of withNames) {
    if (bannedIds.has(row.memberId)) {
      outcome.banned.push({
        memberId: row.memberId,
        memberName: row.memberName,
        rowNumber: row.rowNumber,
      });
      continue;
    }
    const key = rowKey(row.memberId, row.suspendedAt);
    const overlap = unclaimedOverlaps.get(key)?.shift();
    if (overlap !== undefined) {
      outcome.overlapping.push({
        memberId: row.memberId,
        memberName: row.memberName,
        rowNumber: row.rowNumber,
        suspendedAt: row.suspendedAt,
        durationDays: row.durationDays,
        existing: overlap,
      });
      continue;
    }
    const insertedId = unclaimed.get(key);
    if (insertedId === undefined) {
      outcome.duplicates.push({
        memberId: row.memberId,
        memberName: row.memberName,
        suspendedAt: row.suspendedAt,
        rowNumber: row.rowNumber,
        durationDays: row.durationDays,
        repeatsRow: claimedBy.get(key),
      });
      continue;
    }
    unclaimed.delete(key);
    claimedBy.set(key, {
      rowNumber: row.rowNumber,
      id: insertedId,
      durationDays: row.durationDays,
    });
    outcome.recorded.push({ ...row, id: insertedId });
    if (beforeCase.has(row.rowNumber)) {
      outcome.beforeCase.push({ ...row, id: insertedId });
    }
    if (!knownMembers.has(row.memberId)) {
      outcome.notInGroup.push({
        memberId: row.memberId,
        memberName: row.memberName,
        rowNumber: row.rowNumber,
      });
    }
    // eslint-disable-next-line no-await-in-loop
    const priorCount = await repo.countSuspensionsBefore(
      row.memberId,
      row.suspendedAt,
    );
    const expectedDays = recommendedSuspensionDays(priorCount);
    if (row.durationDays !== expectedDays) {
      outcome.durationMismatches.push({
        ...row,
        id: insertedId,
        expectedDays,
        priorCount,
      });
    }
  }
  // Look up what each duplicate collided with, so a row whose duration
  // differs from the stored one -- a correction, not a re-import -- isn't
  // dropped silently.
  const onFile = new Map<string, { id: number; durationDays: number }>();
  const onFileDuplicates = outcome.duplicates.filter(
    (d) => d.repeatsRow === undefined,
  );
  const duplicateIds = new Set(onFileDuplicates.map((d) => d.memberId));
  for (const memberId of duplicateIds) {
    // eslint-disable-next-line no-await-in-loop
    for (const record of await repo.listByMemberId(memberId)) {
      onFile.set(rowKey(record.memberId, record.suspendedAt), {
        id: record.id,
        durationDays: record.durationDays,
      });
    }
  }
  for (const duplicate of onFileDuplicates) {
    duplicate.existing = onFile.get(
      rowKey(duplicate.memberId, duplicate.suspendedAt),
    );
  }
  return outcome;
}

function nameSuffix(name: string | null): string {
  return name ? ` (${name})` : '';
}

function rowSuffix(rowNumber: number): string {
  return ` [row ${rowNumber}]`;
}

/** The file disagrees with the record on file -- not the policy check. */
function differsFromFile(skipped: SkippedSuspension): boolean {
  return (
    skipped.existing !== undefined &&
    skipped.existing.durationDays !== skipped.durationDays
  );
}

function differenceSuffix(skipped: SkippedSuspension): string {
  const earlier = skipped.repeatsRow;
  if (earlier) {
    const base = ` — same member and date as row ${earlier.rowNumber}`;
    if (earlier.durationDays === skipped.durationDays) {
      return base;
    }
    return (
      `${base}, recorded as #${earlier.id} with ${earlier.durationDays} days;` +
      ` this row has ${skipped.durationDays} — if this row is right,` +
      ` void #${earlier.id} and upload a CSV with just this row`
    );
  }
  if (!differsFromFile(skipped)) {
    return '';
  }
  const { id, durationDays } = skipped.existing;
  return ` — on file #${id} has ${durationDays} days, this row has ${skipped.durationDays}; void #${id} and re-import to correct`;
}

/**
 * The short reply plus the full detail, which goes out as an attachment so a
 * large backfill can't exceed Discord's 2000-character message cap after
 * the rows are already committed.
 */
export function formatRecordSummary(outcome: RecordOutcome): {
  /** One line of counts, e.g. for the moderation log. */
  result: string;
  content: string;
  body: string;
} {
  const {
    recorded,
    duplicates,
    notInGroup,
    durationMismatches,
    banned,
    overlapping,
    needsAnswer,
    tooFew,
    beforeCase,
  } = outcome;
  const differing = duplicates.filter(differsFromFile).length;
  const repeats = duplicates.filter((d) => d.repeatsRow !== undefined).length;
  const counts = [
    duplicates.length ? `${duplicates.length} already on file` : '',
    differing ? `${differing} differ from the record on file` : '',
    repeats ? `${repeats} repeat another row in the file` : '',
    notInGroup.length ? `${notInGroup.length} not a current member` : '',
    durationMismatches.length
      ? `${durationMismatches.length} duration${
          durationMismatches.length === 1 ? '' : 's'
        } to check`
      : '',
    beforeCase.length
      ? `${beforeCase.length} dated before their open case: check the date`
      : '',
    banned.length ? `${banned.length} refused: member is banned` : '',
    overlapping.length
      ? `${overlapping.length} refused: overlaps a live suspension`
      : '',
    needsAnswer.length
      ? `${needsAnswer.length} refused: a no-show needs an answer first`
      : '',
    tooFew.length ? `${tooFew.length} refused: too few no-shows count now` : '',
  ].filter(Boolean);
  const result = `Recorded ${recorded.length} suspension(s)${
    counts.length ? ` (${counts.join(', ')})` : ''
  }.`;
  const content = `${result} Details in the attachment.`;

  const sections = [
    `Recorded (${recorded.length}):`,
    ...recorded.map(
      (r) =>
        `- ${r.memberId}${nameSuffix(r.memberName)}: ${
          r.durationDays
        } days from ${utcDateOnly(r.suspendedAt)}${
          r.notes ? ` (${r.notes})` : ''
        }${rowSuffix(r.rowNumber)}`,
    ),
  ];
  if (durationMismatches.length) {
    sections.push(
      '',
      `Recorded, but the duration isn't 30 days × 2^(prior suspensions) — check these (${durationMismatches.length}):`,
      ...durationMismatches.map(
        (m) =>
          `- ${m.memberId}${nameSuffix(m.memberName)}: ${
            m.durationDays
          } days recorded, ${m.expectedDays} expected (prior suspensions ${
            m.priorCount
          })${rowSuffix(m.rowNumber)}`,
      ),
    );
  }
  if (notInGroup.length) {
    sections.push(
      '',
      `Recorded, but not a current member of the group — left, or a mistyped ID? (${notInGroup.length}):`,
      ...notInGroup.map(
        (u) =>
          `- ${u.memberId}${nameSuffix(u.memberName)}${rowSuffix(u.rowNumber)}`,
      ),
    );
  }
  if (beforeCase.length) {
    sections.push(
      '',
      `Recorded, but dated before their open case: check the date (${beforeCase.length}):`,
      ...beforeCase.map(
        (b) =>
          `- ${b.memberId}${nameSuffix(b.memberName)}: ${utcDateOnly(
            b.suspendedAt,
          )}${rowSuffix(b.rowNumber)}`,
      ),
    );
  }
  if (duplicates.length) {
    sections.push(
      '',
      `Skipped — already on file for that date, or repeated in this file (${duplicates.length}):`,
      ...duplicates.map(
        (d) =>
          `- ${d.memberId}${nameSuffix(d.memberName)}: ${utcDateOnly(
            d.suspendedAt,
          )}${rowSuffix(d.rowNumber)}${differenceSuffix(d)}`,
      ),
    );
  }
  if (banned.length) {
    // Ids only, in fixed wording: never the name from the file.
    sections.push(
      '',
      `Refused — the member has an active ban (${banned.length}):`,
      ...banned.map(
        (b) => `- member ${b.memberId} is banned${rowSuffix(b.rowNumber)}`,
      ),
    );
  }
  if (overlapping.length) {
    sections.push(
      '',
      `Refused — overlaps a live suspension of the same member (${overlapping.length}):`,
      ...overlapping.map(
        (o) =>
          `- ${o.memberId}: ${utcDateOnly(o.suspendedAt)} overlaps #${
            o.existing.id
          } (${utcDateOnly(o.existing.suspendedAt)}, ${
            o.existing.durationDays
          } days)${rowSuffix(o.rowNumber)}`,
      ),
    );
  }
  if (needsAnswer.length) {
    sections.push(
      '',
      'Refused — our site and Meetup disagree about a no-show this suspension depends on. ' +
        'The Leadership Team needs to answer that first, under "Marks that differ" on the ' +
        `month's no-show workspace page. Then upload the row again (${needsAnswer.length}):`,
      ...needsAnswer.map(
        (n) =>
          `- ${n.memberId}${nameSuffix(n.memberName)}${rowSuffix(n.rowNumber)}`,
      ),
    );
  }
  if (tooFew.length) {
    sections.push(
      '',
      'Refused — too few no-shows count now for a suspension: one was forgiven, ' +
        `decided or changed since the report (${tooFew.length}):`,
      ...tooFew.map(
        (t) =>
          `- ${t.memberId}${nameSuffix(t.memberName)}${rowSuffix(t.rowNumber)}${
            t.open
              ? ' — another one still waits for an answer; even if it counts, that is too few'
              : ''
          }`,
      ),
    );
  }
  return { result, content, body: sections.join('\n') };
}
