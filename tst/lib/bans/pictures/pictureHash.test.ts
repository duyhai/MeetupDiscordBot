import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  hashPicture,
  isSamePicture,
  PICTURE_MAX_BYTES,
  pictureDistance,
  SAME_PICTURE_MAX_DISTANCE,
} from '../../../../src/lib/bans/pictures/pictureHash.js';
import { PICTURE_HASH_BYTES } from '../../../../src/lib/bans/pictures/types.js';
import {
  drawCentred,
  drawFaintNoise,
  drawFlat,
  drawScene,
} from './drawnImages.js';

async function hashOf(bytes: Buffer): Promise<Buffer> {
  const made = await hashPicture(bytes);
  if (made.ok === false) {
    throw new Error(`no hash: ${made.reason}`);
  }
  return made.hash;
}

const COPIES: Record<string, (b: Buffer) => Promise<Buffer>> = {
  'JPEG quality 90': (b) => sharp(b).jpeg({ quality: 90 }).toBuffer(),
  'JPEG quality 40': (b) => sharp(b).jpeg({ quality: 40 }).toBuffer(),
  '80 px at quality 80': (b) =>
    sharp(b).resize(80).jpeg({ quality: 80 }).toBuffer(),
  '80 px at quality 40': (b) =>
    sharp(b).resize(80).jpeg({ quality: 40 }).toBuffer(),
  '512 px at quality 70': (b) =>
    sharp(b).resize(512).jpeg({ quality: 70 }).toBuffer(),
  '256 px WebP': (b) => sharp(b).resize(256).webp({ quality: 60 }).toBuffer(),
};

describe('copies of one picture', () => {
  it.each(Object.keys(COPIES))(
    'are found as the same: %s',
    async (name) => {
      let found = 0;
      const tried = 60;
      for (let seed = 1; seed <= tried / 2; seed += 1) {
        for (const draw of [drawScene, drawCentred]) {
          // eslint-disable-next-line no-await-in-loop
          const original = await draw(seed);
          // eslint-disable-next-line no-await-in-loop
          const copy = await COPIES[name](original);
          // eslint-disable-next-line no-await-in-loop
          const [a, b] = await Promise.all([
            hashPicture(original),
            hashPicture(copy),
          ]);
          // One drawn too dull to compare counts as not found.
          if (a.ok === true && b.ok === true && isSamePicture(a.hash, b.hash)) {
            found += 1;
          }
        }
      }
      expect(found / tried).toBeGreaterThanOrEqual(0.9);
    },
    60_000,
  );
});

describe('different pictures', () => {
  /** Pairs within the limit among `count` pictures, every pair compared. */
  async function falseMatches(
    draw: (seed: number, size: number) => Promise<Buffer>,
    count: number,
  ): Promise<number> {
    const hashes: Buffer[] = [];
    for (let seed = 1; seed <= count; seed += 1) {
      // eslint-disable-next-line no-await-in-loop
      const made = await hashPicture(await draw(seed, 64));
      if (made.ok === true) {
        hashes.push(made.hash);
      }
    }
    // Nearly all of them have enough in them to be compared.
    expect(hashes.length).toBeGreaterThan(count * 0.97);
    let same = 0;
    for (let i = 0; i < hashes.length; i += 1) {
      for (let j = i + 1; j < hashes.length; j += 1) {
        if (isSamePicture(hashes[i], hashes[j])) {
          same += 1;
        }
      }
    }
    return same;
  }

  it('2,000 drawn scenes: no two are taken for the same', async () => {
    expect(await falseMatches(drawScene, 2000)).toBe(0);
  }, 120_000);

  it('2,000 pictures with one and the same layout: at most 1 pair in 100,000', async () => {
    const pairs = (2000 * 1999) / 2;
    expect(await falseMatches(drawCentred, 2000)).toBeLessThanOrEqual(
      pairs / 100_000,
    );
  }, 120_000);
});

describe('pictures with nothing in them', () => {
  it('two different single-colour pictures get no hash, so they never match', async () => {
    const plain = { ok: false, reason: 'plain' };
    expect(await hashPicture(await drawFlat([200, 30, 30]))).toEqual(plain);
    expect(await hashPicture(await drawFlat([20, 90, 220]))).toEqual(plain);
    expect(await hashPicture(await drawFlat([255, 255, 255]))).toEqual(plain);
  });

  it('nor does faint noise, compressed or not', async () => {
    for (const strength of [2, 8, 20]) {
      // eslint-disable-next-line no-await-in-loop
      const noise = await drawFaintNoise(3, strength);
      // eslint-disable-next-line no-await-in-loop
      const jpeg = await sharp(noise).jpeg({ quality: 50 }).toBuffer();
      for (const bytes of [noise, jpeg]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await hashPicture(bytes)).toEqual({
          ok: false,
          reason: 'plain',
        });
      }
    }
  });

  it('nor a fully see-through picture', async () => {
    const clear = await sharp({
      create: {
        width: 80,
        height: 80,
        channels: 4,
        background: { r: 9, g: 9, b: 9, alpha: 0 },
      },
    })
      .png()
      .toBuffer();
    expect(await hashPicture(clear)).toEqual({ ok: false, reason: 'plain' });
  });
});

describe('what is decoded', () => {
  const unreadable = { ok: false, reason: 'unreadable' };

  it('JPEG, PNG and WebP only: not GIF, SVG, TIFF or random bytes', async () => {
    const drawn = await drawScene(1);
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
    );
    // Drawn by this file's own sharp before any decoder is blocked or not:
    // writing is never blocked.
    const others = [
      await sharp(drawn).gif().toBuffer(),
      await sharp(drawn).tiff().toBuffer(),
      svg,
      Buffer.from('not a picture at all'),
      Buffer.alloc(0),
    ];
    for (const bytes of others) {
      // eslint-disable-next-line no-await-in-loop
      expect(await hashPicture(bytes)).toEqual(unreadable);
    }
  });

  it('every other decoder is blocked in the library too', async () => {
    const drawn = await drawScene(1);
    await hashPicture(drawn);
    const gif = await sharp(drawn).gif().toBuffer();
    await expect(sharp(gif).raw().toBuffer()).rejects.toThrow();
  });

  it('nothing over the byte cap', async () => {
    const drawn = await drawScene(1);
    const padded = (size: number) =>
      Buffer.concat([drawn, Buffer.alloc(size - drawn.length)]);
    expect((await hashPicture(padded(150 * 1024))).ok).toBe(true);
    expect(await hashPicture(padded(150 * 1024 + 1))).toEqual(unreadable);
  });

  it('nothing over the pixel cap, however few bytes it is', async () => {
    const wide = await sharp({
      create: {
        width: 2001,
        height: 2000,
        channels: 3,
        background: '#336699',
      },
    })
      .png()
      .toBuffer();
    expect(wide.length).toBeLessThan(PICTURE_MAX_BYTES);
    expect(await hashPicture(wide)).toEqual(unreadable);
  });

  it('a cut-off file is unreadable, not a crash', async () => {
    const jpeg = await sharp(await drawScene(1))
      .jpeg()
      .toBuffer();
    expect(
      await hashPicture(jpeg.subarray(0, Math.floor(jpeg.length / 2))),
    ).toEqual(unreadable);
  });

  it('only the first frame of an animated picture', async () => {
    const first = await drawScene(1);
    const second = await drawScene(2);
    const animated = await sharp([first, second], {
      join: { animated: true },
    })
      .webp({ lossless: true })
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(2);
    expect(isSamePicture(await hashOf(animated), await hashOf(first))).toBe(
      true,
    );
  });
});

describe('pictureDistance', () => {
  it('is 0 for one picture, the same both ways, and far for a mirror image', async () => {
    const drawn = await drawScene(4);
    const a = await hashOf(drawn);
    const b = await hashOf(await sharp(drawn).flop().toBuffer());
    expect(a).toHaveLength(PICTURE_HASH_BYTES);
    expect(pictureDistance(a, a)).toBe(0);
    expect(pictureDistance(a, b)).toBe(pictureDistance(b, a));
    expect(pictureDistance(a, b)).toBeGreaterThan(SAME_PICTURE_MAX_DISTANCE);
  });

  it('something that is not a hash is never the same', () => {
    expect(isSamePicture(Buffer.alloc(3), Buffer.alloc(3))).toBe(false);
  });
});
