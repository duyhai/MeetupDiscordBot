/* eslint-disable no-await-in-loop -- one small picture after another */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  BAN_SIDE,
  drawBanPicture,
  drawIdentityPicture,
  IDENTITY_SIDE,
  readSquare,
} from '../../../src/lib/alertPhotos/draw.js';
import { drawScene } from '../bans/pictures/drawnImages.js';
import {
  BLUE,
  colourAt,
  GREEN,
  jpegParts,
  near,
  plain,
  plenty,
  RED,
} from './helpers.js';

const WORDS = path.resolve(
  import.meta.dirname,
  '../../../src/lib/alertPhotos/words',
);

/** Files the decoder must refuse, made before the picture code locks sharp. */
const refused: Record<string, Buffer> = {};
let tagged: Buffer;
let sideways: Buffer;

beforeAll(async () => {
  const scene = await drawScene(3);
  refused.gif = await sharp(scene).gif().toBuffer();
  refused.tiff = await sharp(scene).tiff().toBuffer();
  refused.avif = await sharp(scene).avif().toBuffer();
  refused.svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>',
  );
  refused['animated webp'] = await sharp([scene, await drawScene(4)], {
    join: { animated: true },
  })
    .webp()
    .toBuffer();
  refused['cut short'] = (await sharp(scene).jpeg().toBuffer()).subarray(
    0,
    900,
  );
  refused.empty = Buffer.alloc(0);
  refused.text = Buffer.from('<html>not here</html>');
  refused['too many bytes'] = Buffer.concat([
    await sharp(scene).jpeg().toBuffer(),
    Buffer.alloc(200_000),
  ]);
  refused['too wide'] = await plain(RED, 5000, 2);
  tagged = await sharp(scene)
    .withExif({
      IFD0: { Copyright: 'SECRET-OWNER', Artist: 'SECRET-NAME' },
      IFD3: { GPSLatitude: '51/1 30/1 0/1', GPSLatitudeRef: 'N' },
    })
    .jpeg()
    .toBuffer();
  // Red on top, blue below, with a tag that says to turn it a quarter right.
  sideways = await sharp({
    create: { width: 60, height: 60, channels: 3, background: 'blue' },
  })
    .composite([{ input: await plain(RED, 60, 30), left: 0, top: 0 }])
    .jpeg({ quality: 100 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
});

describe('readSquare', () => {
  it('reads JPEG, PNG and WebP', async () => {
    const png = await plain(RED);
    for (const file of [
      png,
      await sharp(png).jpeg().toBuffer(),
      await sharp(png).webp().toBuffer(),
    ]) {
      const square = await readSquare(file, 40, plenty);
      expect(square).toHaveLength(40 * 40 * 3);
      expect(near([...square.subarray(0, 3)], RED)).toBe(true);
    }
  });

  it('refuses every other file, and one that is broken or too large', async () => {
    for (const [name, file] of Object.entries(refused)) {
      expect(await readSquare(file, 40, plenty), name).toBeUndefined();
    }
  });

  it('leaves the other decoders blocked for the whole process', async () => {
    await readSquare(await plain(RED), 40, plenty);
    for (const name of ['gif', 'tiff', 'svg', 'avif']) {
      await expect(
        sharp(refused[name]).raw().toBuffer(),
        name,
      ).rejects.toThrow();
    }
  });

  it('shows all of a photo that is not square', async () => {
    const square = await readSquare(await plain(RED, 40, 80), 40, plenty);
    const at = (x: number, y: number) => {
      const from = (y * 40 + x) * 3;
      return [...square.subarray(from, from + 3)];
    };
    expect(near(at(20, 0), RED)).toBe(true);
    expect(near(at(20, 39), RED)).toBe(true);
    expect(near(at(1, 20), RED)).toBe(false);
  });

  it('turns a photo the way its tag says', async () => {
    const square = await readSquare(sideways, 40, plenty);
    const at = (x: number) => [
      ...square.subarray((20 * 40 + x) * 3, (20 * 40 + x) * 3 + 3),
    ];
    expect(at(35)[0]).toBeGreaterThan(150);
    expect(at(5)[2]).toBeGreaterThan(150);
  });
});

describe('the finished pictures', () => {
  const square = async (rgb: typeof RED, side: number) =>
    readSquare(await plain(rgb), side, plenty);

  it('a ban alert has the ban photo left and the person right', async () => {
    const jpeg = await drawBanPicture(
      await square(RED, BAN_SIDE),
      await square(BLUE, BAN_SIDE),
      plenty,
    );
    expect(await sharp(jpeg).metadata()).toMatchObject({
      format: 'jpeg',
      width: 800,
      height: 456,
    });
    expect(near(await colourAt(jpeg, 200, 250), RED)).toBe(true);
    expect(near(await colourAt(jpeg, 600, 250), BLUE)).toBe(true);
  });

  it('a missing side is a grey square with words', async () => {
    const jpeg = await drawBanPicture(
      'ban-none',
      await square(BLUE, BAN_SIDE),
      plenty,
    );
    expect(near(await colourAt(jpeg, 20, 80), [60, 62, 71])).toBe(true);
    const words = await sharp(jpeg)
      .extract({ left: 40, top: 200, width: 316, height: 120 })
      .stats();
    expect(words.channels[0].max).toBeGreaterThan(180);
  });

  it('holds nothing of the files it came from: no EXIF, place, name or profile', async () => {
    expect(tagged.toString('latin1')).toContain('SECRET');
    const jpeg = await drawBanPicture(
      await readSquare(tagged, BAN_SIDE, plenty),
      await readSquare(tagged, BAN_SIDE, plenty),
      plenty,
    );
    // Application parts other than JFIF's (e0) and comments (fe) carry data.
    expect(
      jpegParts(jpeg).filter((part) => /^(e[1-9a-f]|fe)$/.test(part)),
    ).toEqual([]);
    expect(jpeg.toString('latin1')).not.toMatch(/SECRET|Exif|ICC_PROFILE|xmp/i);
    const { exif, icc, xmp, iptc } = await sharp(jpeg).metadata();
    expect([exif, icc, xmp, iptc]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    [1, 480, 212],
    [3, 480, 548],
    [4, 960, 548],
    [6, 960, 548],
  ])('%i photo changes: %i by %i', async (count, width, height) => {
    const row = {
      before: await square(RED, IDENTITY_SIDE),
      after: await square(GREEN, IDENTITY_SIDE),
    };
    const jpeg = await drawIdentityPicture(
      Array.from({ length: count }, (_, i) => ({ number: i + 1, ...row })),
      plenty,
    );
    expect(await sharp(jpeg).metadata()).toMatchObject({ width, height });
    expect(near(await colourAt(jpeg, 134, 120), RED)).toBe(true);
    expect(near(await colourAt(jpeg, 374, 120), GREEN)).toBe(true);
  });
});

describe('the words', () => {
  it('are there for every number and place, as small grey PNGs', async () => {
    const files = readdirSync(WORDS).sort();
    const fixed = [
      'after',
      'arrow',
      'ban-none',
      'ban-photo',
      'ban-unavailable',
      'before',
      'none',
      'not-saved',
      'person-now',
      'removed',
      'unavailable',
    ];
    const numbers = Array.from({ length: 24 }, (_, i) => `n${i + 1}`);
    expect(files).toEqual([...fixed, ...numbers].map((w) => `${w}.png`).sort());
    for (const file of files) {
      const bytes = readFileSync(path.join(WORDS, file));
      expect(bytes.length).toBeLessThan(10_000);
      const { width, height, channels } = await sharp(bytes).metadata();
      const most = /^(ban-|person)/.test(file) ? BAN_SIDE : IDENTITY_SIDE;
      expect([channels, width < most, height < most]).toEqual([1, true, true]);
    }
  });
});
