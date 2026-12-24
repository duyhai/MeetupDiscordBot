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

import { FETCHES, STORY_LINKS, findLeaks, strayLinks } from './links.js';
import { Site, assetFile, renderPage } from './render.js';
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

/** Each story's page: its name, its choices and its file in the build. */
const asked = new Map<
  string,
  { name: string; query: Record<string, string> }
>();
const pages: Record<string, string> = {};
for (const entry of stories) {
  const mod = (await import(
    pathToFileURL(path.join(here, entry.importPath)).href
  )) as StoryModule;
  const story = mod[entry.exportName] as { args?: Record<string, string> };
  const args = { ...mod.default.args, ...story.args };
  // The address the dev server would be asked for: page/<name>?<choices>.
  const address = new URL(
    mod.default.render(args, { globals: {} }).src,
    'http://x/',
  );
  const name = address.pathname.replace(/^\/page\//, '');
  const query = Object.fromEntries(address.searchParams);
  asked.set(entry.id, { name, query });
  pages[entry.id] = pageFile(name, query);
}

// A link table that names a story that is not there would send its links
// to the note page for no reason: say so instead.
const unknown = [
  ...new Set(Object.values(STORY_LINKS).flatMap((t) => Object.values(t))),
].filter((id) => pages[id] === undefined);
if (unknown.length > 0) {
  throw new Error(
    `links.ts names stories that do not exist: ${unknown.join(', ')}`,
  );
}

// Everything is relative: the copy works under any folder (GitHub Pages
// serves it under /<repository>/). A page is at page/<name>/<file>.html.
const fromPage = (file: string) => `../${file.replace(/^page\//, '')}`;
const assets = new Map<string, string>();
const site: Site = {
  storyHref: (id) =>
    pages[id] === undefined ? undefined : fromPage(pages[id]),
  pageHref: (name, query) => fromPage(pageFile(name, query)),
  assetHref: (address) => {
    const file = `assets/${path.basename(address.split('?')[0])}`;
    const same = [...assets].find(([a, f]) => f === file && a !== address);
    if (same) {
      throw new Error(`two files would be written to page/${file}`);
    }
    assets.set(address, file);
    return `../${file}`;
  },
  root: '../',
};

const written = new Map<string, string>();
const write = async (name: string, query: Record<string, string>) => {
  const file = pageFile(name, query);
  const key = JSON.stringify(Object.entries(query).sort());
  const same = written.get(file);
  if (same !== undefined && same !== key) {
    throw new Error(`two different pages would be written to ${file}`);
  }
  if (same === undefined) {
    written.set(file, key);
    const target = path.join(out, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, await renderPage(name, query, site));
  }
};
for (const { name, query } of asked.values()) {
  await write(name, query);
}
// What a page's script asks the site for (the leaderboard's full list).
for (const { page, query } of Object.values(FETCHES)) {
  await write(page, query);
}
// The app's stylesheet and the map library, which the pages link to.
for (const [address, file] of assets) {
  const target = path.join(out, 'page', file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, await assetFile(address));
}

fs.writeFileSync(
  path.join(out, 'page', 'pages.json'),
  JSON.stringify(pages, null, 1),
);

// The copy is public and has no site behind it. Two checks on what was
// written, each of which fails the build: nothing in a page points outside
// the previews, and nothing looks like a real id or email address.
const problems: string[] = [];
const check = (dir: string) => {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    const shown = path.relative(out, full);
    if (item.isDirectory()) {
      check(full);
    } else if (/\.(html|json|css|js)$/.test(item.name)) {
      const text = fs.readFileSync(full, 'utf8');
      if (item.name.endsWith('.html')) {
        strayLinks(text, (relative) =>
          fs.existsSync(path.resolve(dir, relative)),
        ).forEach((link) =>
          problems.push(`${shown}: ${link} is not a preview file`),
        );
      }
      // The map library is not ours and holds no data.
      if (!/^page\/assets\/leaflet\./.test(shown)) {
        findLeaks(text).forEach((leak) =>
          problems.push(`${shown}: "${leak}" looks like a real id or email`),
        );
      }
    }
  }
};
check(path.join(out, 'page'));
findLeaks(fs.readFileSync(path.join(out, 'index.json'), 'utf8')).forEach(
  (leak) =>
    problems.push(`index.json: "${leak}" looks like a real id or email`),
);
if (problems.length > 0) {
  throw new Error(
    `the built previews are not fit to publish:\n${problems.slice(0, 40).join('\n')}`,
  );
}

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
