import { staticRaw } from './html.js';

/**
 * Hover preload for the site nav, as Speculation Rules (a JSON data block,
 * not code; it runs under the page's nonce like every other script tag).
 * Browsers that know the format (Chromium today) fetch a nav page when the
 * pointer rests on its link or the press begins, so the click finds it
 * ready; every other browser ignores the block and nothing changes.
 *
 * Only the nav's own links are listed, by selector: they are plain page
 * views, and a fetch of one changes nothing. Sign-in starts, sign-out,
 * exports and every link inside a page stay out because they are not in
 * the nav. The page you are on is left out too. Fetch only, never
 * prerender: no page script runs until the click.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the block is exactly what the browser reads
export const PRELOAD_RULES = staticRaw`{"prefetch":[{"where":{"and":[{"selector_matches":"nav.site a"},{"not":{"selector_matches":"[aria-current]"}}]},"eagerness":"moderate"}]}`;
