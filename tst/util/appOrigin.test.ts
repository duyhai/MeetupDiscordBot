import { describe, expect, it } from 'vitest';

import { httpsOriginOr } from '../../src/util/appOrigin.js';

const FALLBACK = 'https://1.5genasians.org';

describe('httpsOriginOr', () => {
  it('keeps only the origin of an https URL', () => {
    expect(httpsOriginOr('https://example.org', FALLBACK)).toBe(
      'https://example.org',
    );
    expect(httpsOriginOr(' https://Example.org/path/?q=1 ', FALLBACK)).toBe(
      'https://example.org',
    );
    expect(
      httpsOriginOr('https://meetup-discord-bot.herokuapp.com/', FALLBACK),
    ).toBe('https://meetup-discord-bot.herokuapp.com');
  });

  it('falls back when unset, blank, not https, with userinfo, or not a URL', () => {
    for (const raw of [
      undefined,
      '',
      '   ',
      'http://example.org',
      'https://user:pw@example.org',
      'example.org',
      'javascript:alert(1)',
    ]) {
      expect(httpsOriginOr(raw, FALLBACK), String(raw)).toBe(FALLBACK);
    }
  });
});
