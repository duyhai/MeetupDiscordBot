/**
 * /dashboard/storybook/: the built page previews (storybook/README.md), for
 * the 1.5 Leadership Team only. Static files with made-up data; nothing here
 * reads a database.
 *
 * Every request passes the dashboard's session gate first (signed out: the
 * sign-in redirect), then the live Leadership check below. A Moderator, or
 * anyone while Discord cannot answer, is refused before any file is looked
 * at. The files are built at deploy time (scripts/build-storybook.sh); where
 * they were not built (local development, a failed build) everything here
 * is a plain 404.
 */
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import express, { Request, RequestHandler, Response } from 'express';

import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import { dashboardLocals } from '../dashboardRouter.js';
import { errorPage } from '../pages.js';
import { notFound } from '../pageKit.js';
import type { AccessCheck } from '../roleGate.js';
import { leadershipOf } from './workspaceActions.js';

const STORYBOOK_PATH = DASHBOARD_PATHS.storybook;
/** The address with the slash: Storybook's files are relative to it. */
const STORYBOOK_HREF = `${dashboardPath(STORYBOOK_PATH)}/`;

/** Where scripts/build-storybook.sh writes, from the repository root. */
export const STORYBOOK_BUILD_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../storybook/storybook-static',
);

/**
 * How long a "yes" from the live Leadership check is reused for the same
 * member, measured from when Discord was asked. Opening the previews asks
 * for about thirty files at once; without this each one would be its own
 * Discord request. A leader whose role is removed is refused at most this
 * long after.
 */
export const LEADER_MEMO_MS = 30_000;
/**
 * How long a "no" is reused, so that someone without the role cannot make
 * one Discord request per request of theirs. Short: a member who has just
 * been given the role waits at most this long.
 */
export const NOT_LEADER_MEMO_MS = 10_000;
/** Most members remembered at once; past it, answers that ran out go, then all. */
export const MAX_MEMO_ENTRIES = 200;

export type LeaderAnswer = 'leader' | 'not-leader' | 'unreachable';

/**
 * The live Leadership check with a short memory. Requests for the same
 * member that arrive while Discord is being asked share that one ask. A yes
 * or a no is kept for its time above, counted from the moment of the ask,
 * not from the answer. A failure or a timeout is never kept: the next
 * request asks again.
 */
export function createLeaderCheck(deps: {
  isLeadership: AccessCheck;
  now: () => Date;
}): { ask(userId: string): Promise<LeaderAnswer>; remembered(): number } {
  const kept = new Map<string, { leader: boolean; until: number }>();
  const asking = new Map<string, Promise<LeaderAnswer>>();

  const remember = (userId: string, leader: boolean, askedAt: number) => {
    if (!kept.has(userId) && kept.size >= MAX_MEMO_ENTRIES) {
      const now = deps.now().getTime();
      for (const [id, entry] of kept) {
        if (now >= entry.until) {
          kept.delete(id);
        }
      }
      if (kept.size >= MAX_MEMO_ENTRIES) {
        kept.clear();
      }
    }
    kept.set(userId, {
      leader,
      until: askedAt + (leader ? LEADER_MEMO_MS : NOT_LEADER_MEMO_MS),
    });
  };

  return {
    remembered: () => kept.size,
    ask(userId) {
      const askedAt = deps.now().getTime();
      const entry = kept.get(userId);
      if (entry !== undefined && askedAt < entry.until) {
        return Promise.resolve(entry.leader ? 'leader' : 'not-leader');
      }
      kept.delete(userId);
      const inFlight = asking.get(userId);
      if (inFlight !== undefined) {
        return inFlight;
      }
      const check = leadershipOf(deps.isLeadership, userId)
        .then((answer) => {
          if (answer !== 'unreachable') {
            remember(userId, answer === 'leader', askedAt);
          }
          return answer;
        })
        .finally(() => {
          asking.delete(userId);
        });
      asking.set(userId, check);
      return check;
    },
  };
}

/** Only these are ever sent; anything else in the folder is a 404. */
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** One path segment: no dot first (no dotfiles, no `..`), no separators. */
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,150}$/;
const MAX_SEGMENTS = 6;

export interface PreviewFile {
  type: string;
  /** Changes when the file does (size and time written). */
  etag: string;
  /** The bytes; `br` true when they are the Brotli copy built beside it. */
  load(acceptsBr: boolean): Promise<{ body: Buffer; br: boolean }>;
  /** The file itself, never the Brotli copy. */
  raw(): Promise<Buffer>;
}

/** The built files. `find` is the only way in, so a test can count it. */
export interface PreviewFiles {
  find(segments: readonly string[]): Promise<PreviewFile | undefined>;
}

/**
 * The files under `dir`, by path segments that were already checked against
 * SEGMENT. A folder, a link that leaves `dir`, a type not in TYPES or a
 * missing file is undefined.
 */
export function diskPreviewFiles(dir: string): PreviewFiles {
  return {
    async find(segments) {
      const type = TYPES[path.extname(segments.at(-1) ?? '').toLowerCase()];
      if (!type || !segments.every((s) => SEGMENT.test(s))) {
        return undefined;
      }
      try {
        const root = await fs.realpath(dir);
        const file = await fs.realpath(path.join(root, ...segments));
        if (!file.startsWith(root + path.sep)) {
          return undefined;
        }
        const stat = await fs.stat(file);
        if (!stat.isFile()) {
          return undefined;
        }
        return {
          type,
          etag: `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
          raw: () => fs.readFile(file),
          load: async (acceptsBr) => {
            if (acceptsBr) {
              try {
                return { body: await fs.readFile(`${file}.br`), br: true };
              } catch {
                // No Brotli copy of this file: the file itself.
              }
            }
            return { body: await fs.readFile(file), br: false };
          },
        };
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * The policy for this path only. Storybook's two pages and each previewed
 * page run their own inline scripts, so those are allowed by hash (computed
 * from the file being sent) instead of by 'unsafe-inline'; no eval. Styles
 * may be inline: Storybook writes its styles at run time. Nothing loads from
 * another site, a form posts nowhere, and only this site may frame it (the
 * previews are frames inside Storybook).
 */
export function previewCsp(htmlText?: string): string {
  const hashes = [
    ...(htmlText ?? '').matchAll(
      /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi,
    ),
  ].map(
    (m) =>
      `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`,
  );
  const scripts = ["'self'", ...new Set(hashes)].join(' ');
  return (
    `default-src 'none'; script-src ${scripts}; ` +
    "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self'; frame-src 'self'; " +
    "form-action 'none'; frame-ancestors 'self'; base-uri 'none'"
  );
}

export interface StorybookDeps {
  /** Live Discord check for the 1.5 Leadership Team role. */
  isLeadership: AccessCheck;
  now: () => Date;
  /** The built previews; left out, every address here is the plain 404. */
  previews?: PreviewFiles;
}

/**
 * GET /dashboard/storybook (sent on to the address with the slash) and
 * GET /dashboard/storybook/<file>. Read-only; HEAD is Express's own.
 */
export function registerStorybookRoutes(
  router: express.Router,
  deps: StorybookDeps,
): void {
  const leaders = createLeaderCheck(deps);

  const missing = (res: Response) => {
    res
      .status(404)
      .type('text/plain; charset=utf-8')
      .send(
        'Not found. If nothing here opens, the page previews were not built ' +
          'for this copy of the site.',
      );
  };

  /**
   * True for a leader; otherwise the refusal has been sent. When Discord
   * cannot answer, only a session that already carries the Leadership badge
   * is told so (503). Anyone else gets the same page as an address that
   * does not exist, so an outage does not show a Moderator that this
   * address is real.
   */
  const allowed = async (res: Response): Promise<boolean> => {
    const { session, nonce } = dashboardLocals(res);
    const answer = await leaders.ask(session.userId);
    if (answer === 'leader') {
      return true;
    }
    if (
      answer === 'unreachable' &&
      session.staffRoles?.includes('leadership') === true
    ) {
      // The dashboard's own "the access check is unavailable" page.
      res.status(503).type('html').send(errorPage(503, nonce));
    } else {
      notFound(res);
    }
    return false;
  };

  const serve = async (
    req: Request,
    res: Response,
    segments: readonly string[],
  ): Promise<void> => {
    if (!(await allowed(res))) {
      return;
    }
    if (
      segments.length > MAX_SEGMENTS ||
      !segments.every((s) => SEGMENT.test(s))
    ) {
      missing(res);
      return;
    }
    const file = await deps.previews?.find(segments);
    if (!file) {
      missing(res);
      return;
    }
    const isHtml = file.type.startsWith('text/html');
    const isData = isHtml || file.type.startsWith('application/json');
    res.set({
      // Never a shared cache. Pages and the story list are never kept;
      // scripts and fonts may be kept by the browser but are asked about
      // every time, so they are re-checked against the role too.
      'Cache-Control': isData ? 'private, no-store' : 'private, no-cache',
      'X-Frame-Options': 'SAMEORIGIN',
      Vary: 'Accept-Encoding',
    });
    res.removeHeader('Pragma');
    if (!isData) {
      res.set('ETag', file.etag);
      if (req.headers['if-none-match'] === file.etag) {
        res.set('Content-Security-Policy', previewCsp());
        res.status(304).end();
        return;
      }
    }
    res.set(
      'Content-Security-Policy',
      previewCsp(isHtml ? (await file.raw()).toString('utf8') : undefined),
    );
    const { body, br } = await file.load(req.acceptsEncodings('br') === 'br');
    if (br) {
      res.set('Content-Encoding', 'br');
    }
    res.status(200).type(file.type).send(body);
  };

  router.get(STORYBOOK_PATH, (async (req, res) => {
    const [pathname, query] = req.originalUrl.split('?');
    if (pathname.endsWith('/')) {
      await serve(req, res, ['index.html']);
      return;
    }
    // Storybook's files are addressed relative to the folder.
    if (!(await allowed(res))) {
      return;
    }
    res.redirect(302, `${STORYBOOK_HREF}${query ? `?${query}` : ''}`);
  }) as RequestHandler);

  router.get(`${STORYBOOK_PATH}/*file`, (async (req, res) => {
    const { file } = req.params as { file?: string[] | string };
    await serve(req, res, Array.isArray(file) ? file : [file ?? '']);
  }) as RequestHandler);
}
