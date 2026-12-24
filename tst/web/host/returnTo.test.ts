import { describe, expect, it } from 'vitest';

import {
  HOST_NEXT_COOKIE,
  NEXT_MAX_AGE_SEC,
  PAY_PATH,
  isMoneyAddress,
  isMoneyPath,
  isPayPath,
  openNext,
  safeReturnPath,
  sealNext,
} from '../../../src/web/host/returnTo.js';

const SECRET = 's'.repeat(48);

describe('safeReturnPath', () => {
  it.each([
    '/host',
    '/host/pay/k3x9mm',
    '/host/calendar?view=list',
    '/host/create',
    '/host/path/cohost?event=123&tab=open',
    '/host/wrapped?year=2026',
  ])('accepts the host page %s', (path) => {
    expect(safeReturnPath(path)).toBe(path);
  });

  it.each([
    ['protocol-relative', '//evil.example'],
    ['protocol-relative under the prefix', '/host//evil.example'],
    ['a backslash', '/\\evil.example'],
    ['a backslash after the prefix', '/host\\evil.example'],
    ['a backslash inside', '/host/\\evil.example'],
    ['an absolute URL', 'https://evil.example/host'],
    ['an absolute URL without a scheme name', '://evil.example/host'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['a parent segment', '/host/../dashboard'],
    ['a parent segment at the end', '/host/calendar/..'],
    ['a dot segment', '/host/./calendar'],
    ['an encoded slash', '/host%2f%2fevil'],
    ['an encoded slash, upper case', '/host/%2F%2Fevil.example'],
    ['an encoded backslash', '/host/%5Cevil.example'],
    ['an encoded dot segment', '/host/%2e%2e/dashboard'],
    ['a double-encoded slash', '/host/%252f%252fevil'],
    ['a look-alike prefix', '/hostile'],
    ['a look-alike prefix with a dot', '/host.evil.example'],
    ['a user-info trick', '/host@evil.example'],
    ['another site of ours', '/dashboard'],
    ['the site root', '/'],
    ['a sign-in start', '/host/auth/meetup/start'],
    ['a sign-in callback', '/host/auth/discord/callback?code=c'],
    ['the auth folder', '/host/auth'],
    ['the login page', '/host/login'],
    ['the login page with a query', '/host/login?next=/host/login'],
    ['sign-out', '/host/logout'],
    ['a trailing slash', '/host/'],
    ['an empty segment', '/host//calendar'],
    ['a fragment', '/host/calendar#x'],
    ['a second question mark', '/host/calendar?a=1?b=2'],
    ['an encoded value in the query', '/host/calendar?next=%2F%2Fevil'],
    ['a URL in the query', '/host/calendar?u=https://evil.example'],
    ['a carriage return', '/host/calendar\r'],
    ['a line feed', '/host/calendar\n'],
    ['a header split', '/host/calendar\r\nSet-Cookie: a=b'],
    ['a line feed before the path', '\n/host/calendar'],
    ['an encoded line feed', '/host/calendar%0d%0aSet-Cookie:a=b'],
    ['a tab', '/host/cal\tendar'],
    ['a NUL', '/host/calendar\0'],
    ['a space', '/host/cal endar'],
    ['leading white space', ' /host/calendar'],
    ['a quote', '/host/"onmouseover=x'],
    ['a tag', '/host/<script>'],
    ['a semicolon', '/host/calendar;x=1'],
    ['a non-ASCII look-alike slash', '/host/\u2215\u2215evil.example'],
    ['a full-width path', '/\uff48ost/calendar'],
    ['an empty string', ''],
  ])('refuses %s', (_what, value) => {
    expect(safeReturnPath(value)).toBeUndefined();
  });

  it('refuses an overlong value, and accepts one at the limit', () => {
    expect(safeReturnPath(`/host/${'a'.repeat(600)}`)).toBeUndefined();
    expect(safeReturnPath(`/host/${'a'.repeat(195)}`)).toBeUndefined();
    const atLimit = `/host/${'a'.repeat(194)}`;
    expect(atLimit).toHaveLength(200);
    expect(safeReturnPath(atLimit)).toBe(atLimit);
  });

  it.each([
    undefined,
    null,
    42,
    true,
    ['/host'],
    ['/host/calendar', '/host/create'],
    { toString: () => '/host/calendar' },
  ])('refuses the non-string %j', (value) => {
    expect(safeReturnPath(value)).toBeUndefined();
  });
});

describe('isPayPath', () => {
  it('is true for a six-character slug under /host/pay', () => {
    expect(isPayPath('/host/pay/k3x9mm')).toBe(true);
    expect(isPayPath('/host/pay/aaaaaa')).toBe(true);
    expect(PAY_PATH.test('/host/pay/k3x9mm')).toBe(true);
  });

  it.each([
    '/host/pay/K3X9MM',
    '/host/pay/k3x9',
    '/host/pay/k3x9mm/x',
    '/host/pay/k3x9mm?app=venmo',
    '/host/pay/k3x9mm\n',
    '/host/pay/k3x9ml', // l is not in the slug alphabet
    '/host/pay/k3x9m0',
    '/host/pay/',
    '/host/pay',
    '/pay/k3x9mm',
    '/host/calendar',
  ])('is false for %j', (path) => {
    expect(isPayPath(path)).toBe(false);
  });
});

describe('isMoneyAddress', () => {
  it.each([
    'http://anything.example/host/pay/boom',
    'https://anything.example/host/recheck?x=1',
    '/host/pay/k3x9mm?next=1',
    '/host//pay',
    '//host/pay/abc',
    '/host/%70ay/abc',
    '/host/re%63heck',
    '/host/%2e/pay/abc',
    '/host/%2E/recheck',
    '/host/x/../pay/abc',
    '/host%2Fpay%2Fabc',
    '/host/pay/%zz',
    '/host/%',
    'http://[',
  ])('is true for %j', (address) => {
    expect(isMoneyAddress(address)).toBe(true);
  });

  it.each([
    '',
    '/host',
    '/host/calendar?next=/host/pay/abc',
    '/host/payments',
    '/host/nothing-here',
    'http://anything.example/host/calendar',
    '/host/%2570ay/abc',
  ])('is false for %j', (address) => {
    expect(isMoneyAddress(address)).toBe(false);
  });
});

describe('isMoneyPath', () => {
  it.each([
    '/host/pay/k3x9mm',
    '/host/pay/said',
    '/host/pay/unsay',
    '/host/pay/k3x9mm/',
    '/host/pay/K3X9MM',
    '/HOST/PAY/k3x9mm',
    '/host/pay/k3x9mm.',
    '/host/pay/k3x9m',
    '/host/pay/',
    '/host/pay',
    '/host/pay.',
    '/host/recheck',
    '/host/recheck/',
    '/host/Recheck',
  ])('is true for %j', (path) => {
    expect(isMoneyPath(path)).toBe(true);
  });

  it.each([
    '/host',
    '/host/',
    '/host/calendar',
    '/host/payments',
    '/host/path',
    '/host/path/pay',
    '/host/rechecked',
    '/pay/k3x9mm',
    '',
  ])('is false for %j', (path) => {
    expect(isMoneyPath(path)).toBe(false);
  });
});

describe('the sealed return address', () => {
  const state = 'host-abcdefghijklmnopqrstuv';

  it('opens only with the state it was sealed for', () => {
    const sealed = sealNext('/host/calendar?view=list', state, SECRET);
    expect(openNext(sealed, state, SECRET)).toBe('/host/calendar?view=list');
    expect(openNext(sealed, `${state}x`, SECRET)).toBeUndefined();
    expect(openNext(sealed, '', SECRET)).toBeUndefined();
  });

  it('does not open with another secret', () => {
    const sealed = sealNext('/host/create', state, SECRET);
    expect(openNext(sealed, state, 't'.repeat(48))).toBeUndefined();
  });

  it('does not open once the path is edited', () => {
    const sealed = sealNext('/host/create', state, SECRET);
    const mac = sealed.slice(sealed.lastIndexOf('.'));
    const forged = `${Buffer.from('/host/history').toString('base64url')}${mac}`;
    expect(openNext(forged, state, SECRET)).toBeUndefined();
  });

  it('never opens to an address safeReturnPath refuses, even correctly signed', () => {
    // sealNext is only ever given checked paths; this is the second lock.
    const sealed = sealNext('//evil.example', state, SECRET);
    expect(openNext(sealed, state, SECRET)).toBeUndefined();
  });

  it.each(['', '.', 'abc', '.abc', 'abc.', 'a.b.c', '%%%.%%%'])(
    'refuses the malformed value %j',
    (value) => {
      expect(openNext(value, state, SECRET)).toBeUndefined();
    },
  );

  it('has a name and a ten-minute life', () => {
    expect(HOST_NEXT_COOKIE).toBe('host_next');
    expect(NEXT_MAX_AGE_SEC).toBe(600);
  });
});
