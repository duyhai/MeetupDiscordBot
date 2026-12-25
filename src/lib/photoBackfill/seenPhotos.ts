import crypto from 'node:crypto';

/** Names one exact picture: two photos with one print are the same photo. */
export const photoPrint = (bytes: Buffer): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

/** One person's photo on one page of one leader. */
export interface ShownPhoto {
  memberId: string;
  /** The photo as it was when the page was made. */
  print: string;
}

interface Entry extends ShownPhoto {
  leaderId: string;
  expires: number;
  served: boolean;
}

/** A page left open longer has to be opened again before it can be saved. */
export const SEEN_PHOTO_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ENTRIES = 20_000;

/**
 * Which photos were really sent to which leader, so nobody is marked by
 * someone who was never shown their photo. The page is not asked: a broken
 * picture, a page with scripts off and a made-up form all look the same
 * from here.
 *
 * Each photo on each page gets a random token, which is its address (no
 * member id in it) and comes back with the tick. The token counts once the
 * whole photo went out. That is as far as software can tell: it says the
 * photo was there to look at, not that anyone looked.
 *
 * In process, since there is one web dyno. After a restart every token is
 * unknown, and the people have to be shown again.
 */
export class SeenPhotos {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxEntries = MAX_ENTRIES,
  ) {}

  /** A new token for a photo about to be put on this leader's page. */
  add(leaderId: string, photo: ShownPhoto): string {
    // Oldest first: a Map keeps the order things were put in.
    for (const [token, entry] of this.entries) {
      if (entry.expires > this.now() && this.entries.size < this.maxEntries) {
        break;
      }
      this.entries.delete(token);
    }
    const token = crypto.randomBytes(16).toString('base64url');
    this.entries.set(token, {
      memberId: photo.memberId,
      print: photo.print,
      leaderId,
      expires: this.now() + SEEN_PHOTO_TTL_MS,
      served: false,
    });
    return token;
  }

  private live(leaderId: string, token: string): Entry | undefined {
    const entry = this.entries.get(token);
    return entry?.leaderId === leaderId && entry.expires > this.now()
      ? entry
      : undefined;
  }

  /** The photo behind a token on this leader's own page. */
  find(leaderId: string, token: string): ShownPhoto | undefined {
    return this.live(leaderId, token);
  }

  /** The form these came with was saved: sent again, it is an old one. */
  end(leaderId: string, tokens: readonly string[]): void {
    tokens
      .filter((token) => this.live(leaderId, token))
      .forEach((token) => this.entries.delete(token));
  }

  /**
   * These people were taken back: a page any leader has open since before
   * that cannot mark them again without a new look.
   */
  endFor(memberIds: readonly string[]): void {
    const gone = new Set(memberIds);
    this.entries.forEach((entry, token) => {
      if (gone.has(entry.memberId)) {
        this.entries.delete(token);
      }
    });
  }

  /** The whole photo was sent. */
  markServed(leaderId: string, token: string): void {
    const entry = this.live(leaderId, token);
    if (entry) {
      entry.served = true;
    }
  }

  /**
   * The photo each ticked person had on the page the tick comes from.
   * Someone whose photo was not sent, or whose token is not theirs, is
   * left out.
   */
  seen(
    leaderId: string,
    ticks: readonly { memberId: string; token: string }[],
  ): Map<string, string> {
    const prints = new Map<string, string>();
    for (const { memberId, token } of ticks) {
      const entry = this.live(leaderId, token);
      if (entry?.served && entry.memberId === memberId) {
        prints.set(memberId, entry.print);
      }
    }
    return prints;
  }
}
