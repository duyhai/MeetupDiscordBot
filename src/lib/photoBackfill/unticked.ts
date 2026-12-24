import { SEEN_PHOTO_TTL_MS } from './seenPhotos.js';

/**
 * Who a leader unticked in a save that did not go through. The page is
 * drawn again from the list, by a reload or on the way back to it, and
 * these people must not be ticked again then.
 *
 * Kept until a save with these people on its page goes through (who is left
 * out then is stored: photo_check_left_out), in process as SeenPhotos is.
 * After a restart nobody knows any more, which is why `of` says so.
 */
export class Unticked {
  private readonly byLeader = new Map<
    string,
    { people: Set<string>; expires: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /** The people of one refused form, and which of them are ticked still. */
  keep(
    leaderId: string,
    shown: readonly string[],
    ticked: ReadonlySet<string>,
  ): void {
    const people = new Set(this.of(leaderId));
    shown.forEach((id) => {
      if (ticked.has(id)) {
        people.delete(id);
      } else {
        people.add(id);
      }
    });
    this.byLeader.set(leaderId, {
      people,
      expires: this.now() + SEEN_PHOTO_TTL_MS,
    });
  }

  /** Undefined when nothing is known, which is not "nobody". */
  of(leaderId: string): ReadonlySet<string> | undefined {
    const kept = this.byLeader.get(leaderId);
    return kept && kept.expires > this.now() ? kept.people : undefined;
  }

  /** A page with these people was saved. Other pages may still wait. */
  saved(leaderId: string, shown: readonly string[]): void {
    const kept = this.byLeader.get(leaderId);
    shown.forEach((id) => kept?.people.delete(id));
    if (kept?.people.size === 0) {
      this.byLeader.delete(leaderId);
    }
  }
}
