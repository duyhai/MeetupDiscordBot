import type { LinkMeetupResult } from '../../lib/hosts/linkMeetup.js';
import { SafeHtml, SafeUrl, html, localUrl, pageLink } from '../html.js';
import {
  LINK_MEETUP,
  NotLinked,
  ROLES_FAILED,
  linkButton,
  linkedFacts,
  notLinkedPage,
  signedInAs,
} from '../linkMeetupParts.js';
import { hostLayout } from './hostLayout.js';
import { HOST_BASE, HostSession } from './hostSession.js';

/**
 * The host site's pages for linking a Meetup and a Discord account. Only the
 * person's own names are on them: nothing says why an account was refused.
 */
const LOGIN = `${HOST_BASE}/login`;

/** The Discord sign-in, which is where linking starts and starts again. */
const discordStart = (next: string | undefined) =>
  pageLink(`${HOST_BASE}/auth/discord/start`, { next });

const backToSignIn = (next: string | undefined) =>
  html`<p><a href="${pageLink(LOGIN, { next })}">Back to sign-in</a></p>`;

const page = (
  nonce: string,
  title: string,
  body: SafeHtml,
  user?: HostSession,
) =>
  hostLayout({
    title,
    nonce,
    ...(user ? { user, current: 'home' as const } : {}),
    body: html`<div class="card">${body}</div>`,
  });

/**
 * Signed in with Meetup, no Discord account linked: Discord first, then
 * linkMeetupPage, where they see which Discord account it will be.
 */
export function linkDiscordPage(
  nonce: string,
  meetupName: string,
  next: string | undefined,
): string {
  const steps = html`<ol>
    <li>Discord asks you to sign in.</li>
    <li>You come back here to check it is the right account.</li>
    <li>One more button confirms it with Meetup.</li>
  </ol>`;
  return page(
    nonce,
    'Link your Discord account',
    html`<h1>Link your Discord account</h1>
      <p>Your Meetup account is not linked to a Discord account yet.</p>
      ${signedInAs('Meetup', meetupName, pageLink(LOGIN, { switch: 'meetup', next }))}
      ${linkButton(discordStart(next), 'Continue with Discord', steps)}
      ${backToSignIn(next)}`,
  );
}

/** Signed in with Discord, no Meetup account linked. `meetup`: Meetup's sign-in. */
export function linkMeetupPage(
  nonce: string,
  discordName: string,
  meetup: SafeUrl,
  next: string | undefined,
): string {
  const steps = html`<ol>
    <li>Meetup asks you to sign in. Use the account you RSVP with.</li>
    <li>You come back here, linked and signed in.</li>
    <li>
      If you are in our Discord server, your nickname, roles and badges are
      updated. If not, you can join next.
    </li>
  </ol>`;
  return page(
    nonce,
    LINK_MEETUP,
    html`<h1>${LINK_MEETUP}</h1>
      <p>Your Discord account is not linked to a Meetup account yet.</p>
      ${signedInAs('Discord', discordName, discordStart(next))}
      ${linkButton(meetup, LINK_MEETUP, steps)} ${backToSignIn(next)}`,
  );
}

/** A try that linked nothing. Another try starts at the Discord sign-in. */
export function hostNotLinkedPage(
  nonce: string,
  discordName: string,
  result: NotLinked,
  next: string | undefined,
): { status: number; page: string } {
  const start = discordStart(next);
  const { status, body } = notLinkedPage(
    result,
    signedInAs('Discord', discordName, start),
  );
  return {
    status,
    page: page(
      nonce,
      'Not linked',
      html`${body} ${linkButton(start, 'Try again')} ${backToSignIn(next)}`,
    ),
  };
}

/** Linked, but we cannot check right now what they may open: no session. */
export function linkedSignInPage(
  nonce: string,
  next: string | undefined,
): string {
  return page(
    nonce,
    'Linked',
    html`<h1>Your accounts are linked</h1>
      <p>Sign in with Meetup to go on.</p>
      ${linkButton(
        pageLink(`${HOST_BASE}/auth/meetup/start`, { next }),
        'Sign in with Meetup',
      )}`,
  );
}

export type HostLinked = Extract<LinkMeetupResult, { meetupId: string }>;

const post = (session: HostSession, path: string, label: string) =>
  html`<form method="post" action="${localUrl(`${HOST_BASE}${path}`)}">
    <input type="hidden" name="_csrf" value="${session.csrfToken}" />
    <button type="submit">${label}</button>
  </form>`;

/** Linked and signed in: what they have now, and on to where they were going. */
export function hostLinkedPage(
  nonce: string,
  session: HostSession,
  discordName: string,
  result: HostLinked,
  landing: string,
): string {
  const facts = linkedFacts(result, discordName);
  const goOn = localUrl(landing);
  if (result.kind === 'linked') {
    return page(
      nonce,
      'Linked',
      html`<h1>Your accounts are linked</h1>
        <p>
          You now have access to the members-only channels in our Discord
          server. Pick the ones you want under Browse Channels.
        </p>
        ${facts} ${linkButton(goOn, 'Continue')}`,
      session,
    );
  }
  if (result.kind === 'not-in-server') {
    return page(
      nonce,
      'Linked',
      html`<h1>Linked, not in our server yet</h1>
        <p>
          Your accounts are linked. You are not in our Discord server, so there
          are no roles to give you yet.
        </p>
        ${facts} ${post(session, '/link/discord', 'Join our Discord server')}
        <p><a href="${goOn}">Continue without joining</a></p>`,
      session,
    );
  }
  return page(
    nonce,
    'Linked',
    html`<h1>${ROLES_FAILED.heading}</h1>
      <p>${ROLES_FAILED.text}</p>
      ${facts} ${post(session, '/verify/finish', 'Finish verification')}
      <p><a href="${goOn}">Continue for now</a></p>`,
    session,
  );
}
