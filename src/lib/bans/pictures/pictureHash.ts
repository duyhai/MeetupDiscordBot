import { sniffImageType } from '../../helpers/imageBytes.js';
import { BAN_PHOTO_MAX_BYTES } from '../types.js';
import { CleanPicture, cleanPicture } from './cleanPicture.js';
import {
  COLOUR_CELLS,
  GREY_CELLS,
  isPictureHash,
  PICTURE_HASH_BYTES,
  STEP_BYTES,
} from './types.js';

/** Nothing over this many bytes is decoded (a stored ban photo's own cap). */
export const PICTURE_MAX_BYTES = BAN_PHOTO_MAX_BYTES;
/** Nothing over this many pixels is decoded. */
export const PICTURE_MAX_PIXELS = 4_000_000;
/** One picture's decode is stopped after this long. */
export const PICTURE_TIME_LIMIT_S = 2;
/**
 * A JPEG with more scans than this is not decoded. Ordinary ones have 1 to
 * about 10; thousands of tiny ones fit in 150 KB, and the time limit above
 * does not stop the decoder while it reads them.
 */
export const PICTURE_MAX_SCANS = 100;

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
 * The first filter's limit: how many clear steps of one copy may be missing
 * or turned round in the other. On its own it is not enough: two different
 * pictures on a plain wall or in a dark room can come this close.
 */
export const SAME_STEPS_MAX = 5;
/**
 * The second comparison's limits, on the brightness and colour grids. All
 * must hold. Chosen from drawn pictures of several kinds and measured on
 * others (pictureHash.test.ts, and the PR that added this).
 */
export const SAME_PICTURE_LIMITS: PictureDifference = {
  // What is left over after the average brightness, as a part of the
  // picture's own contrast: a dark picture's cells are all close together.
  contrast: 0.04,
  greyWorst: 24,
  colourMean: 3,
  // Saving a picture again hardly moves its average colour.
  colourShift: 2,
  // The same two as a part of the picture's own colour contrast. In a dark
  // picture every colour is a few levels from every other, so there the
  // limits above say yes to anyone with the same outline.
  colourPart: 0.08,
  shiftPart: 0.12,
};

/** The picture is shrunk to this square first: a multiple of both 8 and 9. */
const SIDE = 72;
const SCAN_MARKER = Buffer.from([0xff, 0xda]);

/** How far apart two pictures' grids are: levels of 255, or parts of 1. */
export interface PictureDifference {
  /** Part of the picture's own contrast. */
  contrast: number;
  /** The brightness cell that differs most. */
  greyWorst: number;
  /** The average difference of a colour cell. */
  colourMean: number;
  /** The colour channel whose average moved most. */
  colourShift: number;
  /** colourMean as a part of how much the colours differ within a picture. */
  colourPart: number;
  /** colourShift, likewise. */
  shiftPart: number;
}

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
export function loadSharp(): Promise<Sharp> {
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

/** The average of each cell of a columns x rows grid over one SIDE x SIDE plane. */
function cells(
  plane: Float64Array,
  columns: number,
  rows: number,
): Float64Array {
  const w = SIDE / columns;
  const h = SIDE / rows;
  const out = new Float64Array(columns * rows);
  for (let y = 0; y < SIDE; y += 1) {
    for (let x = 0; x < SIDE; x += 1) {
      out[Math.floor(y / h) * columns + Math.floor(x / w)] +=
        plane[y * SIDE + x] / (w * h);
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
function stepsOf(grey: Float64Array): Buffer | undefined {
  const hash = Buffer.alloc(STEP_BYTES);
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

/** One way up: the steps, then the brightness grid, then red, green, blue. */
function hashOfPixels(rgb: Buffer): Buffer | undefined {
  const planes = [0, 1, 2].map((channel) =>
    Float64Array.from({ length: SIDE * SIDE }, (_, i) => rgb[i * 3 + channel]),
  );
  const grey = Float64Array.from(
    { length: SIDE * SIDE },
    (_, i) =>
      0.299 * planes[0][i] + 0.587 * planes[1][i] + 0.114 * planes[2][i],
  );
  const steps = stepsOf(grey);
  return (
    steps &&
    Buffer.concat([
      steps,
      Uint8Array.from(cells(grey, GREY_CELLS, GREY_CELLS), Math.round),
      ...planes.map((plane) =>
        Uint8Array.from(cells(plane, COLOUR_CELLS, COLOUR_CELLS), Math.round),
      ),
    ])
  );
}

/** The square as its rotation tag (EXIF orientation 2 to 8) says to show it. */
export function turned(rgb: Buffer, orientation: number, side = SIDE): Buffer {
  const out = Buffer.alloc(rgb.length);
  const end = side - 1;
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) {
      const [fromX, fromY] = [
        [end - x, y],
        [end - x, end - y],
        [x, end - y],
        [y, x],
        [y, end - x],
        [end - y, end - x],
        [end - y, x],
      ][orientation - 2];
      const from = (fromY * side + fromX) * 3;
      rgb.copy(out, (y * side + x) * 3, from, from + 3);
    }
  }
  return out;
}

/**
 * Start-of-scan markers anywhere in the file. Compressed data cannot hold
 * one, and a few by chance in a colour profile are far below the limit.
 */
function scansIn(jpeg: Buffer): number {
  let scans = 0;
  let at = jpeg.indexOf(SCAN_MARKER);
  while (at !== -1) {
    scans += 1;
    at = jpeg.indexOf(SCAN_MARKER, at + 2);
  }
  return scans;
}

/**
 * What of a file may go to the decoder: a JPEG, PNG or WebP within the byte
 * and scan limits, as image data only (cleanPicture). Undefined otherwise.
 */
export function decodable(bytes: Buffer): CleanPicture | undefined {
  if (!Buffer.isBuffer(bytes) || bytes.length > PICTURE_MAX_BYTES) {
    return undefined;
  }
  const type = sniffImageType(bytes);
  if (
    type === undefined ||
    (type === 'image/jpeg' && scansIn(bytes) > PICTURE_MAX_SCANS)
  ) {
    return undefined;
  }
  return cleanPicture(bytes, type);
}

/** How every untrusted picture is opened: first frame, never a broken one. */
export const DECODE_INPUT = {
  limitInputPixels: PICTURE_MAX_PIXELS,
  failOn: 'error',
  pages: 1,
} as const;

/**
 * The hash of a downloaded or stored picture. The type is read from the
 * first bytes and the size checked before anything is decoded, and the
 * decoder is given the image data only (cleanPicture); an animated file is
 * its first frame. Throws only PictureToolMissing.
 *
 * A picture with a rotation tag is hashed both as its pixels are stored and
 * as it is shown. A ban photo has lost its tag: one uploaded by staff was
 * turned upright by the browser first, one filled in from Meetup was not.
 */
export async function hashPicture(bytes: Buffer): Promise<PictureHashResult> {
  const clean = decodable(bytes);
  if (clean === undefined) {
    return { ok: false, reason: 'unreadable' };
  }
  const { orientation } = clean;
  const sharp = await loadSharp();
  let rgb: Buffer;
  try {
    rgb = await sharp(clean.bytes, DECODE_INPUT)
      .timeout({ seconds: PICTURE_TIME_LIMIT_S })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .removeAlpha()
      .resize(SIDE, SIDE, { fit: 'fill' })
      .raw()
      .toBuffer();
  } catch (error: unknown) {
    const slow = error instanceof Error && /^timeout\b/i.test(error.message);
    return { ok: false, reason: slow ? 'slow' : 'unreadable' };
  }
  if (rgb.length !== SIDE * SIDE * 3) {
    return { ok: false, reason: 'unreadable' };
  }
  const stored = hashOfPixels(rgb);
  if (stored === undefined) {
    return { ok: false, reason: 'plain' };
  }
  const shown =
    orientation >= 2 && orientation <= 8
      ? hashOfPixels(turned(rgb, orientation))
      : undefined;
  return { ok: true, hash: Buffer.concat(shown ? [stored, shown] : [stored]) };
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

/** How many steps, of those clear in either, are flat or turned round in the other. */
export function stepsApart(a: Buffer, b: Buffer): number {
  let apart = 0;
  for (let i = 0; i < 16; i += 1) {
    const clear = a[16 + i] | b[16 + i];
    const there = a[32 + i] & b[32 + i];
    apart += ones(clear & ((a[i] ^ b[i]) | ~there));
  }
  return apart;
}

const mean = (values: Uint8Array): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** How much the colour cells of one picture differ from their own average. */
function colourContrast(hash: Buffer): number {
  const cellsEach = COLOUR_CELLS * COLOUR_CELLS;
  let sum = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    const at = STEP_BYTES + GREY_CELLS * GREY_CELLS + channel * cellsEach;
    const plane = hash.subarray(at, at + cellsEach);
    const own = mean(plane);
    for (const value of plane) {
      sum += (value - own) ** 2;
    }
  }
  return Math.sqrt(sum / (3 * cellsEach));
}

/** `by` as a part of `whole`; anything is too much of nothing. */
function partOf(by: number, whole: number): number {
  return whole === 0 ? Infinity : by / whole;
}

/** The second comparison, of one way up of each. */
export function pictureDifference(a: Buffer, b: Buffer): PictureDifference {
  const colourAt = STEP_BYTES + GREY_CELLS * GREY_CELLS;
  const greyA = a.subarray(STEP_BYTES, colourAt);
  const greyB = b.subarray(STEP_BYTES, colourAt);
  const meanA = mean(greyA);
  const meanB = mean(greyB);
  let left = 0;
  let ownA = 0;
  let ownB = 0;
  let greyWorst = 0;
  for (let i = 0; i < greyA.length; i += 1) {
    const x = greyA[i] - meanA;
    const y = greyB[i] - meanB;
    left += (x - y) ** 2;
    ownA += x ** 2;
    ownB += y ** 2;
    greyWorst = Math.max(greyWorst, Math.abs(greyA[i] - greyB[i]));
  }
  const cellsEach = COLOUR_CELLS * COLOUR_CELLS;
  let apart = 0;
  let colourShift = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    let shift = 0;
    for (let i = 0; i < cellsEach; i += 1) {
      const at = colourAt + channel * cellsEach + i;
      shift += a[at] - b[at];
      apart += Math.abs(a[at] - b[at]);
    }
    colourShift = Math.max(colourShift, Math.abs(shift) / cellsEach);
  }
  const colourMean = apart / (3 * cellsEach);
  const colours = Math.min(colourContrast(a), colourContrast(b));
  return {
    contrast: partOf(left, Math.min(ownA, ownB)),
    greyWorst,
    colourMean,
    colourShift,
    colourPart: partOf(colourMean, colours),
    shiftPart: partOf(colourShift, colours),
  };
}

function waysUp(hash: Buffer): Buffer[] {
  const first = hash.subarray(0, PICTURE_HASH_BYTES);
  return hash.length === PICTURE_HASH_BYTES
    ? [first]
    : [first, hash.subarray(PICTURE_HASH_BYTES)];
}

/**
 * Whether two hashes look like the same picture, resized or re-compressed or
 * not: near enough by the steps, and then by brightness and colour. False
 * when either is not a hash.
 */
export function isSamePicture(a: Buffer, b: Buffer): boolean {
  if (!isPictureHash(a) || !isPictureHash(b)) {
    return false;
  }
  return waysUp(a).some((one) =>
    waysUp(b).some((other) => {
      if (stepsApart(one, other) > SAME_STEPS_MAX) {
        return false;
      }
      const by = pictureDifference(one, other);
      return (
        by.contrast <= SAME_PICTURE_LIMITS.contrast &&
        by.greyWorst <= SAME_PICTURE_LIMITS.greyWorst &&
        by.colourMean <= SAME_PICTURE_LIMITS.colourMean &&
        by.colourShift <= SAME_PICTURE_LIMITS.colourShift &&
        by.colourPart <= SAME_PICTURE_LIMITS.colourPart &&
        by.shiftPart <= SAME_PICTURE_LIMITS.shiftPart
      );
    }),
  );
}
