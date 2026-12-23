import { SafeHtml, SafeUrl, html, memberText, staticRaw } from './html.js';
import { themeToggle } from './theme.js';

/**
 * The header's one account button and the menu under it: who is signed in
 * and their badges, the Theme and Style choices, the way across to the
 * other dashboard, and Sign out. A <details>, so it opens and closes with
 * no script; ACCOUNT_MENU_SCRIPT only adds closing on Escape, on a click
 * outside, and when the page comes back from the back/forward cache.
 */
export function accountMenu(options: {
  /** The signed-in name as stored; shown in full inside the menu. */
  username: string;
  badges: SafeHtml | '';
  /** Plain page links, in order (the other dashboard, pages off the nav). */
  links: readonly { href: SafeUrl; label: string }[];
  /** This site's own sign-out path. */
  logoutAction: SafeUrl;
  csrfToken: string;
}): SafeHtml {
  const plain = options.username.trim();
  const first = plain.split(/\s+/u)[0] ?? '';
  const initial = (Array.from(first)[0] ?? '?').toUpperCase();
  const name = memberText(options.username);
  const links = options.links.map(
    (l) => html`<a class="item" href="${l.href}">${l.label}</a>`,
  );
  return html`<details class="acct" data-acct>
    <summary aria-label="${`Account menu for ${plain}`}">
      <span class="avatar" aria-hidden="true">${initial}</span>
      <span class="name" aria-hidden="true">${memberText(first)}</span>
    </summary>
    <div class="acct-menu">
      <div class="who">
        <span
          ><span class="sr-only">Signed in as </span
          ><strong>${name}</strong></span
        >
        ${options.badges}
      </div>
      <div class="sec prefs">
        <span class="lbl" aria-hidden="true">Theme</span>${themeToggle()}
      </div>
      <div class="sec">
        ${links}
        <form method="post" action="${options.logoutAction}">
          <input type="hidden" name="_csrf" value="${options.csrfToken}" />
          <button type="submit" class="item">Sign out</button>
        </form>
      </div>
    </div>
  </details>`;
}

// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const ACCOUNT_MENU_SCRIPT = staticRaw`(function(){var d=document.querySelector('details[data-acct]');if(!d||window.__acctMenu){return;}window.__acctMenu=1;document.addEventListener('click',function(e){if(d.open&&!d.contains(e.target)){d.open=false;}});d.addEventListener('keydown',function(e){if(e.key==='Escape'&&d.open){d.open=false;var s=d.querySelector('summary');if(s){s.focus();}}});window.addEventListener('pageshow',function(e){if(e.persisted){d.open=false;}});})();`;
