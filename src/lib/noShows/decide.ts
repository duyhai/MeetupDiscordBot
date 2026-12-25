/**
 * Leadership's answers on the workspace page: about marks that differ, and
 * about forgiving a no-show. An answer is saved only when what the person
 * saw still stands: what the month's stored report names, our own mark, and
 * the last answer. What Meetup says is the report's (Meetup is not asked
 * here); if that has changed, the next report asks again.
 */
import type { Period } from '../reports/period.js';
import type { NoShowPayload } from '../reports/types.js';
import type { decideNoShow, forgiveNoShow } from './facts.js';
import { LiveSide, MarkEntry, markEntries } from './marks.js';

export interface MarkAnswerDeps {
  /** The month's stored no-show report; undefined without a readable one. */
  report(period: Period): Promise<unknown>;
  /** liveNoShowSide: undefined while the switch is off. */
  side(eventIds: string[]): Promise<LiveSide | undefined>;
  /** decideNoShow and forgiveNoShow: undefined while the switch is off. */
  decide(
    input: Parameters<typeof decideNoShow>[0],
  ): ReturnType<typeof decideNoShow>;
  forgive(
    input: Parameters<typeof forgiveNoShow>[0],
  ): ReturnType<typeof forgiveNoShow>;
}

interface AnswerInput {
  period: Period;
  eventId: string;
  memberId: string;
  /** What our site said on the page, as the form sent it; only ever compared. */
  siteSaid: string;
  version: number;
  /** The leader's Discord id. */
  by: string;
  /** Set only after this request's own live check passed. */
  leadershipConfirmed: boolean;
}
export interface DecideMarkInput extends AnswerInput {
  counts: boolean;
  /** Compared like siteSaid. */
  meetupSaid: string;
}
export interface ForgiveMarkInput extends AnswerInput {
  forgiven: boolean;
}

export type MarkAnswerCode = 'saved' | 'stale' | 'off' | 'not-leadership';

/** The entry the answer is about; a code when there is none to answer. */
async function entryFor(
  deps: MarkAnswerDeps,
  input: AnswerInput,
): Promise<MarkEntry | Exclude<MarkAnswerCode, 'saved'>> {
  if (input.leadershipConfirmed !== true) {
    return 'not-leadership';
  }
  const payload = (await deps.report(input.period)) as
    NoShowPayload | undefined;
  if (!Array.isArray(payload?.cases)) {
    return 'stale';
  }
  const live = await deps.side([input.eventId]);
  if (live === undefined) {
    return 'off';
  }
  return (
    markEntries(payload, live).find(
      ({ event, member }) =>
        event.id === input.eventId && member.id === input.memberId,
    ) ?? 'stale'
  );
}

const codeOf = (
  outcome: 'saved' | 'same' | 'stale' | 'leadership' | undefined,
): MarkAnswerCode => {
  if (outcome === undefined) {
    return 'off';
  }
  return outcome === 'saved' || outcome === 'same' ? 'saved' : 'stale';
};

export async function decideMark(
  deps: MarkAnswerDeps,
  input: DecideMarkInput,
): Promise<MarkAnswerCode> {
  const entry = await entryFor(deps, input);
  if (typeof entry === 'string') {
    return entry;
  }
  if (entry.decision?.counts === input.counts && !entry.again) {
    // Pressed twice, or another leader was first with the same answer.
    return 'saved';
  }
  if (
    // Forgiven or settled since: there is nothing to decide.
    (entry.now !== 'waiting' && !entry.decision) ||
    entry.meetupSays !== input.meetupSaid ||
    entry.siteNow !== input.siteSaid ||
    entry.version !== input.version
  ) {
    return 'stale';
  }
  return codeOf(
    await deps.decide({
      eventId: input.eventId,
      memberId: input.memberId,
      counts: input.counts,
      meetupSaid: entry.meetupSays,
      siteSaid: entry.siteNow,
      version: input.version,
      decidedBy: input.by,
    }),
  );
}

export async function forgiveMark(
  deps: MarkAnswerDeps,
  input: ForgiveMarkInput,
): Promise<MarkAnswerCode> {
  const entry = await entryFor(deps, input);
  if (typeof entry === 'string') {
    return entry;
  }
  const { forgiveness } = entry;
  if (
    forgiveness?.role === 'leadership' &&
    forgiveness.forgiven === input.forgiven
  ) {
    return 'saved';
  }
  const possible = input.forgiven
    ? entry.now === 'counted'
    : // An excused absence is Meetup's, and can only be changed there.
      entry.now === 'forgiven' && entry.forgivenBy !== 'meetup';
  if (
    !possible ||
    entry.siteNow !== input.siteSaid ||
    entry.version !== input.version
  ) {
    return 'stale';
  }
  return codeOf(
    await deps.forgive({
      eventId: input.eventId,
      memberId: input.memberId,
      forgiven: input.forgiven,
      role: 'leadership',
      by: input.by,
      siteSaid: entry.siteNow,
      version: input.version,
    }),
  );
}
