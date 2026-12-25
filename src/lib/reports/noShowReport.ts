import dayjs from 'dayjs';

import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import { mapWithConcurrency } from '../client/meetup/paginationHelper.js';
import type { EventSummary } from '../client/meetup/types.js';
import { countHostedEvents } from '../helpers/countHostedEvents.js';
import {
  NoShowCases,
  SuspensionHistory,
  buildNoShowCases,
  countableNoShows,
  splitCleared,
  recommendedSuspensionDays,
  suspensionHistory,
  tallyNoShows,
} from '../helpers/noShowReport.js';
import type { NoShowSiteFacts } from '../noShows/facts.js';
import { noShowKey } from '../noShows/merge.js';
import { PostgresSuspensionRepository } from '../repositories/postgresSuspensionRepository.js';
import {
  MonthData,
  ReportWindow,
  attendanceEvidence,
  windowKey,
} from './meetupMonth.js';
import {
  MergedMonth,
  NoShowSourcesMeetup,
  OlderNoShows,
  mergeMonthNoShows,
  mergeOlderNoShows,
} from './noShowSources.js';
import {
  CountedEventRef,
  NoShowCasePayload,
  NoShowPayload,
  PAYLOAD_VERSION,
  toEventRef,
  toMemberRef,
} from './types.js';

// Bounds parallel Meetup requests (one per member) so a busy month doesn't
// fire dozens of paginated requests at once.
const MEETUP_CONCURRENCY = 5;

export type SuspensionHistorySource = Pick<
  PostgresSuspensionRepository,
  'listByMemberIds'
>;
export type NoShowMeetup = Pick<
  GqlMeetupClient,
  'getMemberRsvpEvents' | 'getGroupEvents'
> &
  NoShowSourcesMeetup;

export interface NoShowBuildOptions {
  asOf: Date;
  /**
   * Count only suspensions with suspended_at before this (finished months:
   * suspensionCutoff(period)). Undefined: every live record.
   */
  suspensionCutoff: Date | undefined;
  /** Called only when the month has no-shows. */
  resolveGroupId: () => Promise<string>;
  suspensions: SuspensionHistorySource;
  /**
   * Look up whether each case has hosted a past event (one Meetup call per
   * case). Default true; the slash command passes false, as it never shows
   * the flag. When false, every case has hostedPastEvent: false.
   */
  includeHostFlag?: boolean;
  /**
   * Our own marks and leadership's decisions (openNoShowSiteFacts), merged
   * into the month and into each person's 12 months. Left out, the report is
   * Meetup's alone and has none of the fields that say otherwise; `data` was
   * then read without the excused people.
   */
  siteFacts?: NoShowSiteFacts;
}

/**
 * Classifies everyone with a no-show in the window as of `asOf`. No-shows are
 * cut by instant (an event on asOf's calendar day but after it does not
 * count); suspensions are cut by `suspensionCutoff`, which is a calendar day
 * because suspended_at is stored as UTC midnight. The payload holds nothing
 * live: no upcoming RSVPs, act-by dates, payment marks or descriptions.
 */
export async function buildNoShowReport(
  meetupClient: NoShowMeetup,
  window: ReportWindow,
  data: MonthData,
  options: NoShowBuildOptions,
): Promise<NoShowPayload> {
  const asOfMs = options.asOf.getTime();
  const beforeAsOf = (event: { dateTime: string }) =>
    Date.parse(event.dateTime) < asOfMs;

  const month: MergedMonth | undefined = options.siteFacts
    ? await mergeMonthNoShows(
        meetupClient,
        data,
        options.siteFacts,
        options.asOf,
      )
    : undefined;
  const monthTally = tallyNoShows(
    month
      ? month.counted.map(({ event, member }) => ({
          event,
          rsvps: [{ member }],
        }))
      : data.events.filter(beforeAsOf).map((event) => ({
          event,
          rsvps: (data.rsvps.get(event.id) ?? []).filter(
            (rsvp) => rsvp.status === 'NO_SHOW',
          ),
        })),
  );
  const attendance = attendanceEvidence(data, options.asOf, month?.recorded);
  const noShows = [...monthTally.values()].reduce(
    (sum, entry) => sum + entry.events.length,
    0,
  );

  let result: NoShowCases = { cases: [], cleared: [], departed: [] };
  let historyByMember = new Map<string, SuspensionHistory>();
  let hosted = new Set<string>();
  let older: OlderNoShows | undefined;
  if (monthTally.size > 0) {
    const groupId = await options.resolveGroupId();
    const memberIds = [...monthTally.keys()];
    const [histories, records] = await Promise.all([
      mapWithConcurrency(memberIds, MEETUP_CONCURRENCY, (memberId) =>
        meetupClient.getMemberRsvpEvents(memberId, groupId, {
          rsvpStatus: ['NO_SHOW'],
          eventStatus: ['PAST'],
        }),
      ),
      options.suspensions.listByMemberIds(memberIds, options.suspensionCutoff),
    ]);
    // undefined (left the group) stays undefined; otherwise only no-shows
    // before asOf.
    let noShowsByMember = new Map(
      memberIds.map((id, i) => [id, histories[i]?.filter(beforeAsOf)]),
    );
    if (options.siteFacts) {
      older = await mergeOlderNoShows(
        meetupClient,
        data,
        options.siteFacts,
        options.asOf,
        month,
        noShowsByMember,
      );
      noShowsByMember = older.byMember;
    }
    historyByMember = new Map(
      memberIds.map((id) => [
        id,
        suspensionHistory(records.filter((record) => record.memberId === id)),
      ]),
    );
    result = buildNoShowCases({
      monthTally,
      noShowsByMember,
      historyByMember,
      now: dayjs(options.asOf),
    });
    const caseIds =
      (options.includeHostFlag ?? true)
        ? result.cases.map((c) => c.member.id)
        : [];
    // Counted hosted events only (countHostedEvents): a member whose only
    // hosted events were cancelled or Open Houses gets no fee waiver.
    const hostedCounts = await mapWithConcurrency(
      caseIds,
      MEETUP_CONCURRENCY,
      (hostId) =>
        countHostedEvents(meetupClient, hostId, { before: options.asOf }),
    );
    hosted = new Set(caseIds.filter((_, i) => hostedCounts[i] > 0));
  }

  // Without our own marks there are no sources, and an event is as before.
  const sources = new Map(
    [...(month?.counted ?? []), ...(older?.counted ?? [])].map((c) => [
      noShowKey({ eventId: c.event.id, memberId: c.member.id }),
      c.source,
    ]),
  );
  const countedRef =
    (memberId: string) =>
    (event: EventSummary): CountedEventRef => {
      const source = sources.get(noShowKey({ eventId: event.id, memberId }));
      return { ...toEventRef(event), ...(source && { source }) };
    };

  // An older line is shown where it matters: with a case it could change. An
  // event before that person's last suspension, or more than 12 months ago,
  // counts for nothing whatever leadership says.
  const withCase = new Set(result.cases.map((c) => c.member.id));
  const couldCount = ({
    event,
    member,
  }: {
    event: EventSummary;
    member: { id: string };
  }) =>
    withCase.has(member.id) &&
    countableNoShows(
      [event],
      historyByMember.get(member.id) ?? { priorCount: 0 },
      dayjs(options.asOf),
    ).counted.length > 0;

  const cases = result.cases.map((c): NoShowCasePayload => {
    const prior = historyByMember.get(c.member.id)?.priorCount ?? 0;
    return {
      member: toMemberRef(c.member),
      classification: c.classification,
      counted: c.counted.map(countedRef(c.member.id)),
      since: { day: c.since.day, reason: c.since.reason },
      priorSuspensions: prior,
      recommendedDays: recommendedSuspensionDays(prior),
      hostedPastEvent: hosted.has(c.member.id),
    };
  });
  return {
    version: PAYLOAD_VERSION,
    reportType: 'no_show',
    period: windowKey(window),
    asOf: options.asOf.toISOString(),
    summary: {
      noShows,
      members: monthTally.size,
      warnings: cases.filter((c) => c.classification === 'warning').length,
      suspensionCandidates: cases.filter(
        (c) => c.classification === 'suspension',
      ).length,
      cleared: result.cleared.length,
      clearedTooOld: splitCleared(result.cleared).tooOld.length,
      departed: result.departed.length,
    },
    attendance,
    cases,
    cleared: result.cleared.map(({ member, lastSuspendedDay, events }) => ({
      member: toMemberRef(member),
      ...(lastSuspendedDay !== undefined && { lastSuspendedDay }),
      events: (events ?? []).map(countedRef(member.id)),
    })),
    departed: result.departed.map(toMemberRef),
    ...(month && {
      differences: [
        ...month.differences,
        ...(older?.differences ?? []).filter(couldCount),
      ].map((d) => ({
        event: toEventRef(d.event),
        member: toMemberRef(d.member),
        meetupSays: d.meetupSays,
        siteSays: d.siteSays,
        ...(d.decision && { decision: d.decision }),
      })),
      forgiven: month.forgiven.map((f) => ({
        event: toEventRef(f.event),
        member: toMemberRef(f.member),
        by: f.by,
      })),
      setAside: [
        ...month.setAside,
        ...(older?.setAside ?? []).filter(couldCount),
      ].map((s) => ({
        event: toEventRef(s.event),
        member: toMemberRef(s.member),
        siteSays: s.siteSays,
      })),
      siteRead: month.read,
    }),
  };
}

/**
 * Back to the shape formatNoShowReport/formatSuspensionCsv read (no upcoming
 * RSVPs: the command adds those live).
 */
export function toNoShowCases(payload: NoShowPayload): NoShowCases {
  return {
    cases: payload.cases.map((c) => ({
      member: c.member,
      counted: c.counted,
      since: c.since,
      classification: c.classification,
      // As buildNoShowCases sets them: suspension candidates only.
      ...(c.classification === 'suspension' && {
        priorSuspensions: c.priorSuspensions,
        recommendedDays: c.recommendedDays,
      }),
    })),
    cleared: payload.cleared.map(({ member, lastSuspendedDay, events }) => ({
      member,
      lastSuspendedDay,
      // An older snapshot has none; the report then shows the member line only.
      ...(events !== undefined && { events }),
    })),
    departed: payload.departed,
  };
}
