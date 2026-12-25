import { describe, expect, it, vi } from 'vitest';

import { membersInGroupFrom } from '../../../src/lib/photoBackfill/inGroup.js';
import {
  SEEN_PHOTO_TTL_MS,
  SeenPhotos,
  photoPrint,
} from '../../../src/lib/photoBackfill/seenPhotos.js';

const ANA = { memberId: '1001', print: 'a' };
const KAI = { memberId: '1002', print: 'k' };

describe('which photos a leader was sent', () => {
  it('counts a photo only once it was sent', () => {
    const photos = new SeenPhotos();
    const token = photos.add('lead', ANA);
    const tick = [{ memberId: '1001', token }];
    expect(photos.find('lead', token)).toMatchObject(ANA);
    expect(photos.seen('lead', tick)).toEqual(new Map());
    photos.markServed('lead', token);
    expect(photos.seen('lead', tick)).toEqual(new Map([['1001', 'a']]));
  });

  it("is one leader's own: another leader's token is nothing", () => {
    const photos = new SeenPhotos();
    const token = photos.add('lead', ANA);
    expect(photos.find('other', token)).toBeUndefined();
    photos.markServed('other', token);
    expect(photos.seen('lead', [{ memberId: '1001', token }]).size).toBe(0);
    photos.markServed('lead', token);
    expect(photos.seen('other', [{ memberId: '1001', token }]).size).toBe(0);
  });

  it("one person's token does not stand for someone else", () => {
    const photos = new SeenPhotos();
    const token = photos.add('lead', ANA);
    photos.add('lead', KAI);
    photos.markServed('lead', token);
    expect(photos.seen('lead', [{ memberId: '1002', token }]).size).toBe(0);
    expect(
      photos.seen('lead', [{ memberId: '1001', token: 'made-up' }]).size,
    ).toBe(0);
  });

  it('ends after a while, and never holds more than its limit', () => {
    let at = 0;
    const photos = new SeenPhotos(() => at, 2);
    const first = photos.add('lead', ANA);
    const second = photos.add('lead', KAI);
    const third = photos.add('lead', ANA);
    expect(photos.find('lead', first)).toBeUndefined();
    expect(photos.find('lead', second)).toBeDefined();
    at = SEEN_PHOTO_TTL_MS;
    expect(photos.find('lead', second)).toBeUndefined();
    expect(photos.find('lead', third)).toBeUndefined();
  });

  it('a token says nothing about the person', () => {
    const token = new SeenPhotos().add('lead', ANA);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('two different photos have two prints', () => {
    expect(photoPrint(Buffer.from('a'))).not.toBe(photoPrint(Buffer.from('b')));
  });
});

describe('who is in the group now', () => {
  it('only ACTIVE and LEADER; everyone else, and whoever is missing, is not', async () => {
    const read = vi.fn(
      async () =>
        new Map(
          ['ACTIVE', 'LEADER', 'PENDING', 'BLOCKED', 'INACTIVE', ''].map(
            (status, i) => [String(i), { status }],
          ),
        ),
    );
    const ids = ['0', '1', '2', '3', '4', '5', '6'];
    expect(await membersInGroupFrom(read)(ids)).toEqual(new Set(['0', '1']));
    expect(read).toHaveBeenCalledWith(ids);
  });

  it('fails when the read fails, and asks nothing about nobody', async () => {
    const read = vi.fn(async () => {
      throw new Error('no answer');
    });
    await expect(membersInGroupFrom(read)(['1'])).rejects.toThrow('no answer');
    read.mockClear();
    expect(await membersInGroupFrom(read)([])).toEqual(new Set());
    expect(read).not.toHaveBeenCalled();
  });
});
