/**
 * After `storybook build`: writes each story's page into the build as a
 * file. The dev server renders pages on request (pageServer.ts); a built
 * copy has no server of its own, so the pages are rendered once, here, with
 * the same render.ts. Then the whole folder is checked (checks.ts): the
 * copy is public, and a build that is not fit to publish fails here.
 *
 * Run from the repository root with the app's own tsx, after the build, with
 * the build's folder (scripts/build-storybook.sh does both):
 *   yarn tsx storybook/prerender.ts storybook/storybook-static.building
 *
 * Also writes page/pages.json: each story's id and its page's file, which
 * the build script and CI use to know every story got its page.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { checkPublished } from './checks.js';
import { FETCHES, STORY_LINKS, pageFile } from './links.js';
import { Site, assetFile, renderPage } from './render.js';

const here = path.dirname(fileURLToPath(import.meta.url));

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

/**
 * "2026-12-23 18:05 UTC from 4e5be82": when and from which commit, shown on every
 * page so an old copy shows its age. CI names the commit; elsewhere git
 * does, and a copy built from changed files says so.
 */
export function builtStamp(now = new Date()): string {
  let commit = (process.env.GITHUB_SHA ?? '').slice(0, 7);
  if (!/^[0-9a-f]{7}$/.test(commit)) {
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: here, encoding: 'utf8' }).trim();
      commit = git('rev-parse', '--short=7', 'HEAD');
      if (git('status', '--porcelain', '--untracked-files=no') !== '') {
        commit += ' with local changes';
      }
    } catch {
      commit = 'an unknown commit';
    }
  }
  return `${now.toISOString().slice(0, 16).replace('T', ' ')} UTC from ${commit}`;
}

/**
 * Writes the pages into `out` (a finished `storybook build`) and checks the
 * whole folder. Throws, with what is wrong, if the copy is not fit to be
 * public.
 */
export async function prerender(
  out: string,
  built: string = builtStamp(),
): Promise<{ stories: number; pages: number }> {
  const index = JSON.parse(
    fs.readFileSync(path.join(out, 'index.json'), 'utf8'),
  ) as { entries: Record<string, Entry> };
  const stories = Object.values(index.entries).filter(
    (e) => e.type === 'story',
  );

  /** Each story's page: its name, its choices and its file in the build. */
  const asked = new Map<
    string,
    { name: string; query: Record<string, string> }
  >();
  const pages: Record<string, string> = {};
  // A story's render makes an <iframe> and sets its address; that address
  // is all that is needed here, so the "document" is the smallest thing
  // that lets it do so.
  const scope = globalThis as { document?: unknown };
  const before = scope.document;
  scope.document = { createElement: () => ({ style: {} }) };
  try {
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
  } finally {
    scope.document = before;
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
    built,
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
    const bytes = await assetFile(address);
    // The library's last line names a source map the app does not have:
    // a file nobody publishes is not named.
    fs.writeFileSync(
      target,
      file.endsWith('.js')
        ? bytes
            .toString('utf8')
            .replace(/\n?\/\/# sourceMappingURL=\S*\s*$/, '\n')
        : bytes,
    );
  }

  fs.writeFileSync(
    path.join(out, 'page', 'pages.json'),
    JSON.stringify(pages, null, 1),
  );

  // The copy is public and has no site behind it. Every file in the folder
  // is checked, not only what was written here: nothing in a page points
  // outside the previews, and nothing anywhere looks like real data.
  const problems = checkPublished(out);
  if (problems.length > 0) {
    throw new Error(
      `the built previews are not fit to publish (${problems.length}):\n${problems.slice(0, 40).join('\n')}`,
    );
  }
  return { stories: stories.length, pages: written.size };
}

// Run as a script (not when a test imports it).
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const out = path.resolve(
    process.argv[2] ?? path.join(here, 'storybook-static'),
  );
  const done = await prerender(out);
  console.log(
    `${done.stories} stories, ${done.pages} pages written and checked`,
  );
}
