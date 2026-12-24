import { sniffImageType } from '../../helpers/imageBytes.js';
import { BAN_PHOTO_MAX_BYTES } from '../types.js';
import { PICTURE_HASH_BYTES } from './types.js';

/** Nothing over this many bytes is decoded (a stored ban photo's own cap). */
export const PICTURE_MAX_BYTES = BAN_PHOTO_MAX_BYTES;
/** Nothing over this many pixels is decoded. */
export const PICTURE_MAX_PIXELS = 4_000_000;
/** One picture's decode is stopped after this long. */
export const PICTURE_TIME_LIMIT_S = 2;

/** A step between neighbouring cells of at least this (of 255) is a clear one. */
const CLEAR_STEP = 4;
/** Below this a step is as good as flat. */
const FAINT_STEP = 2;
/**
 * A picture with fewer clear steps than this (of 128) has too little in it
 * to compare: blank, one colour, or nearly. It gets no hash at all, so it
 * can never match.
 */
export const MIN_CLEAR_STEPS = 24;
/**
 * The distance limit: how many clear steps of one copy may be missing or
 * turned round in the other. Chosen from drawn pictures (pictureHash.test.ts
 * and the PR that added this): 5 still finds copies saved at 80 px and JPEG
 * quality 40, and different pictures with the very same layout all but never
 * come this close.
 */
export const SAME_PICTURE_MAX_DISTANCE = 5;

/** The picture is shrunk to this square first: a multiple of both 8 and 9. */
const SIDE = 72;

export type PictureHashResult =
  | { ok: true; hash: Buffer }
  /**
   * 'plain': too little in it. 'unreadable': not a JPEG, PNG or WebP that
   * decodes within the limits. 'slow': stopped by the time limit.
   */
  | { ok: false; reason: 'plain' | 'unreadable' | 'slow' };

/** sharp could not be loaded on this machine: no picture can be read. */
export class PictureToolMissing extends Error {
  constructor() {
    super('sharp could not be loaded');
    this.name = 'PictureToolMissing';
  }
}

type Sharp = (typeof import('sharp'))['default'];
let loading: Promise<Sharp> | undefined;

/**
 * sharp, loaded on the first picture and not before: with the flag Off the
 * native library never enters the process. One thread, no cache, and only
 * the three decoders used here: every other one libvips has is blocked.
 */
function loadSharp(): Promise<Sharp> {
  loading ??= import('sharp').then(
    ({ default: sharp }) => {
      sharp.cache(false);
      sharp.concurrency(1);
      sharp.block({ operation: ['VipsForeignLoad'] });
      sharp.unblock({
        operation: [
          'VipsForeignLoadJpegBuffer',
          'VipsForeignLoadPngBuffer',
          'VipsForeignLoadWebpBuffer',
        ],
      });
      return sharp;
    },
    () => {
      loading = undefined;
      throw new PictureToolMissing();
    },
  );
  return loading;
}

/** The average grey of each cell of a columns x rows grid over the square. */
function cells(grey: Buffer, columns: number, rows: number): number[] {
  const w = SIDE / columns;
  const h = SIDE / rows;
  const out = new Array<number>(columns * rows).fill(0);
  for (let y = 0; y < SIDE; y += 1) {
    for (let x = 0; x < SIDE; x += 1) {
      out[Math.floor(y / h) * columns + Math.floor(x / w)] +=
        grey[y * SIDE + x] / (w * h);
    }
  }
  return out;
}

const setBit = (bytes: Buffer, bit: number): void => {
  bytes[bit >> 3] |= 1 << (bit & 7);
};

/**
 * A difference hash (dHash) of a 72x72 grey square: whether each cell is
 * darker than its right neighbour (a 9x8 grid) and than the one below (8x9).
 * Beside each sign it keeps how strong the step was. A plain dHash counts
 * every sign, and in a flat background those are decided by compression
 * noise: copies of one picture drift apart, and flat pictures all look alike.
 */
function hashOfGrey(grey: Buffer): Buffer | undefined {
  const hash = Buffer.alloc(PICTURE_HASH_BYTES);
  const across = cells(grey, 9, 8);
  const down = cells(grey, 8, 9);
  let clear = 0;
  const step = (bit: number, by: number): void => {
    if (by > 0) {
      setBit(hash, bit);
    }
    if (Math.abs(by) >= CLEAR_STEP) {
      setBit(hash, 128 + bit);
      clear += 1;
    }
    if (Math.abs(by) >= FAINT_STEP) {
      setBit(hash, 256 + bit);
    }
  };
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const bit = y * 8 + x;
      step(bit, across[y * 9 + x + 1] - across[y * 9 + x]);
      step(64 + bit, down[(y + 1) * 8 + x] - down[y * 8 + x]);
    }
  }
  return clear < MIN_CLEAR_STEPS ? undefined : hash;
}

/**
 * The hash of a downloaded or stored picture. The type is read from the
 * first bytes and the size checked before anything is decoded; an animated
 * file is its first frame. Throws only PictureToolMissing.
 *
 * EXIF rotation is ignored on purpose: a stored ban photo has lost its
 * metadata, so both sides are compared as their pixels are stored.
 */
export async function hashPicture(bytes: Buffer): Promise<PictureHashResult> {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length > PICTURE_MAX_BYTES ||
    sniffImageType(bytes) === undefined
  ) {
    return { ok: false, reason: 'unreadable' };
  }
  const sharp = await loadSharp();
  let grey: Buffer;
  try {
    grey = await sharp(bytes, {
      limitInputPixels: PICTURE_MAX_PIXELS,
      failOn: 'error',
      pages: 1,
    })
      .timeout({ seconds: PICTURE_TIME_LIMIT_S })
      .flatten({ background: '#ffffff' })
      .greyscale()
      .resize(SIDE, SIDE, { fit: 'fill' })
      .raw()
      .toBuffer();
  } catch (error: unknown) {
    const slow = error instanceof Error && /^timeout\b/i.test(error.message);
    return { ok: false, reason: slow ? 'slow' : 'unreadable' };
  }
  if (grey.length !== SIDE * SIDE) {
    return { ok: false, reason: 'unreadable' };
  }
  const hash = hashOfGrey(grey);
  return hash === undefined
    ? { ok: false, reason: 'plain' }
    : { ok: true, hash };
}

function ones(value: number): number {
  let v = value;
  let n = 0;
  while (v !== 0) {
    v &= v - 1;
    n += 1;
  }
  return n;
}

/**
 * How many steps, of those clear in either picture, are flat or turned round
 * in the other. Infinity when either is not a hash.
 */
export function pictureDistance(a: Buffer, b: Buffer): number {
  if (a.length !== PICTURE_HASH_BYTES || b.length !== PICTURE_HASH_BYTES) {
    return Infinity;
  }
  let distance = 0;
  for (let i = 0; i < 16; i += 1) {
    const clear = a[16 + i] | b[16 + i];
    const there = a[32 + i] & b[32 + i];
    distance += ones(clear & ((a[i] ^ b[i]) | ~there));
  }
  return distance;
}

/** Whether two hashes are of the same picture, resized or re-compressed or not. */
export function isSamePicture(a: Buffer, b: Buffer): boolean {
  return pictureDistance(a, b) <= SAME_PICTURE_MAX_DISTANCE;
}
