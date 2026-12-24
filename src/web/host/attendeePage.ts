import { html, memberText } from '../html.js';
import { dumpling } from '../ui/dumpling.js';
import { hostLayout } from './hostLayout.js';

/**
 * All an attendee session has besides a pay page: who is signed in, where
 * to go next, and sign-out. Drawn without the host shell's account bar and
 * page nav, which lead to pages an attendee cannot open. The dumpling
 * cheers here as on the sign-in page (Hai's call, D39 and D66): the rule
 * against it on money pages is for the pay page itself and for errors.
 */
export function attendeeLandingPage(
  nonce: string,
  name: string,
  csrfToken: string,
): string {
  return hostLayout({
    title: 'Signed in',
    nonce,
    centered: true,
    body: html`<div class="card signin-card">
      ${dumpling('cheer')}
      <h1>You're signed in</h1>
      <p class="lede">Hi, <strong>${memberText(name)}</strong>.</p>
      <p>Open the pay link from your event's description on Meetup.</p>
      <form method="post" action="/host/logout">
        <input type="hidden" name="_csrf" value="${csrfToken}" />
        <button type="submit" class="ghost">Sign out</button>
      </form>
    </div>`,
  });
}
