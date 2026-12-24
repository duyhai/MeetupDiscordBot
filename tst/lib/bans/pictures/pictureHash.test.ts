import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  hashPicture,
  isSamePicture,
  PICTURE_MAX_BYTES,
  pictureDifference,
  SAME_PICTURE_LIMITS,
  SAME_STEPS_MAX,
  stepsApart,
} from '../../../../src/lib/bans/pictures/pictureHash.js';
import {
  COLOUR_CELLS,
  GREY_CELLS,
  PICTURE_HASH_BYTES,
} from '../../../../src/lib/bans/pictures/types.js';
import {
  drawCentred,
  drawDim,
  drawFaintNoise,
  drawFlat,
  drawKind,
  drawScene,
  PICTURE_KINDS,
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

describe('different pictures of the same kind', () => {
  // 600 of each: 179,700 pairs a kind. The PR has the larger measurement.
  it.each(PICTURE_KINDS)(
    'none is taken for another, and copies are still found: %s',
    async (kind) => {
      const hashes: Buffer[] = [];
      let found = 0;
      let copies = 0;
      for (let seed = 1; seed <= 600; seed += 1) {
        // eslint-disable-next-line no-await-in-loop
        const drawn = await drawKind(kind, seed, 72);
        // eslint-disable-next-line no-await-in-loop
        const made = await hashPicture(drawn);
        if (made.ok === true) {
          hashes.push(made.hash);
        }
        if (seed <= 40) {
          // eslint-disable-next-line no-await-in-loop
          const full = await drawKind(kind, seed);
          // eslint-disable-next-line no-await-in-loop
          const copy = await sharp(full).jpeg({ quality: 80 }).toBuffer();
          // eslint-disable-next-line no-await-in-loop
          const [one, other] = await Promise.all([
            hashPicture(full),
            hashPicture(copy),
          ]);
          // One drawn too dark to compare is not counted.
          if (one.ok === true) {
            copies += 1;
            if (other.ok === true && isSamePicture(one.hash, other.hash)) {
              found += 1;
            }
          }
        }
      }
      expect(copies).toBeGreaterThan(20);
      let same = 0;
      for (let i = 0; i < hashes.length; i += 1) {
        for (let j = i + 1; j < hashes.length; j += 1) {
          if (isSamePicture(hashes[i], hashes[j])) {
            same += 1;
          }
        }
      }
      expect(same).toBe(0);
      expect(found / copies).toBeGreaterThanOrEqual(0.9);
    },
    120_000,
  );
});

describe('a picture with a rotation tag', () => {
  it.each([2, 3, 4, 5, 6, 7, 8])(
    'is found against the upright copy and against the untagged pixels: tag %i',
    async (orientation) => {
      const pixels = await drawScene(5);
      const tagged = await sharp(pixels)
        .withMetadata({ orientation })
        .jpeg({ quality: 90 })
        .toBuffer();
      expect((await sharp(tagged).metadata()).orientation).toBe(orientation);
      const upright = await sharp(tagged).autoOrient().jpeg().toBuffer();
      const hash = await hashOf(tagged);
      expect(isSamePicture(hash, await hashOf(upright))).toBe(true);
      expect(isSamePicture(await hashOf(upright), hash)).toBe(true);
      expect(isSamePicture(hash, await hashOf(pixels))).toBe(true);
      expect(isSamePicture(hash, await hashOf(await drawScene(6)))).toBe(false);
    },
  );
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
    const drawn = await sharp(await drawScene(1))
      .jpeg()
      .toBuffer();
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

  it('an ordinary JPEG written in several scans is read', async () => {
    const jpeg = await sharp(await drawScene(1))
      .jpeg({ progressive: true })
      .toBuffer();
    expect((await hashPicture(jpeg)).ok).toBe(true);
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

describe('dark, simple pictures', () => {
  // Few details, so nearly all that differs is colour, and in the dark that
  // is a few levels of 255. The PR has the larger measurement.
  it.each([7, 15, 29])(
    '600 different ones at average brightness %i: none is taken for another',
    async (brightness) => {
      const hashes: Buffer[] = [];
      for (let seed = 1; seed <= 600; seed += 1) {
        // eslint-disable-next-line no-await-in-loop
        const made = await hashPicture(await drawDim(seed, brightness, 72));
        if (made.ok === true) {
          hashes.push(made.hash);
        }
      }
      expect(hashes.length).toBeGreaterThan(400);
      let same = 0;
      for (let i = 0; i < hashes.length; i += 1) {
        for (let j = i + 1; j < hashes.length; j += 1) {
          if (isSamePicture(hashes[i], hashes[j])) {
            same += 1;
          }
        }
      }
      expect(same).toBe(0);
    },
    120_000,
  );

  it('ordinary copies of them are still found', async () => {
    let found = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      // eslint-disable-next-line no-await-in-loop
      const drawn = await drawDim(seed, 15);
      // eslint-disable-next-line no-await-in-loop
      const copy = await sharp(drawn).resize(180).jpeg().toBuffer();
      // eslint-disable-next-line no-await-in-loop
      if (isSamePicture(await hashOf(drawn), await hashOf(copy))) {
        found += 1;
      }
    }
    expect(found / 60).toBeGreaterThanOrEqual(0.9);
  }, 60_000);
});

describe('each limit of the comparison, on its own', () => {
  type Change = (cell: number, channel: number) => number;
  const GREY = GREY_CELLS * GREY_CELLS;
  const COLOUR = COLOUR_CELLS * COLOUR_CELLS;
  const sign = (n: number): number => 1 - 2 * (n % 2);

  /** A made-up hash: 60 levels lighter and darker, colour by `strength`. */
  function made(
    strength: number,
    grey: Change = () => 0,
    colour: Change = () => 0,
    steps = 0,
  ): Buffer {
    // Every step up, clear and there, but for the first few.
    const signs = Buffer.alloc(16, 255);
    signs[0] = 255 << steps;
    return Buffer.concat([
      signs,
      Buffer.alloc(32, 255),
      Buffer.from(
        Array.from({ length: GREY }, (_, i) => 120 + 60 * sign(i) + grey(i, 0)),
      ),
      ...[0, 1, 2].map((channel) =>
        Buffer.from(
          Array.from(
            { length: COLOUR },
            (_, i) => 120 + strength * sign(i) + colour(i, channel),
          ),
        ),
      ),
    ]);
  }
  // Half up and half down, and not in step with the picture itself.
  const both: Change = (i) => sign(i >> 1);

  it.each<[string, number, Buffer, Buffer]>([
    [
      'steps',
      60,
      made(60, undefined, undefined, 5),
      made(60, undefined, undefined, 6),
    ],
    [
      'contrast',
      60,
      made(60, (i) => 11 * both(i, 0)),
      made(60, (i) => 13 * both(i, 0)),
    ],
    [
      'greyWorst',
      60,
      made(60, (i) => 24 * Number(i === 7)),
      made(60, (i) => 25 * Number(i === 7)),
    ],
    [
      'colourMean',
      60,
      made(60, undefined, (i) => 3 * both(i, 0)),
      made(60, undefined, (i) => 4 * both(i, 0)),
    ],
    [
      'colourShift',
      60,
      made(60, undefined, (_, channel) => 2 * Number(channel === 0)),
      made(60, undefined, (_, channel) => 3 * Number(channel === 0)),
    ],
    [
      'colourPart',
      20,
      made(20, undefined, (i) => both(i, 0)),
      made(20, undefined, (i) => 2 * both(i, 0)),
    ],
    [
      'shiftPart',
      10,
      made(10, undefined, (_, channel) => 1 * Number(channel === 0)),
      made(10, undefined, (_, channel) => 2 * Number(channel === 0)),
    ],
  ])('%s', (name, strength, inside, outside) => {
    const original = made(strength);
    expect(original).toHaveLength(PICTURE_HASH_BYTES);
    expect(isSamePicture(original, inside)).toBe(true);
    expect(isSamePicture(original, outside)).toBe(false);
    // It is this limit and no other that is broken.
    const by = pictureDifference(original, outside);
    const broken = Object.entries(SAME_PICTURE_LIMITS)
      .filter(([key, limit]) => by[key as keyof typeof by] > limit)
      .map(([key]) => key);
    if (stepsApart(original, outside) > SAME_STEPS_MAX) {
      broken.push('steps');
    }
    expect(broken).toEqual([name]);
  });
});

describe('the comparison', () => {
  it('is the same both ways, exact for one picture, and not fooled by a mirror image', async () => {
    const drawn = await drawScene(4);
    const a = await hashOf(drawn);
    const b = await hashOf(await sharp(drawn).flop().toBuffer());
    expect(a).toHaveLength(PICTURE_HASH_BYTES);
    expect(stepsApart(a, a)).toBe(0);
    expect(pictureDifference(a, a)).toEqual({
      contrast: 0,
      greyWorst: 0,
      colourMean: 0,
      colourShift: 0,
      colourPart: 0,
      shiftPart: 0,
    });
    expect(stepsApart(a, b)).toBe(stepsApart(b, a));
    expect(isSamePicture(a, b)).toBe(false);
  });

  it('the same shapes in another colour are another picture', async () => {
    const drawn = await drawScene(4);
    const tinted = await sharp(drawn)
      .recomb([
        [0, 0, 1],
        [0, 1, 0],
        [1, 0, 0],
      ])
      .toBuffer();
    expect(isSamePicture(await hashOf(drawn), await hashOf(tinted))).toBe(
      false,
    );
  });

  it('something that is not a hash is never the same', () => {
    expect(isSamePicture(Buffer.alloc(3), Buffer.alloc(3))).toBe(false);
  });
});
