import { SafeHtml, SafeUrl, html, memberText, staticRaw } from './html.js';
import { themeToggle } from './theme.js';
import { SUN_ICON } from './ui/icons.js';

/**
 * The header's one account button and the menu under it: who is signed in
 * and their badges, the Theme and Style choices, the way across to the
 * other dashboard, and Sign out. A <details>, so it opens and closes with
 * no script; ACCOUNT_MENU_SCRIPT only adds closing: on Escape (from anywhere
 * while it is open), on a click outside, when keyboard focus leaves it, and
 * when the page comes back from the back/forward cache.
 */
export function accountMenu(options: {
  /** The signed-in name as stored; shown in full inside the menu. */
  username: string;
  badges: SafeHtml | '';
  /** Plain page links, in order (the other dashboard, pages off the nav). */
  links: readonly { href: SafeUrl; label: string; current?: boolean }[];
  /** This site's own sign-out path. */
  logoutAction: SafeUrl;
  csrfToken: string;
}): SafeHtml {
  const plain = options.username.trim();
  const first = plain.split(/\s+/u)[0] ?? '';
  const initial = (Array.from(first)[0] ?? '?').toUpperCase();
  const name = memberText(options.username);
  // "You are here" for a page that lives in the menu, on its link and on the button.
  const links = options.links.map((l) => {
    if (l.current) {
      return html`<a class="item" href="${l.href}" aria-current="page"
        >${l.label}</a
      >`;
    }
    return html`<a class="item" href="${l.href}">${l.label}</a>`;
  });
  const here = options.links.some((l) => l.current) ? 'acct here' : 'acct';
  return html`<details class="${here}" data-acct>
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

/**
 * The header's one button for someone who is not signed in: Theme and
 * Style, behind the word "Appearance". The same <details> as the account
 * menu, so ACCOUNT_MENU_SCRIPT closes it the same way. The choices need the
 * theme script, so without scripts the button is not shown (.appear).
 */
/**
 * Marks the page as one where scripts run. The Appearance button waits for
 * it, in every browser: without scripts its choices could do nothing.
 */
export const APPEARANCE_READY_SCRIPT = staticRaw`document.documentElement.classList.add('can-appear');`;

export function appearanceMenu(): SafeHtml {
  return html`<details class="acct appear" data-acct>
    <summary aria-label="Appearance">
      ${SUN_ICON}<span class="name" aria-hidden="true">Appearance</span>
    </summary>
    <div class="acct-menu">
      <div class="prefs">
        <span class="lbl" aria-hidden="true">Theme</span>${themeToggle()}
      </div>
    </div>
  </details>`;
}

// eslint-disable-next-line @stylistic/max-len -- one line, so the script text is exactly what runs
export const ACCOUNT_MENU_SCRIPT = staticRaw`(function(){var d=document.querySelector('details[data-acct]');if(!d||window.__acctMenu){return;}window.__acctMenu=1;document.addEventListener('click',function(e){if(d.open&&!d.contains(e.target)){d.open=false;}});document.addEventListener('keydown',function(e){if(e.key==='Escape'&&d.open){var inside=d.contains(document.activeElement)||document.activeElement===document.body;d.open=false;var s=d.querySelector('summary');if(s&&inside){s.focus();}}});d.addEventListener('focusout',function(e){if(d.open&&e.relatedTarget&&!d.contains(e.relatedTarget)){d.open=false;}});window.addEventListener('pageshow',function(e){if(e.persisted){d.open=false;}});})();`;
