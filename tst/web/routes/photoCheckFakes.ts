import { vi } from 'vitest';

import type { LogEntry } from '../../../src/lib/helpers/discordLogger.js';
import { photoPrint } from '../../../src/lib/photoBackfill/seenPhotos.js';
import {
  KNOWN_PEOPLE_RULES,
  PersonFacts,
  RefusedPerson,
  SavedBatch,
  SavedPerson,
  leftOutReasons,
} from '../../../src/lib/photoBackfill/types.js';
import type {
  PhotoCheckDeps,
  PhotoCheckStore,
} from '../../../src/web/routes/photoChecks.js';

/** Begins like a PNG, so it is served as one; `drawn` tells two apart. */
export const pngOf = (drawn: string): Buffer =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(drawn),
  ]);

export const samplePerson = (
  n: number,
  over: Partial<PersonFacts> = {},
): PersonFacts => ({
  memberId: String(1000 + n),
  name: `Sample Person ${n}`,
  events: Math.max(1, 200 - n),
  lastEvent: new Date('2026-09-13T02:00:00Z'),
  onFile: true,
  hasPhoto: true,
  photoOnMeetup: true,
  photoChecked: false,
  banned: false,
  suspended: false,
  notSureAt: null,
  ...over,
});

/**
 * The store in memory, deciding as PostgresPhotoBackfillRepository does
 * (which has its own tests), over made-up people in list order.
 */
export function photoCheckWorld(
  people: PersonFacts[],
  options: {
    photoOf?: (memberId: string) => Buffer;
    isLinked?: (leaderDiscordId: string) => boolean;
  } = {},
) {
  const facts = new Map(people.map((p) => [p.memberId, p]));
  const photos = new Map(
    people
      .filter((p) => p.hasPhoto)
      .map((p) => [
        p.memberId,
        options.photoOf?.(p.memberId) ?? pngOf(p.memberId),
      ]),
  );
  /** Who left the group on Meetup, which our own records do not know. */
  const gone = new Set<string>();
  const batches: { batch: SavedBatch; people: SavedPerson[] }[] = [];
  const prints = (ids: readonly string[]) =>
    new Map(
      ids.flatMap((id) => {
        const bytes = photos.get(id);
        return bytes ? [[id, photoPrint(bytes)] as const] : [];
      }),
    );
  /** Who each leader left out of a save, by the leader's Discord id. */
  const leftOut = new Map<string, Set<string>>();
  const leftOutOf = (leader: string) => {
    const mine = leftOut.get(leader) ?? new Set<string>();
    leftOut.set(leader, mine);
    return mine;
  };
  const undo = (
    batchId: number,
    memberId: string | undefined,
    by: { at: Date; byDiscord: string },
  ) => {
    const found = batches.find(({ batch }) => batch.id === batchId);
    const mine = found?.people.filter(
      (p) => memberId === undefined || p.memberId === memberId,
    );
    if (!found || !mine || mine.length === 0) {
      return { kind: 'not-found' as const };
    }
    const standing = mine.filter((p) => p.state === 'marked');
    if (found.batch.undone || standing.length === 0) {
      return { kind: 'already-undone' as const };
    }
    const removed: string[] = [];
    const keptAsHostCheck: string[] = [];
    standing.forEach((p) => {
      const matched = matchedAtDoor.has(p.memberId);
      p.state = matched ? 'host-check' : 'undone';
      p.undone = by;
      (matched ? keptAsHostCheck : removed).push(p.memberId);
      const person = facts.get(p.memberId);
      if (person && !matched) {
        person.photoChecked = false;
      }
    });
    found.batch.stillMarked -= standing.length;
    if (memberId !== undefined) {
      removed.forEach((id) => leftOutOf(by.byDiscord).add(id));
    }
    if (memberId === undefined) {
      found.batch.undone = by;
    }
    return { kind: 'undone' as const, removed, keptAsHostCheck };
  };
  /** People a host matched at the door after they were marked. */
  const matchedAtDoor = new Set<string>();
  const store = {
    rules: KNOWN_PEOPLE_RULES,
    activePeople: vi.fn(async () => people),
    eventsRead: vi.fn<PhotoCheckStore['eventsRead']>(async () => 1),
    peopleById: vi.fn(async (ids: readonly string[]) =>
      people.filter((p) => ids.includes(p.memberId)),
    ),
    photoPrints: vi.fn(async (ids: readonly string[]) => prints(ids)),
    save: vi.fn<PhotoCheckStore['save']>(async (input) => {
      if (options.isLinked?.(input.leaderDiscordId) === false) {
        return { kind: 'not-linked' };
      }
      const now = prints(input.memberIds);
      const marked: string[] = [];
      const alreadyChecked: string[] = [];
      const refused: RefusedPerson[] = [];
      input.memberIds.forEach((memberId) => {
        const person = facts.get(memberId);
        const reasons: RefusedPerson['reasons'] = person
          ? leftOutReasons(person, input.inGroup.has(memberId))
          : ['not-on-our-list'];
        const print = input.seenPhotos.get(memberId);
        if (reasons.length === 0 && print === undefined) {
          reasons.push('photo-not-seen');
        } else if (reasons.length === 0 && print !== now.get(memberId)) {
          reasons.push('photo-changed');
        }
        if (reasons.length === 0) {
          marked.push(memberId);
        } else if (reasons[0] === 'already-checked') {
          alreadyChecked.push(memberId);
        } else {
          refused.push({
            memberId,
            reasons,
            notSureAt: person?.notSureAt ?? null,
          });
        }
      });
      if (refused.length > 0) {
        return { kind: 'dropped-off', people: refused };
      }
      if (marked.length === 0) {
        return { kind: 'nothing-new', alreadyChecked };
      }
      const batchId = batches.length + 1;
      batches.push({
        batch: {
          id: batchId,
          savedByDiscord: input.leaderDiscordId,
          savedAt: input.now,
          people: marked.length,
          stillMarked: marked.length,
          undone: null,
        },
        people: marked.map((memberId) => ({
          memberId,
          name: facts.get(memberId)?.name ?? null,
          nameHidden: false,
          state: 'marked',
          undone: null,
        })),
      });
      marked.forEach((memberId) => {
        facts.get(memberId).photoChecked = true;
      });
      const mine = leftOutOf(input.leaderDiscordId);
      input.memberIds.forEach((id) => mine.delete(id));
      input.leftOut.forEach((id) => mine.add(id));
      return { kind: 'saved', batchId, marked, alreadyChecked };
    }),
    leftOutBy: vi.fn<PhotoCheckStore['leftOutBy']>(
      async ({ leaderDiscordId, memberIds }) =>
        new Set(memberIds.filter((id) => leftOutOf(leaderDiscordId).has(id))),
    ),
    forgetLeftOut: vi.fn<PhotoCheckStore['forgetLeftOut']>(
      async ({ goneIds, cameWithPhoto, eventsRead }) =>
        leftOut.forEach((mine) =>
          [...mine]
            .filter(
              (id) =>
                goneIds.includes(id) ||
                (eventsRead === 1 &&
                  cameWithPhoto.length > 0 &&
                  !cameWithPhoto.includes(id)),
            )
            .forEach((id) => mine.delete(id)),
        ),
    ),
    savedBatches: vi.fn(
      async ({ offset, limit }: { offset: number; limit: number }) =>
        batches
          .map(({ batch }) => batch)
          .reverse()
          .slice(offset, offset + limit),
    ),
    savedBatch: vi.fn(async (id: number) =>
      batches.find(({ batch }) => batch.id === id),
    ),
    undoSave: vi.fn<PhotoCheckStore['undoSave']>(
      async ({ batchId, leaderDiscordId, now }) =>
        undo(batchId, undefined, { at: now, byDiscord: leaderDiscordId }),
    ),
    undoPerson: vi.fn<PhotoCheckStore['undoPerson']>(
      async ({ batchId, memberId, leaderDiscordId, now }) =>
        undo(batchId, memberId, { at: now, byDiscord: leaderDiscordId }),
    ),
  } satisfies PhotoCheckStore;
  const membersInGroup = vi.fn(
    async (ids: readonly string[]): Promise<ReadonlySet<string>> =>
      new Set(ids.filter((id) => !gone.has(id))),
  );
  const photo = vi.fn(async (memberId: string) => photos.get(memberId));
  const moderationLog = vi.fn(async (_entry: LogEntry) => true);
  const on = vi.fn(async () => true);
  const checks = {
    on,
    store: async () => store,
    membersInGroup,
    photo,
    moderationLog,
  } satisfies NonNullable<PhotoCheckDeps['photoChecks']>;
  return {
    checks,
    store,
    facts,
    photos,
    gone,
    batches,
    matchedAtDoor,
    leftOut,
  };
}
