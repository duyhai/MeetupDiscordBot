import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Plugin } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Serves the real pages to the stories: /page/<name>?... is rendered in Node
 * by render.ts on every request, and the app's stylesheet is served at the
 * address the pages link to. Dev server only.
 */
export function pageServer(): Plugin {
  return {
    name: 'real-pages',
    configureServer(server) {
      const load = () =>
        server.ssrLoadModule(path.join(here, 'render.ts')) as Promise<{
          renderPage(name: string, q: Record<string, string>): Promise<string>;
          assetFile(address: string): Promise<Buffer>;
        }>;
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        // The app's own stylesheet and the map library, at their real addresses.
        const isStyle =
          /^\/assets\/site\.[0-9a-f]{16}\.css$/.test(url.pathname) ||
          /^\/host\/assets\/[a-z.]+$/.test(url.pathname);
        const page = /^\/page\/([a-z]+)$/.exec(url.pathname)?.[1];
        if (!isStyle && !page) {
          next();
          return;
        }
        load()
          .then(async (mod) => {
            res.setHeader('Cache-Control', 'no-store');
            if (isStyle) {
              res.setHeader(
                'Content-Type',
                url.pathname.endsWith('.js')
                  ? 'text/javascript; charset=utf-8'
                  : 'text/css; charset=utf-8',
              );
              res.end(await mod.assetFile(url.pathname));
              return;
            }
            const html = await mod.renderPage(
              page ?? '',
              Object.fromEntries(url.searchParams),
            );
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          })
          .catch((error: unknown) => {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            // A page name no story uses: say so, without a stack trace.
            if (/^no such page: /.test((error as Error).message ?? '')) {
              res.statusCode = 404;
              res.end((error as Error).message);
              return;
            }
            server.ssrFixStacktrace(error as Error);
            res.statusCode = 500;
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(String((error as Error).stack ?? error));
          });
      });
    },
  };
}
