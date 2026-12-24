/**
 * After `storybook build`: writes each story's page into the build as a
 * file, and a Brotli copy of every text file beside it. The dev server
 * renders pages on request (pageServer.ts); a built copy has no server of
 * its own, so the pages are rendered once, here, with the same render.ts.
 *
 * Run from the repository root with the app's own tsx, after the build, with
 * the build's folder (scripts/build-storybook.sh does both):
 *   yarn tsx storybook/prerender.ts storybook/storybook-static.building
 *
 * Also writes page/pages.json: each story's id and its page's file, which
 * the build script and CI use to know every story got its page.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { renderPage } from './render.js';
import { pageFile } from './stories/page.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(
  process.argv[2] ?? path.join(here, 'storybook-static'),
);

interface Entry {
  id: string;
  type: string;
  importPath: string;
  exportName: string;
}
interface StoryModule {
  default: { args?: Record<string, string>; render: Render };
  [name: string]: unknown;
}
type Render = (
  args: Record<string, string>,
  context: { globals: Record<string, unknown> },
) => { src: string };

// A story's render makes an <iframe> and sets its address; that address is
// all that is needed here, so the "document" is the smallest thing that
// lets it do so.
(globalThis as { document?: unknown }).document = {
  createElement: () => ({ style: {} }),
};

const index = JSON.parse(
  fs.readFileSync(path.join(out, 'index.json'), 'utf8'),
) as { entries: Record<string, Entry> };
const stories = Object.values(index.entries).filter((e) => e.type === 'story');

const written = new Map<string, string>();
const pages: Record<string, string> = {};
for (const entry of stories) {
  const mod = (await import(
    pathToFileURL(path.join(here, entry.importPath)).href
  )) as StoryModule;
  const story = mod[entry.exportName] as { args?: Record<string, string> };
  const args = { ...mod.default.args, ...story.args };
  // The address the dev server would be asked for: page/<name>?<choices>.
  const asked = new URL(
    mod.default.render(args, { globals: {} }).src,
    'http://x/',
  );
  const name = asked.pathname.replace(/^\/page\//, '');
  const query = Object.fromEntries(asked.searchParams);
  const file = pageFile(name, query);
  pages[entry.id] = file;
  const same = written.get(file);
  if (same !== undefined && same !== asked.search) {
    throw new Error(`two different pages would be written to ${file}`);
  }
  if (same === undefined) {
    written.set(file, asked.search);
    const target = path.join(out, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, await renderPage(name, query));
  }
}

fs.writeFileSync(
  path.join(out, 'page', 'pages.json'),
  JSON.stringify(pages, null, 1),
);

let compressed = 0;
const walk = (dir: string) => {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      walk(full);
    } else if (/\.(html|js|json|css|svg)$/.test(item.name)) {
      fs.writeFileSync(
        `${full}.br`,
        zlib.brotliCompressSync(fs.readFileSync(full), {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
        }),
      );
      compressed += 1;
    }
  }
};
walk(out);

console.log(
  `${stories.length} stories, ${written.size} pages written, ${compressed} files compressed`,
);
