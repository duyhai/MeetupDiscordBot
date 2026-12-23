import { createHash } from 'node:crypto';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

import express from 'express';

import { SafeUrl, siteStyleUrl } from './html.js';
import { STYLE } from './pages.js';

/**
 * The one stylesheet (pages.ts STYLE) as a file of its own, so a page no
 * longer carries all of it. The path holds a hash of the text: a browser
 * keeps the file for a year and asks again only when the styles change.
 * Compressed once (the app has no compression middleware, and Heroku's
 * router does not compress): Brotli where the browser takes it, else gzip.
 * It holds no member data and the sign-in pages need it, so it is public.
 *
 * Read lazily: pages.ts imports this module for the link, and this module
 * reads STYLE from pages.ts.
 */
interface SiteStyle {
  path: string;
  href: SafeUrl;
  raw: Buffer;
  br: Buffer;
  gzip: Buffer;
}

let built: SiteStyle | undefined;

function siteStyle(): SiteStyle {
  if (built === undefined) {
    const raw = Buffer.from(STYLE.value, 'utf8');
    const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);
    const href = siteStyleUrl(hash);
    built = {
      path: href.href,
      href,
      raw,
      br: brotliCompressSync(raw, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      }),
      gzip: gzipSync(raw, { level: constants.Z_BEST_COMPRESSION }),
    };
  }
  return built;
}

/** Where the current stylesheet is served. */
export function siteStylePath(): string {
  return siteStyle().path;
}

/** The same, for a link's href. */
export function siteStyleHref(): SafeUrl {
  return siteStyle().href;
}

const ANY_HASH = /^\/assets\/site\.[0-9a-f]{16}\.css$/;

/**
 * GET (and HEAD) /assets/site.<hash>.css. The current hash is cached for a
 * year. Any other well-formed hash is a page rendered before a deploy that
 * changed the styles: it gets the current stylesheet, not cached, so the
 * page is never left bare. Everything else falls through.
 */
export function siteStyleRoutes(): express.Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  router.get(ANY_HASH, (req, res) => {
    const style = siteStyle();
    res
      .set(
        'Cache-Control',
        req.path === style.path
          ? 'public, max-age=31536000, immutable'
          : 'no-store',
      )
      .set('Vary', 'Accept-Encoding')
      .set('X-Content-Type-Options', 'nosniff')
      .type('text/css; charset=utf-8');
    // Brotli whenever the browser takes it, whatever order it lists them in
    // (acceptsEncodings with both would follow the browser's order).
    if (req.acceptsEncodings('br') === 'br') {
      res.set('Content-Encoding', 'br').send(style.br);
    } else if (req.acceptsEncodings('gzip') === 'gzip') {
      res.set('Content-Encoding', 'gzip').send(style.gzip);
    } else {
      res.send(style.raw);
    }
  });
  return router;
}
