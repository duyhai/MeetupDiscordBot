import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  hashPicture,
  PICTURE_MAX_BYTES,
} from '../../../../src/lib/bans/pictures/pictureHash.js';
import { drawScene } from './drawnImages.js';
import {
  exifBomb,
  manyScans,
  manyTables,
  pngChunk,
  riffChunk,
  textBombs,
  vp8x,
  webpOf,
  withPngChunks,
} from './hostileFiles.js';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../../../..');
let dir: string;

interface Measured {
  ok: boolean;
  reason?: string;
  hash?: string;
  megabytes: number;
}

/** Hashes a file in a new process, so its peak memory is this file's alone. */
async function measure(bytes: Buffer): Promise<Measured> {
  const file = path.join(dir, 'picture');
  await writeFile(file, bytes);
  const { stdout } = await run(
    process.execPath,
    ['--import', 'tsx', path.join(import.meta.dirname, 'hashOne.mts'), file],
    { cwd: root, timeout: 30_000 },
  );
  return JSON.parse(stdout) as Measured;
}

/** What a hostile file may add to an ordinary picture's peak. */
const EXTRA_MB = 60;

describe('a small file that unpacks to a great deal', () => {
  let drawn: Buffer;
  let plain: Measured;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'hostile-pictures-'));
    drawn = await drawScene(1);
    plain = await measure(drawn);
  }, 40_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(['zTXt', 'iTXt'] as const)(
    'a PNG with packed text (%s) is hashed as the same picture, in ordinary memory',
    async (type) => {
      const bomb = withPngChunks(drawn, textBombs(type, 17, 7_000_000));
      expect(bomb.length).toBeLessThan(PICTURE_MAX_BYTES);
      const made = await measure(bomb);
      expect(made.hash).toBe(plain.hash);
      expect(made.megabytes).toBeLessThan(plain.megabytes + EXTRA_MB);
    },
    40_000,
  );

  it('a PNG or WebP whose EXIF points at one block again and again', async () => {
    const exif = exifBomb(5000, 60_000);
    const webp = await sharp(drawn).webp().toBuffer();
    for (const bytes of [
      withPngChunks(drawn, [pngChunk('eXIf', exif)]),
      webpOf([vp8x(8, 192, 192), webp.subarray(12), riffChunk('EXIF', exif)]),
    ]) {
      expect(bytes.length).toBeLessThan(PICTURE_MAX_BYTES);
      // eslint-disable-next-line no-await-in-loop
      const made = await measure(bytes);
      expect(made.ok).toBe(true);
      expect(made.megabytes).toBeLessThan(plain.megabytes + EXTRA_MB);
    }
  }, 60_000);

  it('a lossless WebP, or see-through layer, with a code table for every few pixels is not decoded', async () => {
    const whole = manyTables(200, 160);
    const layer = manyTables(200, 160, false);
    const under = await sharp({
      create: {
        width: layer.width,
        height: layer.height,
        channels: 3,
        background: '#336699',
      },
    })
      .webp()
      .toBuffer();
    for (const bytes of [
      webpOf([riffChunk('VP8L', whole.data)]),
      webpOf([
        vp8x(0x10, layer.width, layer.height),
        riffChunk('ALPH', Buffer.concat([Buffer.from([1]), layer.data])),
        under.subarray(12),
      ]),
    ]) {
      expect(bytes.length).toBeLessThan(PICTURE_MAX_BYTES);
      // eslint-disable-next-line no-await-in-loop
      const made = await measure(bytes);
      expect(made.reason).toBe('unreadable');
      expect(made.megabytes).toBeLessThan(plain.megabytes + EXTRA_MB);
    }
  }, 60_000);

  it('a legal JPEG of 2,649 scans, which the decoder itself would take', async () => {
    const scans = manyScans();
    expect(scans.length).toBeLessThan(PICTURE_MAX_BYTES);
    const pixels = await sharp(scans, { failOn: 'error' }).raw().toBuffer();
    expect(pixels).toHaveLength(8 * 8 * 3);
    // 'plain' would mean it had been decoded.
    expect(await hashPicture(scans)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });
});

describe('an ordinary picture with extras in it', () => {
  it('a small lossless or see-through WebP is still hashed', async () => {
    const drawn = await drawScene(1);
    const holed = await sharp(drawn)
      .ensureAlpha(0.5)
      .webp({ quality: 80 })
      .toBuffer();
    expect((await hashPicture(holed)).ok).toBe(true);
    const lossless = await sharp(drawn).webp({ lossless: true }).toBuffer();
    expect((await hashPicture(lossless)).ok).toBe(true);
  });

  it.each(['png', 'jpeg', 'webp'] as const)(
    'its rotation tag is still read: %s',
    async (format) => {
      const drawn = await drawScene(5);
      const tagged = await sharp(drawn)
        .withMetadata({ orientation: 6 })
        .toFormat(format)
        .toBuffer();
      expect((await sharp(tagged).metadata()).orientation).toBe(6);
      const untagged = await hashPicture(
        await sharp(drawn).toFormat(format).toBuffer(),
      );
      const made = await hashPicture(tagged);
      if (made.ok === false || untagged.ok === false) {
        throw new Error('no hash');
      }
      // Both ways up.
      expect(made.hash).toHaveLength(2 * untagged.hash.length);
      expect(made.hash.subarray(0, untagged.hash.length)).toEqual(
        untagged.hash,
      );
    },
  );
});
