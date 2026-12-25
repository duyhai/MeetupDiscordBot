import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { drawIdentityPicture } from '../../../src/lib/alertPhotos/draw.js';
import {
  drawPhotoChanges,
  PhotoChange,
  readPhotoChanges,
} from '../../../src/lib/alertPhotos/identityPhotos.js';
import {
  formatIdentityDigest,
  layOutIdentityDigest,
  numberIdentityDigest,
} from '../../../src/lib/helpers/identity/digest.js';
import {
  IdentityNames,
  identityNameKey,
} from '../../../src/lib/helpers/identity/names.js';
import { IdentityChangeMetadata } from '../../../src/lib/repositories/identityTypes.js';
import { BLUE, plain, plenty, RED } from './helpers.js';

let red: Buffer;
let blue: Buffer;
beforeAll(async () => {
  red = await plain(RED);
  blue = await plain(BLUE);
});

const changed = (
  id: string,
  oldValue: string | null = 'a',
  newValue: string | null = 'b',
): PhotoChange => ({ id, oldValue, newValue });
const both = async (_id: string, side: 'old' | 'new') => {
  return side === 'old' ? red : blue;
};
const many = (count: number) =>
  Array.from({ length: count }, (_, i) => changed(String(i + 1)));

describe('readPhotoChanges', () => {
  it('says why a side is missing', async () => {
    const only =
      (side: 'old' | 'new', bytes = red) =>
      async (_id: string, asked: 'old' | 'new') => {
        return asked === side ? bytes : undefined;
      };
    const words = async (change: PhotoChange, read = both) => {
      const [row] = await readPhotoChanges([change], read, plenty);
      return [row?.before, row?.after].filter((v) => typeof v === 'string');
    };
    expect(await words(changed('1'))).toEqual([]);
    expect(await words(changed('1', null), only('new'))).toEqual(['none']);
    expect(await words(changed('1'), only('new'))).toEqual(['not-saved']);
    expect(await words(changed('1', 'a', null), only('old'))).toEqual([
      'removed',
    ]);
    expect(await words(changed('1'), only('old'))).toEqual(['not-saved']);
    const broken = async (_id: string, side: 'old' | 'new') => {
      return side === 'old' ? Buffer.from('broken') : blue;
    };
    expect(await words(changed('1'), broken)).toEqual(['unavailable']);
    const failing = async (_id: string, side: 'old' | 'new') => {
      if (side === 'old') throw new Error('db down');
      return blue;
    };
    expect(await words(changed('1'), failing)).toEqual(['unavailable']);
  });

  it('a change with no photo on either side gets no number', async () => {
    const read = async (id: string, side: 'old' | 'new') => {
      return id === '2' ? undefined : both(id, side);
    };
    const shown = await readPhotoChanges(many(3), read, plenty);
    expect(shown.map(({ id }) => id)).toEqual(['1', '3']);
  });

  it('shows 24 and reads no further, two photos at a time', async () => {
    let open = 0;
    let most = 0;
    const read = vi.fn(async (id: string, side: 'old' | 'new') => {
      open += 1;
      most = Math.max(most, open);
      await Promise.resolve();
      open -= 1;
      return both(id, side);
    });
    expect(await readPhotoChanges(many(100), read, plenty)).toHaveLength(24);
    expect(read).toHaveBeenCalledTimes(48);
    expect(most).toBe(2);
  });
});

describe('drawPhotoChanges', () => {
  it.each([
    [0, []],
    [1, [480]],
    [3, [480]],
    [10, [960, 960]],
    [24, [960, 960, 960, 960]],
  ])('%i photo changes', async (count, widths) => {
    const shown = await readPhotoChanges(many(count), both, plenty);
    const pictures = await drawPhotoChanges(shown, plenty);
    const sizes = await Promise.all(
      pictures.map(async ({ jpeg }) => (await sharp(jpeg).metadata()).width),
    );
    expect(sizes).toEqual(widths);
  });

  it('goes on with the row numbers in the second picture and after', async () => {
    const shown = await readPhotoChanges(many(14), both, plenty);
    const pictures = await drawPhotoChanges(shown, plenty);
    const drawnWith = (numbers: number[]) =>
      drawIdentityPicture(
        numbers.map((number) => ({ ...shown[number - 1], number })),
        plenty,
      );
    const expected = [
      await drawnWith([1, 2, 3, 4, 5, 6]),
      await drawnWith([7, 8, 9, 10, 11, 12]),
      await drawnWith([13, 14]),
    ];
    expect(pictures.map(({ jpeg }, i) => jpeg.equals(expected[i]))).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('describes each picture by its numbers only', async () => {
    const shown = await readPhotoChanges(many(7), both, plenty);
    expect(
      (await drawPhotoChanges(shown, plenty)).map(({ alt }) => alt),
    ).toEqual([
      'Photo changes 1 to 6: before on the left, after on the right.',
      'Photo change 7: before on the left, after on the right.',
    ]);
  });
});

const stats = { changeCount: 100, totalBytes: 1_000_000 };
const row = (
  i: number,
  over: Partial<IdentityChangeMetadata> = {},
): IdentityChangeMetadata => ({
  id: String(i),
  platform: 'meetup',
  scopeId: 'g',
  subjectId: String(100_200_300 + i),
  field: 'photo',
  oldValue: 'a',
  newValue: 'b',
  detectedAt: new Date('2026-12-24T18:01:00Z'),
  source: 'sweep',
  ...over,
});
const namesFor = (
  rows: IdentityChangeMetadata[],
  name: (i: number) => string,
): IdentityNames =>
  new Map(
    rows.map((r, i) => [
      identityNameKey(r.platform, r.scopeId, r.subjectId),
      name(i),
    ]),
  );
const layoutOf = (
  rows: IdentityChangeMetadata[],
  names: IdentityNames = new Map(),
) => layOutIdentityDigest(rows, stats, new Map(), names);
const bodyOf = (description: string) =>
  description.split('\n\n')[0].split('\n').filter(Boolean);

describe('numberIdentityDigest', () => {
  it('adds each number to the end of its own line', () => {
    const rows = [
      row(1),
      row(2, { field: 'name', oldValue: 'Sample A', newValue: 'Sample B' }),
      row(3),
    ];
    const { entry, notes, count } = numberIdentityDigest(layoutOf(rows), [
      '1',
      '3',
    ]);
    const lines = bodyOf(entry.description);
    expect(lines[0]).toMatch(/profile photo changed, \*\*picture 1\*\*$/);
    expect(lines[1]).toMatch(/"Sample B"$/);
    expect(lines[2]).toMatch(/profile photo changed, \*\*picture 2\*\*$/);
    expect([notes, count]).toEqual([[], 2]);
    // Nothing but the numbers differs from the post as it is without them.
    expect(entry.description.replace(/, \*\*picture \d+\*\*/g, '')).toBe(
      formatIdentityDigest(rows, stats, new Map()).description,
    );
  });

  it('a post too full for the numbers keeps every line and shows 24, listed by their pictures', () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i + 1));
    const names = namesFor(rows, (i) => `Sample ${i + 1}`);
    const layout = layoutOf(rows, names);
    const before = formatIdentityDigest(rows, stats, new Map(), names);
    const ids = layout.lines.slice(0, 24).map(({ change }) => change.id);
    const { entry, notes, count } = numberIdentityDigest(layout, ids, names);
    expect(entry).toEqual(before);
    expect(entry.description).toContain('run /meetup_identity_report');
    expect(count).toBe(24);
    expect(notes).toHaveLength(4);
    expect(bodyOf(notes[1])[0]).toBe('**7** Sample 7, profile photo');
    // Every number is about a line that is in the post.
    ids.forEach((id) => {
      expect(entry.description).toContain(`[Sample ${id}]`);
    });
  });

  it('no name can make the message larger than Discord takes', () => {
    for (const length of [1, 20, 64, 500]) {
      for (const platform of ['meetup', 'discord'] as const) {
        const rows = Array.from({ length: 200 }, (_, i) =>
          row(i + 1, {
            platform,
            field: platform === 'meetup' ? 'photo' : 'member_avatar',
            subjectId: String(111111111111111111n + BigInt(i)),
          }),
        );
        const names = namesFor(rows, () => '*'.repeat(length));
        const layout = layoutOf(rows, names);
        const ids = layout.lines.slice(0, 24).map(({ change }) => change.id);
        const { entry, notes, count } = numberIdentityDigest(
          layout,
          ids,
          names,
        );
        expect(entry.description.length).toBeLessThanOrEqual(4096);
        expect(Math.max(0, ...notes.map((n) => n.length))).toBeLessThanOrEqual(
          1024,
        );
        const all =
          entry.title.length +
          entry.description.length +
          notes.reduce(
            (sum, n) => sum + n.length + 'In this picture'.length,
            0,
          );
        expect(all).toBeLessThanOrEqual(6000);
        expect(count).toBeGreaterThan(0);
        expect(bodyOf(entry.description)).toHaveLength(
          bodyOf(
            formatIdentityDigest(rows, stats, new Map(), names).description,
          ).length,
        );
      }
    }
  });
});
