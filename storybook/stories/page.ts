/**
 * A story is one real page in a frame: the page keeps its own <html>, its
 * stylesheet, its scripts and its width rules, and the toolbar's theme and
 * style are saved the way a visitor's choice is before it loads.
 */

import { pageFile } from '../links';

export { pageFile };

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
