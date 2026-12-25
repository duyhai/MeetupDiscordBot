import { readFile } from 'node:fs/promises';

import { readImageSize } from '../helpers/imageBytes.js';
import {
  DECODE_INPUT,
  decodable,
  loadSharp,
  turned,
} from '../bans/pictures/pictureHash.js';
import { PictureTime } from './time.js';

/**
 * A fixed word, drawn beforehand (scripts/makeAlertPhotoWords.ts). Nothing a
 * member typed is ever drawn, and the server needs no fonts.
 */
export type Word =
  | 'ban-photo'
  | 'person-now'
  | 'ban-none'
  | 'ban-unavailable'
  | 'before'
  | 'after'
  | 'arrow'
  | 'none'
  | 'removed'
  | 'not-saved'
  | 'unavailable'
  | `n${number}`;

/** The pixels of a photo, `side` by `side` in RGB, or the word in its place. */
export type Square = Buffer | Word;

/** Nothing wider or higher than this is decoded, whatever its pixel count. */
const MAX_SIDE = 4096;
/** The two photos of a ban alert. */
export const BAN_SIDE = 396;
/** Each photo of an identity change: the stored ones are about 64 pixels. */
export const IDENTITY_SIDE = 160;
/** Photo changes in one picture, and in one of its columns. */
export const ROWS_PER_PICTURE = 6;
const ROWS_PER_COLUMN = 3;

type Rgb = readonly [number, number, number];
const BACK: Rgb = [30, 31, 34];
const TILE: Rgb = [60, 62, 71];
const WHITE: Rgb = [255, 255, 255];
const SOFT: Rgb = [219, 222, 225];

/**
 * A stored or downloaded photo as a square of plain pixels, all of it in
 * view and the right way up; undefined when it cannot be read. The same
 * limits and the same three decoders as the reused-picture check.
 */
export async function readSquare(
  bytes: Buffer,
  side: number,
  time: PictureTime,
): Promise<Buffer | undefined> {
  const clean = decodable(bytes);
  const size = clean && readImageSize(clean.bytes);
  if (!size || Math.max(size.width, size.height) > MAX_SIDE) {
    return undefined;
  }
  const sharp = await loadSharp();
  const seconds = time.stepSeconds();
  let rgb: Buffer;
  try {
    rgb = await sharp(clean.bytes, DECODE_INPUT)
      .timeout({ seconds })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .removeAlpha()
      .resize(side, side, {
        fit: 'contain',
        background: { r: TILE[0], g: TILE[1], b: TILE[2] },
      })
      .raw()
      .toBuffer();
  } catch {
    return undefined;
  }
  if (rgb.length !== side * side * 3) {
    return undefined;
  }
  const { orientation } = clean;
  return orientation >= 2 && orientation <= 8
    ? turned(rgb, orientation, side)
    : rgb;
}

interface Drawn {
  width: number;
  height: number;
  /** How much of each pixel the word covers. */
  cover: Buffer;
}

const words = new Map<Word, Drawn>();

async function drawn(word: Word): Promise<Drawn> {
  const known = words.get(word);
  if (known !== undefined) {
    return known;
  }
  const sharp = await loadSharp();
  const png = await readFile(new URL(`./words/${word}.png`, import.meta.url));
  const { data, info } = await sharp(png)
    .toColourspace('b-w')
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const made = { width: info.width, height: info.height, cover: data };
  words.set(word, made);
  return made;
}

/** Plain pixels to put photos and words on. */
class Sheet {
  readonly pixels: Buffer;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.pixels = Buffer.alloc(width * height * 3, Buffer.from(BACK));
  }

  /** `word` with its middle at `x`, or starting there; `y` is its middle. */
  async write(
    word: Word,
    x: number,
    y: number,
    colour: Rgb = WHITE,
    from: 'middle' | 'left' = 'middle',
  ): Promise<void> {
    const { width, height, cover } = await drawn(word);
    const left = Math.round(from === 'left' ? x : x - width / 2);
    const top = Math.round(y - height / 2);
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const by = cover[row * width + column] / 255;
        const at = ((top + row) * this.width + left + column) * 3;
        for (let c = 0; by > 0 && c < 3; c += 1) {
          const under = this.pixels[at + c];
          this.pixels[at + c] = Math.round(under + (colour[c] - under) * by);
        }
      }
    }
  }

  async put(
    square: Square,
    left: number,
    top: number,
    side: number,
  ): Promise<void> {
    const line = Buffer.alloc(side * 3, Buffer.from(TILE));
    for (let row = 0; row < side; row += 1) {
      const from =
        typeof square === 'string'
          ? line
          : square.subarray(row * side * 3, (row + 1) * side * 3);
      from.copy(this.pixels, ((top + row) * this.width + left) * 3);
    }
    if (typeof square === 'string') {
      await this.write(square, left + side / 2, top + side / 2, SOFT);
    }
  }

  /** A new JPEG of the pixels alone: nothing of the files they came from. */
  async jpeg(time: PictureTime): Promise<Buffer> {
    const sharp = await loadSharp();
    const raw = {
      width: this.width,
      height: this.height,
      channels: 3,
    } as const;
    return sharp(this.pixels, { raw })
      .timeout({ seconds: time.stepSeconds() })
      .jpeg({ quality: 82 })
      .toBuffer();
  }
}

/** The ban record's photo on the left, the person's on the right. */
export async function drawBanPicture(
  ban: Square,
  person: Square,
  time: PictureTime,
): Promise<Buffer> {
  const head = 60;
  const gap = 8;
  const sheet = new Sheet(BAN_SIDE * 2 + gap, head + BAN_SIDE);
  const right = BAN_SIDE + gap;
  await sheet.write('ban-photo', 8, head / 2, WHITE, 'left');
  await sheet.write('person-now', right + 8, head / 2, WHITE, 'left');
  await sheet.put(ban, 0, head, BAN_SIDE);
  await sheet.put(person, right, head, BAN_SIDE);
  return sheet.jpeg(time);
}

/** One photo change; `number` is the one its line in the post carries. */
export interface PhotoRow {
  number: number;
  before: Square;
  after: Square;
}

/**
 * Up to ROWS_PER_PICTURE photo changes, a numbered before and after row
 * each: three to a column, and one column when there are no more than that.
 */
export async function drawIdentityPicture(
  rows: readonly PhotoRow[],
  time: PictureTime,
): Promise<Buffer> {
  const head = 44;
  const gap = 8;
  const columnWidth = 480;
  const beforeAt = 54;
  const afterAt = beforeAt + IDENTITY_SIDE + 80;
  const half = IDENTITY_SIDE / 2;
  const columns = Math.ceil(rows.length / ROWS_PER_COLUMN);
  const deep = Math.min(rows.length, ROWS_PER_COLUMN);
  const sheet = new Sheet(
    columnWidth * columns,
    head + deep * (IDENTITY_SIDE + gap),
  );
  /* eslint-disable no-await-in-loop -- pixels of one sheet, in order */
  for (let column = 0; column < columns; column += 1) {
    const left = column * columnWidth;
    await sheet.write('before', left + beforeAt + half, head / 2);
    await sheet.write('after', left + afterAt + half, head / 2);
  }
  for (const [i, { number, before, after }] of rows.entries()) {
    const left = Math.floor(i / ROWS_PER_COLUMN) * columnWidth;
    const top = head + (i % ROWS_PER_COLUMN) * (IDENTITY_SIDE + gap);
    await sheet.write(`n${number}`, left + beforeAt / 2, top + half);
    await sheet.put(before, left + beforeAt, top, IDENTITY_SIDE);
    await sheet.write(
      'arrow',
      left + (beforeAt + IDENTITY_SIDE + afterAt) / 2,
      top + half,
      SOFT,
    );
    await sheet.put(after, left + afterAt, top, IDENTITY_SIDE);
  }
  /* eslint-enable no-await-in-loop */
  return sheet.jpeg(time);
}
