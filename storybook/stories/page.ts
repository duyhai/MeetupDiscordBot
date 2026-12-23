/**
 * A story is one real page in a frame: the page keeps its own <html>, its
 * stylesheet, its scripts and its width rules, and the toolbar's theme and
 * style are saved the way a visitor's choice is before it loads.
 */
export function realPage(
  name: string,
  query: Record<string, string>,
  globals: Record<string, unknown>,
): HTMLElement {
  const params = new URLSearchParams({
    ...query,
    theme: String(globals.theme ?? 'light'),
    palette: String(globals.palette ?? 'night'),
  });
  const frame = document.createElement('iframe');
  frame.src = `/page/${name}?${params.toString()}`;
  frame.title = name;
  frame.style.cssText = 'display:block;width:100%;height:100vh;border:0';
  return frame;
}
