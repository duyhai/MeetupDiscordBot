import { describe, expect, it } from 'vitest';

import { SEEN_PHOTO_TTL_MS } from '../../../src/lib/photoBackfill/seenPhotos.js';
import { Unticked } from '../../../src/lib/photoBackfill/unticked.js';

describe('who a leader unticked in a refused save', () => {
  it('is kept per leader; someone ticked again is not kept', () => {
    const unticked = new Unticked();
    unticked.keep('lead', ['1001', '1002', '1003'], new Set(['1003']));
    expect(unticked.of('lead')).toEqual(new Set(['1001', '1002']));
    expect(unticked.of('other')).toBeUndefined();
    unticked.keep('lead', ['1001', '1003'], new Set(['1001']));
    expect(unticked.of('lead')).toEqual(new Set(['1002', '1003']));
  });

  it('a save of another page ends only what was on that page', () => {
    const unticked = new Unticked();
    unticked.keep('lead', ['1001', '1002'], new Set());
    unticked.saved('lead', ['1002', '1051']);
    expect(unticked.of('lead')).toEqual(new Set(['1001']));
    unticked.saved('lead', ['1001']);
    expect(unticked.of('lead')).toBeUndefined();
    unticked.saved('other', ['1001']);
    expect(unticked.of('other')).toBeUndefined();
  });

  it('tells who the leader unticked from who only never was ticked', () => {
    const unticked = new Unticked();
    unticked.keep('lead', ['1003'], new Set());
    unticked.keep('lead', ['1001', '1002', '1003'], new Set(['1002']), false);
    expect(unticked.of('lead')).toEqual(new Set(['1003', '1001']));
    expect(unticked.chose('lead', '1001')).toBe(false);
    expect(unticked.chose('lead', '1002')).toBe(false);
    expect(unticked.chose('other', '1001')).toBe(false);
    // Unticked by the leader before: that stands.
    expect(unticked.chose('lead', '1003')).toBe(true);
    unticked.keep('lead', ['1001'], new Set());
    expect(unticked.chose('lead', '1001')).toBe(true);
  });

  it('is not known any more after as long as a photo counts as seen', () => {
    let at = 0;
    const unticked = new Unticked(() => at);
    unticked.keep('lead', ['1001'], new Set());
    at = SEEN_PHOTO_TTL_MS - 1;
    expect(unticked.of('lead')).toEqual(new Set(['1001']));
    at += 1;
    expect(unticked.of('lead')).toBeUndefined();
  });
});
