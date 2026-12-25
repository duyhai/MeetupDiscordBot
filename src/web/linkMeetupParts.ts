import type { VerificationSummary } from '../lib/helpers/verificationSummary.js';
import { verificationSummaryText } from '../lib/helpers/verificationSummary.js';
import { SafeHtml, SafeUrl, html, memberText, safeHref } from './html.js';
import { collapsible } from './ui/index.js';

/**
 * The parts of "Link your Meetup account" both sites draw the same way: the
 * button with its steps folded away (Hai's choice, D91 C), and what each way
 * of ending says.
 */
export const LINK_MEETUP = 'Link your Meetup account';

/** What happens after the press, folded away. */
export const nextSteps = (steps: SafeHtml): SafeHtml =>
  collapsible({ summary: 'What happens next?', open: false, body: steps });

/** The button, and what happens next one tap away. */
export function linkButton(
  href: SafeUrl,
  label: string,
  steps?: SafeHtml,
): SafeHtml {
  return html`<p><a class="button" href="${href}">${label}</a></p>
    ${steps ? nextSteps(steps) : ''}`;
}

/** Who they are signed in as, on every page that goes on to Meetup. */
export const signedInAs = (
  site: 'Discord' | 'Meetup',
  name: string,
  notYou: SafeUrl,
): SafeHtml =>
  html`<p class="muted">
    Signed in to ${site} as <strong>${memberText(name)}</strong>.
    <a class="nowrap" href="${notYou}">Not you?</a>
  </p>`;

/** The accounts that were linked, and what that gave them. */
export function linkedFacts(
  linked: {
    meetupId: string;
    meetupName: string;
    summary?: VerificationSummary;
  },
  discordName: string,
): SafeHtml {
  const profile = safeHref(
    `https://www.meetup.com/members/${linked.meetupId}/`,
  );
  const name = memberText(linked.meetupName);
  const { summary } = linked;
  const counts = [
    ...(summary && summary.attendedCount > 0
      ? [`${summary.attendedCount} attended`]
      : []),
    ...(summary && summary.hostedCount > 0
      ? [`${summary.hostedCount} hosted`]
      : []),
  ].join(', ');
  return html`<dl class="verify-summary">
    <dt>Meetup</dt>
    <dd>
      ${
        profile
          ? html`<a href="${profile}" rel="noopener noreferrer" target="_blank"
              >${name}</a
            >`
          : name
      }
    </dd>
    <dt>Discord</dt>
    <dd>${memberText(discordName)}</dd>
    ${
      summary
        ? html`<dt>Roles</dt>
            <dd>${verificationSummaryText(summary).roles}</dd>`
        : ''
    }
    ${
      counts
        ? html`<dt>Activity</dt>
            <dd>${counts}. Badges added.</dd>`
        : ''
    }
  </dl>`;
}

export const ROLES_FAILED = {
  heading: 'Linked, roles not updated yet',
  text: 'Your accounts are linked, but we could not update your roles in our Discord server. Try again in a minute.',
} as const;

/** How a try that linked nothing ended. */
export type NotLinked =
  | { kind: 'cannot-link' }
  | { kind: 'not-in-group'; message: string }
  | { kind: 'meetup-failed' }
  | { kind: 'cancelled' }
  | { kind: 'unavailable' };

/** The same for every refusal, whatever the reason: it never says which. */
const CANNOT_LINK = (as: SafeHtml) =>
  html`<h1>We could not link these accounts</h1>
    <p>
      One of them may already be linked to another account. Nothing was changed.
    </p>
    ${as}
    <ul>
      <li>If you have another Discord account, sign in with that one.</li>
      <li>
        If Meetup used the wrong account, sign out at meetup.com, then try
        again.
      </li>
      <li>If both are right, ask the mods.</li>
    </ul>`;

/** The page for a try that linked nothing: why, who they are, and what to try. */
export function notLinkedPage(
  result: NotLinked,
  as: SafeHtml,
): { status: number; body: SafeHtml } {
  const said = (heading: string, text: string) =>
    html`<h1>${heading}</h1>
      <p>${text}</p>
      ${as}`;
  switch (result.kind) {
    case 'cannot-link':
      return { status: 403, body: CANNOT_LINK(as) };
    case 'not-in-group':
      return { status: 403, body: said('Not linked', result.message) };
    case 'cancelled':
      return {
        status: 400,
        body: said('Not linked', 'Cancelled. Nothing was changed.'),
      };
    case 'meetup-failed':
      return {
        status: 502,
        body: said(
          'Not linked',
          'Meetup did not complete the sign-in. Nothing was changed.',
        ),
      };
    default:
      return {
        status: 503,
        body: said(
          'Not linked',
          "We can't link accounts right now. Try again in a few minutes.",
        ),
      };
  }
}
