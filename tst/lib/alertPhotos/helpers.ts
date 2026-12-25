import sharp from 'sharp';

import type { PictureTime } from '../../../src/lib/alertPhotos/time.js';

/** Plenty of time, for tests about something else. */
export const plenty: PictureTime = {
  leftMs: () => 60_000,
  check: () => undefined,
  stepSeconds: () => 2,
};

export type Rgb = [number, number, number];
export const RED: Rgb = [200, 30, 30];
export const BLUE: Rgb = [30, 30, 200];
export const GREEN: Rgb = [30, 160, 30];

/** One plain colour as a PNG: easy to find again in a finished picture. */
export function plain(
  [r, g, b]: Rgb,
  width = 64,
  height = width,
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();
}

/** The colour at one point of a finished picture. */
export async function colourAt(
  jpeg: Buffer,
  x: number,
  y: number,
): Promise<number[]> {
  const { data, info } = await sharp(jpeg)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * 3;
  return [...data.subarray(at, at + 3)];
}

export const near = (a: readonly number[], b: readonly number[]): boolean =>
  a.every((value, i) => Math.abs(value - b[i]) < 14);

/** The type of every part of a JPEG before its image data. */
export function jpegParts(jpeg: Buffer): string[] {
  const parts: string[] = [];
  let at = 2;
  while (jpeg[at] === 0xff && jpeg[at + 1] !== 0xda) {
    parts.push(jpeg[at + 1].toString(16));
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  return parts;
}
