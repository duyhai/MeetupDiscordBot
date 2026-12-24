/** Three rows of 128 bits: the sign of each step, is it clear, is it there at all. */
export const PICTURE_HASH_BYTES = 48;

/** One version of a ban's photo. `version` is opaque: it only goes back to the repository. */
export interface BanPhotoVersion {
  banId: number;
  version: string;
}

/** An active ban's photo hash, with the Meetup ids the ban is already known by. */
export interface BanPictureHash {
  banId: number;
  hash: Buffer;
  meetupIds: string[];
}

export interface StoredPictureHash {
  /** Meetup's id of the photo the hash was made from. */
  photoId: string;
  /** Null: looked at, and there is nothing to compare. */
  hash: Buffer | null;
}
