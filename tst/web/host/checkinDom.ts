/**
 * The little of the DOM the check-in tests use, typed here because the
 * project does not load the browser's types.
 */
import { JSDOM, VirtualConsole } from 'jsdom';

export interface El {
  value: string;
  name: string;
  hidden: boolean;
  className: string;
  textContent: string | null;
  firstChild: object | null;
  parentElement: El | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  appendChild(child: El): El;
  hasAttribute(name: string): boolean;
  getBoundingClientRect: () => { top: number; bottom: number };
  closest(selector: string): El | null;
  click(): void;
  focus(options?: { preventScroll?: boolean }): void;
  dispatchEvent(event: object): boolean;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
}
export interface Doc extends El {
  body: El;
  activeElement: El | null;
  getElementById(id: string): El | null;
  createElement(tag: string): El;
}
export interface Win {
  document: Doc;
  eval(code: string): unknown;
  fetch?: unknown;
  DOMParser?: unknown;
  scrollBy: unknown;
  setTimeout: unknown;
  clearTimeout: unknown;
  navigator: object;
  location: { search: string };
  localStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  sessionStorage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  performance: { timeOrigin: number };
  dispatchEvent(event: object): boolean;
  Event: new (type: string, init?: object) => { defaultPrevented: boolean };
  close(): void;
  /** Each time the page asked to be loaded again, which jsdom cannot do. */
  reloads: readonly unknown[];
}

/** A page body in a window. Scripts run only when the test evaluates them. */
export function windowOf(body: string, url?: string): Win {
  const reloads: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error: Error) => {
    if (/navigation/.test(error.message)) {
      reloads.push(error);
    } else {
      // eslint-disable-next-line no-console -- as jsdom does by itself
      console.error(error);
    }
  });
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, {
    runScripts: 'outside-only',
    virtualConsole,
    url: url ?? 'https://site.test/host/events/900/checkin',
  });
  return Object.assign(dom.window, { reloads }) as unknown as Win;
}
