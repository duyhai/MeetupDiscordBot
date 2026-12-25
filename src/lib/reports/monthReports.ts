import { GqlMeetupClient } from '../client/meetup/gqlClient.js';
import type { NoShowSiteFacts } from '../noShows/facts.js';
import { buildHallOfFameReport } from './hallOfFameReport.js';
import {
  MERGED_MONTH_RSVP_STATUSES,
  MONTH_RSVP_STATUSES,
  fetchMonthData,
} from './meetupMonth.js';
import { notThereInMonth } from './noShowSources.js';
import { SuspensionHistorySource, buildNoShowReport } from './noShowReport.js';
import { Period } from './period.js';
import { HallOfFamePayload, NoShowPayload } from './types.js';

export interface MonthReports {
  hallOfFame: HallOfFamePayload;
  noShow: NoShowPayload;
  /**
   * Always true: since the ATTENDED ruling nothing infers incompleteness from
   * attendance (hosts mark no-shows only). Kept, with the source_complete
   * column, for future sources that can be partial.
   */
  sourceComplete: boolean;
}

/** Both reports for one month from a single events-and-RSVPs fetch. */
export async function buildMonthReports(
  meetupClient: GqlMeetupClient,
  period: Period,
  options: {
    asOf: Date;
    suspensionCutoff: Date | undefined;
    groupId: string;
    suspensions: SuspensionHistorySource;
    /** Our own marks; left out, the month is Meetup's alone. */
    siteFacts?: NoShowSiteFacts;
  },
): Promise<MonthReports> {
  const data = await fetchMonthData(
    meetupClient,
    period,
    options.siteFacts ? MERGED_MONTH_RSVP_STATUSES : MONTH_RSVP_STATUSES,
  );
  const hallOfFame = await buildHallOfFameReport(
    meetupClient,
    period,
    data,
    options.asOf,
    options.siteFacts &&
      (await notThereInMonth(data, options.siteFacts, options.asOf)),
  );
  const noShow = await buildNoShowReport(meetupClient, period, data, {
    asOf: options.asOf,
    suspensionCutoff: options.suspensionCutoff,
    resolveGroupId: () => Promise.resolve(options.groupId),
    suspensions: options.suspensions,
    siteFacts: options.siteFacts,
  });
  return {
    hallOfFame,
    noShow,
    sourceComplete: true,
  };
}
