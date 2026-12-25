import { readSuspensionNow } from '../lib/noShows/suspension.js';
import type { Period } from '../lib/reports/period.js';
import type { DashboardPageDeps } from './routes/dashboardPages.js';
import { isNoShowPayload } from './routes/noShowHistory.js';

/**
 * Why the report's case for a suspension cannot be recorded now, as the
 * code the page answers with: too few count since an answer or a new mark,
 * or it depends on a no-show leadership has yet to answer. Undefined when
 * nothing stands in the way, as with the switch off or a report from Meetup
 * alone. Rejects when that cannot be read, so nobody is suspended on an old
 * count.
 */
export async function suspensionRefusal(
  deps: Pick<DashboardPageDeps, 'noShowMarks' | 'snapshots'>,
  period: Period,
  memberId: string,
): Promise<'marks-changed' | 'needs-answer' | undefined> {
  const { noShowMarks } = deps;
  if (!noShowMarks || !(await noShowMarks.on())) {
    return undefined;
  }
  const payload = (await (await deps.snapshots()).getCurrent('no_show', period))
    ?.payload;
  if (!isNoShowPayload(payload)) {
    return undefined;
  }
  const { standing } = await readSuspensionNow(payload, memberId, (ids) =>
    noShowMarks.live(ids),
  );
  if (standing === 'needs-answer') {
    return standing;
  }
  return standing === 'too-few' ? 'marks-changed' : undefined;
}
