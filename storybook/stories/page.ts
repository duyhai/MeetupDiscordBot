/**
 * A story is one real page in a frame: the page keeps its own <html>, its
 * stylesheet, its scripts and its width rules, and the toolbar's theme and
 * style are saved the way a visitor's choice is before it loads.
 */

/** Never part of a page's own address: the page reads them when it loads. */
const LOOK = ['theme', 'palette'];

/**
 * Where the built copy keeps one page: `page/<name>/<its choices>.html`.
 * Letters, digits, `-` and `_` only, so it is a plain file name anywhere.
 */
export function pageFile(name: string, query: Record<string, string>): string {
  const key = Object.keys(query)
    .filter((k) => !LOOK.includes(k))
    .sort()
    .map((k) => `${k}-${query[k]}`.replace(/[^A-Za-z0-9-]/g, '_'))
    .join('.');
  const file = `${key || 'default'}.html`;
  // The app serves no file with a longer name (src/web/routes/storybook.ts).
  if (file.length > 150) {
    throw new Error(`the page file name for ${name} is too long: ${file}`);
  }
  return `page/${name}/${file}`;
}

/** True in `storybook build` (Vite sets it); false in the dev server and in Node. */
const built = Boolean((import.meta as { env?: { PROD?: boolean } }).env?.PROD);

export function realPage(
  name: string,
  query: Record<string, string>,
  globals: Record<string, unknown>,
): HTMLElement {
  const look = new URLSearchParams({
    theme: String(globals.theme ?? 'light'),
    palette: String(globals.palette ?? 'night'),
  });
  const frame = document.createElement('iframe');
  // Relative, so the built copy works under any folder. The dev server
  // renders the page on request; the built copy has one file per story.
  frame.src = built
    ? `${pageFile(name, query)}?${look.toString()}`
    : `page/${name}?${new URLSearchParams({ ...query, ...Object.fromEntries(look) }).toString()}`;
  frame.title = name;
  frame.style.cssText = 'display:block;width:100%;height:100vh;border:0';
  return frame;
}
