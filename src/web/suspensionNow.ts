import { caseNow, markEntries, markEventIds } from '../lib/noShows/marks.js';
import type { Period } from '../lib/reports/period.js';
import type { DashboardPageDeps } from './routes/dashboardPages.js';
import { isNoShowPayload } from './routes/noShowHistory.js';

/**
 * Whether the report's case for a suspension still stands with the no-shows
 * forgiven or decided since it was built. True when nothing can have taken
 * it away: the switch is off, or the report is from Meetup alone. Rejects
 * when that cannot be read, so nobody is suspended on an old count.
 */
export async function suspensionStillStands(
  deps: Pick<DashboardPageDeps, 'noShowMarks' | 'snapshots'>,
  period: Period,
  memberId: string,
): Promise<boolean> {
  const { noShowMarks } = deps;
  if (!noShowMarks || !(await noShowMarks.on())) {
    return true;
  }
  const payload = (await (await deps.snapshots()).getCurrent('no_show', period))
    ?.payload;
  if (!isNoShowPayload(payload) || !payload.siteRead) {
    return true;
  }
  const theirs = <T extends { member?: { id?: unknown } }>(list: T[] = []) =>
    list.filter((x) => x?.member?.id === memberId);
  const mine = {
    ...payload,
    cases: theirs(payload.cases),
    differences: theirs(payload.differences),
    forgiven: theirs(payload.forgiven),
  };
  const [noShowCase] = mine.cases;
  if (noShowCase?.classification !== 'suspension') {
    return true;
  }
  const live = await noShowMarks.live(markEventIds(mine));
  return (
    live === undefined ||
    caseNow(noShowCase, markEntries(mine, live), payload.siteRead.eventIds)
      .classification === 'suspension'
  );
}
