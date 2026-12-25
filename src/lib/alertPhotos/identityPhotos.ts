import {
  drawIdentityPicture,
  IDENTITY_SIDE,
  PhotoRow,
  readSquare,
  ROWS_PER_PICTURE,
  Square,
} from './draw.js';
import { orNothing, PictureTime } from './time.js';

/** All pictures of one identity post, from the first read to the last. */
export const IDENTITY_PICTURES_MS = 15_000;
/** Pictures in one post, and so the photo changes it can show. */
export const IDENTITY_PICTURES_MAX = 4;
export const IDENTITY_ROWS_MAX = IDENTITY_PICTURES_MAX * ROWS_PER_PICTURE;

/** A photo change as the change log has it: ids of the photos, never bytes. */
export interface PhotoChange {
  id: string;
  oldValue: string | null;
  newValue: string | null;
}

export type ReadThumb = (
  id: string,
  side: 'old' | 'new',
) => Promise<Buffer | undefined>;

/** A photo change with what to draw for it. */
export type ShownChange = { id: string } & Pick<PhotoRow, 'before' | 'after'>;

/**
 * What to draw for the first of these changes, IDENTITY_ROWS_MAX at most.
 * Only the stored copies: nothing is downloaded. A side without a photo gets
 * a word instead, and a change with none on either side is left out.
 */
export async function readPhotoChanges(
  changes: readonly PhotoChange[],
  readThumb: ReadThumb,
  time: PictureTime,
): Promise<ShownChange[]> {
  const shown: ShownChange[] = [];
  /* eslint-disable no-await-in-loop -- two small photos in memory at a time */
  for (const { id, oldValue, newValue } of changes) {
    if (shown.length === IDENTITY_ROWS_MAX) {
      break;
    }
    time.check();
    const [old, now] = await Promise.all([
      orNothing('a photo from before', () => readThumb(id, 'old')),
      orNothing('a photo from after', () => readThumb(id, 'new')),
    ]);
    const square = async (
      { value, failed }: { value?: Buffer; failed: boolean },
      missing: Square,
    ): Promise<Square> => {
      if (failed) {
        return 'unavailable';
      }
      return value === undefined
        ? missing
        : ((await readSquare(value, IDENTITY_SIDE, time)) ?? 'unavailable');
    };
    const before = await square(old, oldValue ? 'not-saved' : 'none');
    const after = await square(now, newValue ? 'not-saved' : 'removed');
    if (Buffer.isBuffer(before) || Buffer.isBuffer(after)) {
      shown.push({ id, before, after });
    }
  }
  /* eslint-enable no-await-in-loop */
  return shown;
}

/** The pictures, numbered 1 and up in the order given. */
export async function drawPhotoChanges(
  shown: readonly ShownChange[],
  time: PictureTime,
): Promise<{ jpeg: Buffer; alt: string }[]> {
  const pictures: { jpeg: Buffer; alt: string }[] = [];
  for (let at = 0; at < shown.length; at += ROWS_PER_PICTURE) {
    const rows = shown
      .slice(at, at + ROWS_PER_PICTURE)
      .map(({ before, after }, i) => ({ number: at + i + 1, before, after }));
    const numbers =
      rows.length === 1
        ? `Photo change ${at + 1}`
        : `Photo changes ${at + 1} to ${at + rows.length}`;
    pictures.push({
      // One finished picture at a time.
      // eslint-disable-next-line no-await-in-loop
      jpeg: await drawIdentityPicture(rows, time),
      alt: `${numbers}: before on the left, after on the right.`,
    });
  }
  return pictures;
}
