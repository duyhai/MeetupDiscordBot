/** The first filter: 128 bits each of a step's sign, is it clear, is it there. */
export const STEP_BYTES = 48;
/** Brightness is kept as a grid this many cells a side, a byte each. */
export const GREY_CELLS = 12;
/** Colour as a grid this many cells a side, three bytes each. */
export const COLOUR_CELLS = 8;

/** One way up of one picture. */
export const PICTURE_HASH_BYTES =
  STEP_BYTES + GREY_CELLS * GREY_CELLS + 3 * COLOUR_CELLS * COLOUR_CELLS;

/**
 * Raise it whenever a hash is made another way: stored rows with another
 * number are not used, are deleted by the next run, and are made again.
 */
export const PICTURE_HASH_VERSION = 2;

/**
 * Whether this is a hash: one way up, or two for a picture with a rotation
 * tag (as its pixels are stored, then as it is shown).
 */
export function isPictureHash(hash: Buffer): boolean {
  return (
    hash.length === PICTURE_HASH_BYTES || hash.length === 2 * PICTURE_HASH_BYTES
  );
}

/** One version of a ban's photo. `version` is opaque: it only goes back to the repository. */
export interface BanPhotoVersion {
  banId: number;
  version: string;
}

/** An active ban's photo hash, with the Meetup ids the ban is already known by. */
export interface BanPictureHash extends BanPhotoVersion {
  hash: Buffer;
  meetupIds: string[];
}

export interface StoredPictureHash {
  /** Meetup's id of the photo the hash was made from. */
  photoId: string;
  /** Null: looked at, and there is nothing to compare. */
  hash: Buffer | null;
}
