import { createHash } from 'node:crypto';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../../src/app.js';
import { hostLoginPage } from '../../src/web/host/hostLayout.js';
import { STYLE, loginPage } from '../../src/web/pages.js';
import { siteStylePath, siteStyleRoutes } from '../../src/web/siteStyle.js';
import {
  LoopbackClient,
  closeServers,
  serve,
} from '../setup/loopbackServer.js';

let http: LoopbackClient;
let whole: LoopbackClient;
beforeAll(async () => {
  http = await serve(express().use(siteStyleRoutes()));
  whole = await serve(app);
});
afterAll(closeServers);

/** The test client inflates gzip and Brotli itself, so `text` is always the stylesheet. */
function fetchStyle(path: string, encoding: string) {
  return http.get(path).set('Accept-Encoding', encoding);
}

describe('the stylesheet as its own file', () => {
  it('has a path that carries a hash of the stylesheet', () => {
    expect(siteStylePath()).toMatch(/^\/assets\/site\.[0-9a-f]{16}\.css$/);
    expect(siteStylePath()).toBe(siteStylePath());
  });

  it('takes that hash from the stylesheet itself', () => {
    const hash = createHash('sha256').update(STYLE.value).digest('hex');
    expect(siteStylePath()).toBe(`/assets/site.${hash.slice(0, 16)}.css`);
  });

  it('is served by the app itself, without a session', async () => {
    const res = await whole
      .get(siteStylePath())
      .set('Accept-Encoding', 'identity');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(res.text).toBe(STYLE.value);
  });

  it('serves the stylesheet, cacheable for a year', async () => {
    const res = await fetchStyle(siteStylePath(), 'identity');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(res.headers['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(res.headers.vary).toBe('Accept-Encoding');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.text).toBe(STYLE.value);
  });

  it('sends Brotli to a browser that takes it, and it is much smaller', async () => {
    const res = await fetchStyle(siteStylePath(), 'gzip, deflate, br');
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.text).toBe(STYLE.value);
    // What went over the wire, not what the client inflated.
    expect(Number(res.headers['content-length'])).toBeLessThan(
      STYLE.value.length / 3,
    );
  });

  it('sends gzip to a browser that only takes gzip', async () => {
    const res = await fetchStyle(siteStylePath(), 'gzip');
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.text).toBe(STYLE.value);
    expect(Number(res.headers['content-length'])).toBeLessThan(
      STYLE.value.length / 3,
    );
  });

  it('answers an older hash with the current stylesheet, uncached', async () => {
    // A page rendered before a deploy asks for the stylesheet it named.
    const res = await fetchStyle(
      '/assets/site.0123456789abcdef.css',
      'identity',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBe(STYLE.value);
  });

  it.each([
    '/assets/site.css',
    '/assets/site.XYZ.css',
    '/assets/site.0123456789abcdef.css.map',
    '/assets/other.0123456789abcdef.css',
  ])('leaves %s to the next handler', async (path) => {
    const res = await http.get(path);
    expect(res.status).toBe(404);
  });

  it('is not served for a POST', async () => {
    const res = await http.post(siteStylePath());
    expect(res.status).toBe(404);
  });
});

describe('the page shells', () => {
  it.each([
    ['staff', () => loginPage('abc')],
    ['host', () => hostLoginPage('abc')],
  ])(
    'the %s shell links the stylesheet under the nonce, with no inline copy',
    (_name, render) => {
      const page = render();
      expect(page).toContain(
        `<link rel="stylesheet" href="${siteStylePath()}" nonce="abc">`,
      );
      expect(page).not.toMatch(/<style[\s>]/);
      // Before the theme script, as the inline stylesheet was.
      expect(page.indexOf('rel="stylesheet"')).toBeLessThan(
        page.indexOf('<script'),
      );
      expect(page.length).toBeLessThan(10_000);
    },
  );
});

describe('siteStyleUrl', () => {
  it('mints only the stylesheet address', async () => {
    const { siteStyleUrl } = await import('../../src/web/html.js');
    expect(siteStyleUrl('0123456789abcdef').href).toBe(
      '/assets/site.0123456789abcdef.css',
    );
    for (const bad of [
      '',
      'ABCDEF0123456789',
      '0123456789abcde',
      '../x',
      '0123456789abcdef"',
    ]) {
      expect(() => siteStyleUrl(bad)).toThrow(RangeError);
    }
  });
});
