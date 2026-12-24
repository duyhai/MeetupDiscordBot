import { staticRaw } from '../html.js';

/**
 * The Host requests drop-down after the browser's Back: a browser puts the
 * last choice back into it, so it would name another status than the list
 * under it. On pageshow the form goes back to what the server marked. The
 * select's autocomplete="off" does this in Chromium only; WebKit (every
 * iPhone browser) needs this.
 */
// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const FILTER_RESET_SCRIPT = staticRaw`window.addEventListener('pageshow',function(){var s=document.querySelector('form.pick select[name="status"]');if(s){s.form.reset();}});`;
