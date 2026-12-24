import { feedbackGoneBefore } from '../../../src/lib/hostingPath/feedbackKept.js';
import type {
  FeedbackAsk,
  KeptStep,
  NewAsk,
  PostgresFeedbackRepository,
} from '../../../src/lib/repositories/postgresFeedbackRepository.js';

const DAY = 24 * 60 * 60 * 1000;

type Store = Pick<
  PostgresFeedbackRepository,
  | 'startedAt'
  | 'add'
  | 'untold'
  | 'dueReminders'
  | 'claim'
  | 'openFor'
  | 'get'
  | 'answer'
  | 'about'
  | 'answeredSince'
  | 'askAgain'
  | 'progressOf'
  | 'notesFor'
  | 'welcomeStartedAt'
  | 'claimWelcome'
  | 'stepsKept'
  | 'purge'
>;

/** The store's rules, in memory. `rows` is live: tests read and seed it. */
export function memoryFeedbackStore(
  startedAt: Date,
  seed: Partial<FeedbackAsk>[] = [],
  welcomesStarted?: Date,
): {
  store: Store;
  rows: FeedbackAsk[];
  askedAgain: Map<string, Date>;
  welcomeStart: () => Date | undefined;
} {
  let welcomeStart = welcomesStarted;
  const welcomedIds = new Set<string>();
  const kept = new Map<string, Set<KeptStep>>();
  const keep = (memberId: string, step: KeptStep) =>
    kept.set(memberId, (kept.get(memberId) ?? new Set()).add(step));
  const rows: FeedbackAsk[] = [];
  const askedAgain = new Map<string, Date>();
  const open = (a: FeedbackAsk, now: Date) => a.closesAt > now;
  const insert = (a: NewAsk & Partial<FeedbackAsk>) => {
    rows.push({
      id: String(rows.length + 1),
      toldAt: null,
      remindedAt: null,
      answer: null,
      privateNote: null,
      sharedNote: null,
      sharedAt: null,
      answeredAt: null,
      version: 1,
      askedAgain: 0,
      ...a,
    });
  };
  seed.forEach((a) =>
    insert({
      eventId: '900',
      eventTitle: 'Sample noodle night',
      eventAt: new Date('2026-12-22T03:00:00Z'),
      aboutId: '111',
      askedId: '4242',
      closesAt: new Date('2027-01-05T03:00:00Z'),
      ...a,
    }),
  );
  const store: Store = {
    startedAt: async () => startedAt,
    stepsKept: async (memberId) => [...(kept.get(memberId) ?? [])],
    purge: async (now, coHosts) => {
      const cutoff = feedbackGoneBefore(now);
      const gone = rows.filter((r) => r.eventAt < cutoff);
      const answered = new Set(
        rows.filter((r) => r.answer !== null).map((r) => r.aboutId),
      );
      const unanswered = gone
        .map((r) => r.aboutId)
        .filter((id) => !answered.has(id) && !kept.has(id));
      const hosted = unanswered.length > 0 ? await coHosts(unanswered) : [];
      gone
        .filter((r) => r.answer !== null)
        .forEach((r) => keep(r.aboutId, 'feedback'));
      hosted.forEach((id) => keep(id, 'cohost'));
      const left = rows.filter((r) => !gone.includes(r));
      rows.splice(0, rows.length, ...left);
      return gone.length;
    },
    welcomeStartedAt: async (now) => {
      welcomeStart ??= now;
      return welcomeStart;
    },
    claimWelcome: async (memberId) => {
      const first = !welcomedIds.has(memberId);
      welcomedIds.add(memberId);
      return first;
    },
    add: async (asks) => {
      let added = 0;
      asks.forEach((a) => {
        if (
          !rows.some(
            (r) =>
              r.eventId === a.eventId &&
              r.aboutId === a.aboutId &&
              r.askedId === a.askedId,
          )
        ) {
          insert(a);
          added += 1;
        }
      });
      return added;
    },
    untold: async (now) =>
      rows.filter((a) => !a.toldAt && !a.answer && open(a, now)),
    dueReminders: async (now, toldBefore) =>
      rows.filter(
        (a) =>
          a.toldAt &&
          a.toldAt <= toldBefore &&
          !a.remindedAt &&
          !a.answer &&
          open(a, now),
      ),
    claim: async (ids, what, now) =>
      rows
        .filter((a) => ids.includes(a.id) && !a.answer)
        .filter((a) => {
          if (what === 'told') {
            return !a.toldAt;
          }
          return a.toldAt && !a.remindedAt;
        })
        .map((a) => {
          if (what === 'told') {
            a.toldAt = now;
          } else {
            a.remindedAt = now;
          }
          return a.id;
        }),
    openFor: async (askedId, now) =>
      rows.filter((a) => a.askedId === askedId && open(a, now)),
    get: async (id) => rows.find((a) => a.id === id),
    answer: async (id, askedId, seenVersion, input, now) => {
      const a = rows.find((r) => r.id === id);
      if (!a || a.askedId !== askedId || !open(a, now)) {
        return 'closed';
      }
      if (a.version !== seenVersion) {
        return 'stale';
      }
      a.answer = input.answer;
      a.privateNote = input.privateNote;
      if (a.sharedNote === null && input.sharedNote !== null) {
        a.sharedNote = input.sharedNote;
        a.sharedAt = now;
      }
      a.answeredAt = now;
      a.version += 1;
      return 'saved';
    },
    answeredSince: async (since) => {
      const found: { aboutId: string; askedId: string; answeredAt: Date }[] =
        [];
      rows.forEach(({ aboutId, askedId, answeredAt }) => {
        if (answeredAt !== null && answeredAt.getTime() > since.getTime()) {
          found.push({ aboutId, askedId, answeredAt });
        }
      });
      return found.sort(
        (x, y) => y.answeredAt.getTime() - x.answeredAt.getTime(),
      );
    },
    about: async (memberIds) =>
      rows
        .filter((a) => memberIds.includes(a.aboutId))
        .sort((x, y) => y.eventAt.getTime() - x.eventAt.getTime()),
    progressOf: async (memberId) =>
      rows
        .filter((r) => r.aboutId === memberId)
        .sort((a, b) => b.eventAt.getTime() - a.eventAt.getTime())
        .map((r) => ({
          eventTitle: r.eventTitle,
          answered: r.answer !== null,
          closesAt: r.closesAt,
        })),
    notesFor: async (memberId) =>
      rows
        .filter((r) => r.aboutId === memberId && r.sharedNote !== null)
        .sort(
          (a, b) => (b.sharedAt?.getTime() ?? 0) - (a.sharedAt?.getTime() ?? 0),
        )
        .map((r) => ({
          eventTitle: r.eventTitle,
          eventAt: r.eventAt,
          askedId: r.askedId,
          sharedNote: r.sharedNote ?? '',
          sharedAt: r.sharedAt ?? r.eventAt,
        })),
    askAgain: async (id, now) => {
      const a = rows.find((r) => r.id === id);
      if (!a || a.answer) {
        return 'answered';
      }
      if (a.askedAgain >= 2) {
        return 'limit';
      }
      const last = askedAgain.get(id);
      if (last && now.getTime() - last.getTime() < DAY) {
        return 'too-soon';
      }
      askedAgain.set(id, now);
      a.askedAgain += 1;
      a.toldAt = null;
      a.remindedAt = null;
      const until = new Date(now.getTime() + 7 * DAY);
      a.closesAt = a.closesAt > until ? a.closesAt : until;
      return 'asked';
    },
  };
  return { store, rows, askedAgain, welcomeStart: () => welcomeStart };
}
