import dayjs from 'dayjs';

import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import {
  getPaginatedData,
  mapWithConcurrency,
} from '../client/meetup/paginationHelper.js';
import { Event, Rsvp, RsvpFilter } from '../client/meetup/types.js';
import { isCancelledEvent } from '../helpers/countedEvents.js';
import { tz } from '../../util/timezone.js';
import { periodKey, periodStart } from './period.js';
import { AttendanceEvidence } from './types.js';

// Bounds parallel RSVP-fetch fan-outs so a month with many events doesn't
// fire dozens of paginated requests at Meetup simultaneously.
export const RSVP_FETCH_CONCURRENCY = 5;

export const MONTH_RSVP_STATUSES: RsvpFilter['rsvpStatus'] = [
  'ATTENDED',
  'YES',
  'NO_SHOW',
];

/**
 * What the month's read asks for when our own marks are merged in: excused
 * on Meetup does not count, whatever our side says.
 */
export const MERGED_MONTH_RSVP_STATUSES: RsvpFilter['rsvpStatus'] = [
  ...MONTH_RSVP_STATUSES,
  'EXCUSED_ABSENCE',
];

/** month 0 = whole year (slash commands only); a Period is a ReportWindow. */
export interface ReportWindow {
  year: number;
  month: number;
}

/** eventId -> RSVPs with the statuses that were asked for. */
export interface MonthData {
  events: Event[];
  rsvps: Map<string, Rsvp[]>;
}

export async function getEventsYearMonth(
  meetupClient: GqlMeetupClient,
  year: number,
  month: number,
) {
  let startDate = tz(dayjs()).set('year', year).startOf('year');
  let endDate = startDate.endOf('year');
  if (month !== 0) {
    startDate = startDate.set('month', month - 1).startOf('month');
    endDate = startDate.endOf('month');
  }

  return getPaginatedData(async (paginationInput) => {
    const result = await meetupClient.getGroupEvents(paginationInput, {
      // No AUTOSCHED: a recurring series can generate a copy of an event
      // that already exists (same title, time, and hosts), and the copy stays
      // AUTOSCHED instead of becoming PAST. Checked 2026-09-28: all 11
      // past-dated AUTOSCHED events in 2026 were such copies, and no real
      // event was left AUTOSCHED.
      status: ['PAST', 'ACTIVE'],
      afterDateTime: startDate.toISOString(),
      beforeDateTime: endDate.toISOString(),
    });
    return result.groupByUrlname.events;
  });
}

// Whole-year windows (month 0) are for /meetup_get_*_event_stats only; the build job always passes a single month.
export async function fetchMonthData(
  meetupClient: GqlMeetupClient,
  window: ReportWindow,
  rsvpStatus: RsvpFilter['rsvpStatus'] = MONTH_RSVP_STATUSES,
): Promise<MonthData> {
  const events = await getEventsYearMonth(
    meetupClient,
    window.year,
    window.month,
  );
  // One pass per event serves both reports: Hall of Fame counts ATTENDED+YES,
  // the no-show report reads NO_SHOW, and the attendance check reads both.
  const perEvent = await mapWithConcurrency(
    events,
    RSVP_FETCH_CONCURRENCY,
    (event) =>
      getPaginatedData(async (paginationInput) => {
        const result = await meetupClient.getEventRsvps(
          event.id,
          paginationInput,
          { rsvpStatus },
        );
        return result.event.rsvps;
      }),
  );
  return {
    events,
    rsvps: new Map(events.map((event, i) => [event.id, perEvent[i]])),
  };
}

/**
 * The Hall of Fame RSVP count: YES, plus ATTENDED if a host ever marks it.
 * Not a count of who attended (hosts here mark no-shows only); never label
 * it "attended".
 */
export function attendanceCount(rsvps: Rsvp[]): number {
  return rsvps.filter((r) => r.status === 'ATTENDED' || r.status === 'YES')
    .length;
}

/**
 * Past (started before asOf), non-cancelled events with a YES RSVP, and the
 * no-shows on them. ATTENDED is ignored: nothing may rely on it.
 *
 * `recorded`, when our own marks are merged in: event id -> everyone with a
 * no-show recorded in either place, waiting and forgiven ones included. It
 * then replaces Meetup's own, and an event with one is looked at even when
 * nobody has a YES left on it.
 */
export function attendanceEvidence(
  data: MonthData,
  asOf: Date,
  recorded?: ReadonlyMap<string, ReadonlySet<string>>,
): AttendanceEvidence {
  const noShowCounts = data.events
    .filter(
      (e) =>
        Date.parse(e.dateTime) < asOf.getTime() &&
        !isCancelledEvent(e) &&
        ((data.rsvps.get(e.id) ?? []).some((r) => r.status === 'YES') ||
          recorded?.has(e.id) === true),
    )
    .map((e) => {
      if (recorded) {
        return recorded.get(e.id)?.size ?? 0;
      }
      return (data.rsvps.get(e.id) ?? []).filter((r) => r.status === 'NO_SHOW')
        .length;
    });
  return {
    pastEventsWithRsvps: noShowCounts.length,
    eventsWithNoShow: noShowCounts.filter((count) => count > 0).length,
    noShows: noShowCounts.reduce((sum, count) => sum + count, 0),
  };
}

/**
 * True when past events have RSVPs but nobody was marked a no-show. That is
 * unusual, so check that attendance was taken; it does not make the month
 * incomplete.
 */
export function noShowsMissing(e: AttendanceEvidence): boolean {
  return e.pastEventsWithRsvps > 0 && e.noShows === 0;
}

export function windowKey(w: ReportWindow): string {
  return w.month === 0 ? String(w.year) : periodKey(w);
}

export function windowStart(w: ReportWindow): Date {
  return periodStart({ year: w.year, month: w.month === 0 ? 1 : w.month });
}
