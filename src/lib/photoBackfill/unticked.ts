import { SEEN_PHOTO_TTL_MS } from './seenPhotos.js';

/**
 * Who a leader unticked in a save that did not go through. The page is
 * drawn again from the list, by a reload or on the way back to it, and
 * these people must not be ticked again then.
 *
 * Kept until a save with these people on its page goes through (who is left
 * out then is stored: photo_check_left_out), in process as SeenPhotos is.
 * After a restart nobody knows any more, which is why `of` says so.
 *
 * On a page where nobody started ticked, unticked is not a choice. Those
 * people stay unticked too, and `chose` tells them apart.
 */
export class Unticked {
  private readonly byLeader = new Map<
    string,
    { people: Map<string, { chosen: boolean }>; expires: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The people of one refused form, and which of them are ticked still.
   * `chosen` is false when nobody started ticked on that page.
   */
  keep(
    leaderId: string,
    shown: readonly string[],
    ticked: ReadonlySet<string>,
    chosen = true,
  ): void {
    const people = new Map(this.current(leaderId));
    shown.forEach((id) => {
      if (ticked.has(id)) {
        people.delete(id);
      } else {
        people.set(id, { chosen: chosen || people.get(id)?.chosen === true });
      }
    });
    this.byLeader.set(leaderId, {
      people,
      expires: this.now() + SEEN_PHOTO_TTL_MS,
    });
  }

  /** Undefined when nothing is known, which is not "nobody". */
  of(leaderId: string): ReadonlySet<string> | undefined {
    const people = this.current(leaderId);
    return people && new Set(people.keys());
  }

  /** Whether the leader unticked this person, not only left them unticked. */
  chose(leaderId: string, memberId: string): boolean {
    return this.current(leaderId)?.get(memberId)?.chosen === true;
  }

  private current(leaderId: string) {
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
