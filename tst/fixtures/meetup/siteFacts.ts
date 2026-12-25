import type { NoShowSiteFacts } from '../../../src/lib/noShows/facts.js';
import type {
  LateDrop,
  NoShowDecision,
  NoShowForgiveness,
  SiteAnswer,
} from '../../../src/lib/noShows/merge.js';

export interface FakeSide {
  since?: Date;
  /** event id, member id, answer, and when (default: 2026-09-20). */
  marks?: [string, string, SiteAnswer, string?][];
  decisions?: NoShowDecision[];
  forgiveness?: NoShowForgiveness[];
  lateDrops?: LateDrop[];
  names?: Record<string, string>;
}

/** Our side as openNoShowSiteFacts hands it over, from a list. */
export function fakeSiteFacts(side: FakeSide): NoShowSiteFacts {
  const marks = (side.marks ?? []).map(
    ([eventId, memberId, answer, at = '2026-09-20T03:00:00Z']) => ({
      eventId,
      memberId,
      answer,
      markedAt: new Date(at),
    }),
  );
  const pick = (
    keep: (x: { eventId: string; memberId: string }) => boolean,
  ) => ({
    marks: marks.filter(keep),
    decisions: (side.decisions ?? []).filter(keep),
    forgiveness: (side.forgiveness ?? []).filter(keep),
    lateDrops: (side.lateDrops ?? []).filter(keep),
  });
  return {
    since: side.since ?? new Date('2026-01-01T00:00:00Z'),
    forEvents: async (ids) => {
      const found = pick((x) => ids.includes(x.eventId));
      return {
        ...found,
        seen: {
          marks: `${found.marks.length} marks`,
          allDecisions: (side.decisions ?? []).length,
          allForgiveness: (side.forgiveness ?? []).length,
        },
      };
    },
    forMembers: async (ids) => pick((x) => ids.includes(x.memberId)),
    storedNames: async (ids) =>
      new Map(
        ids.flatMap((id) => {
          return side.names?.[id] ? [[id, side.names[id]] as const] : [];
        }),
      ),
  };
}
