import { Logger } from 'tslog';

import {
  GUEST_HOST_BLACKLIST,
  GUEST_HOST_MEETUP_BLACKLIST,
} from '../../constants.js';
import type { BanSubject } from '../bans/watch/match.js';
import { Tokens } from '../client/discord/types.js';
import { LogEntry } from '../helpers/discordLogger.js';
import type { MeetupLinkInfo } from '../helpers/memberLink.js';
import { NonMemberError } from '../helpers/onboardUser.js';
import type { VerificationSummary } from '../helpers/verificationSummary.js';
import type { VerifyContext } from '../helpers/verifyContext.js';
import type { AccountIds } from './accountIds.js';
import { WebLinkStore, linkDiscordFromWeb } from './webLink.js';

const logger = new Logger({ name: 'linkMeetup' });

/** Which of our sites the person pressed the button on. */
export type LinkSite = 'host' | 'staff';

const SITES: Record<LinkSite, { attempt: string; name: string }> = {
  host: { attempt: 'host dashboard', name: 'host site' },
  staff: { attempt: 'leadership dashboard', name: 'leadership dashboard' },
};

/** What the website's link hands the Verify steps (VerifyContext). */
export type WebVerifyOptions = Required<
  Pick<VerifyContext, 'saveLink' | 'attempt'>
> & { banWatch: false };

/** Everything the link touches, injectable for tests (linkMeetupDeps.ts). */
export interface LinkMeetupDeps {
  /** The shared organizer account's Meetup id; undefined when none is set. */
  organizerMemberId: () => Promise<string | undefined>;
  exchangeCode: (code: string) => Promise<Tokens>;
  fetchSelf: (accessToken: string) => Promise<{ id: string; name: string }>;
  /** Ban watch: it only reports, and never throws. */
  watchBans: (subject: BanSubject) => Promise<void>;
  isBanned: (accounts: AccountIds) => Promise<boolean>;
  members: () => Promise<WebLinkStore>;
  /** The Link Meetup Account button's steps, saving through `saveLink`. */
  verify: (
    meetupAccessToken: string,
    discordUserId: string,
    options: WebVerifyOptions,
  ) => Promise<VerificationSummary>;
  isServerMember: (discordUserId: string) => Promise<boolean>;
  keepTokens: (discordUserId: string, tokens: Tokens) => Promise<unknown>;
  /** The staff activity log. */
  activity: (entry: LogEntry) => Promise<unknown>;
  /** The staff alerts channel, plain. */
  alert: (entry: LogEntry) => Promise<unknown>;
}

interface Linked {
  meetupId: string;
  meetupName: string;
}

export type LinkMeetupResult =
  /** Linked, and the roles and badges are up to date. */
  | (Linked & { kind: 'linked'; summary: VerificationSummary })
  /** Linked; they are not in our server, so there are no roles to give. */
  | (Linked & { kind: 'not-in-server' })
  /** Linked; the roles step failed. Linking again runs it again. */
  | (Linked & { kind: 'roles-failed' })
  /** One answer for every refusal, so it never says which it was. */
  | { kind: 'cannot-link' }
  | { kind: 'not-in-group'; message: string }
  /** Meetup did not complete the sign-in. */
  | { kind: 'meetup-failed' }
  /** Something we need could not answer. Nothing was linked. */
  | { kind: 'unavailable' };

/** The save was refused: one of the accounts is linked to another one. */
class LinkTakenError extends Error {}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Links the Meetup account behind `code` to a Discord account the caller has
 * proven belongs to this browser, then runs the same steps as the Link Meetup
 * Account button. Shared by the host site and the staff dashboard.
 *
 * Unlike the button it never moves an existing link, and it never carries on
 * when the link could not be saved. The same two accounts again are fine:
 * the steps run again, which is how a failed roles step is retried.
 */
export async function linkMeetupAccount(
  deps: LinkMeetupDeps,
  {
    discordUserId,
    code,
    site,
  }: { discordUserId: string; code: string; site: LinkSite },
): Promise<LinkMeetupResult> {
  // A slow or failing post never holds up or undoes a link.
  const post = (send: () => Promise<unknown>) => {
    Promise.resolve()
      .then(send)
      .catch((error: unknown) =>
        logger.warn(`Meetup link post failed: ${errorName(error)}`),
      );
  };
  const where = SITES[site];

  // Read before the code is used, so a site that cannot tell the shared
  // organizer account apart never holds anyone's tokens.
  let organizerId: string | undefined;
  try {
    organizerId = await deps.organizerMemberId();
  } catch (error: unknown) {
    logger.warn(`Organizer member id read failed: ${errorName(error)}`);
    return { kind: 'unavailable' };
  }
  if (!organizerId) {
    post(() =>
      deps.alert({
        title: 'Linking Meetup on our site is off',
        description:
          'No organizer account is on record, so nobody can link on the ' +
          'website. Set MEETUP_ORGANIZER_MEMBER_ID.',
      }),
    );
    return { kind: 'unavailable' };
  }

  let tokens: Tokens;
  let self: { id: string; name: string };
  try {
    tokens = await deps.exchangeCode(code);
    self = await deps.fetchSelf(tokens.accessToken);
  } catch (error: unknown) {
    // The name only: exchange errors embed Meetup's response body.
    logger.warn(`Meetup link exchange failed: ${errorName(error)}`);
    return { kind: 'meetup-failed' };
  }
  const ids = `<@${discordUserId}> ↔ Meetup member ${self.id}`;

  // Before any refusal, so leadership hears about every match once.
  await deps.watchBans({
    meetupId: self.id,
    discordId: discordUserId,
    name: self.name,
  });
  try {
    if (
      await deps.isBanned({
        meetupIds: [self.id],
        discordIds: [discordUserId],
      })
    ) {
      logger.info(`Meetup link refused (banned): ${ids}`);
      return { kind: 'cannot-link' };
    }
  } catch (error: unknown) {
    logger.warn(`Ban check before a Meetup link failed: ${errorName(error)}`);
    return { kind: 'unavailable' };
  }
  if (
    self.id === organizerId ||
    GUEST_HOST_MEETUP_BLACKLIST.includes(self.id) ||
    GUEST_HOST_BLACKLIST.includes(discordUserId)
  ) {
    logger.info(`Meetup link refused (not allowed): ${ids}`);
    return { kind: 'cannot-link' };
  }

  let saved = false;
  const saveLink = async (info: MeetupLinkInfo) => {
    // The account the checks above were about, and no other.
    if (info.meetupId !== self.id) {
      throw new Error('Meetup answered for two different accounts');
    }
    const outcome = await linkDiscordFromWeb(await deps.members(), {
      meetupId: info.meetupId,
      meetupName: info.meetupName,
      discordUserId,
    });
    if (outcome.kind === 'meetup-taken' || outcome.kind === 'discord-taken') {
      const other =
        outcome.kind === 'meetup-taken'
          ? outcome.otherDiscordId && `<@${outcome.otherDiscordId}>`
          : outcome.otherMeetupId && `Meetup member ${outcome.otherMeetupId}`;
      const taken =
        outcome.kind === 'meetup-taken'
          ? 'That Meetup account'
          : 'That Discord account';
      post(() =>
        deps.alert({
          title: `Duplicate link blocked (${where.name})`,
          description:
            `<@${discordUserId}> tried to link Meetup member ${self.id}. ` +
            `${taken} is already linked to ${other ?? 'another account'}. ` +
            'Nothing was changed.',
        }),
      );
      throw new LinkTakenError();
    }
    saved = true;
    if (outcome.kind === 'linked') {
      post(() =>
        deps.activity({
          title: 'Meetup account linked',
          description: ids,
          fields: [{ name: 'Linked on', value: where.name, inline: true }],
        }),
      );
    }
  };

  let summary: VerificationSummary | undefined;
  let failure: unknown;
  try {
    summary = await deps.verify(tokens.accessToken, discordUserId, {
      saveLink,
      banWatch: false,
      attempt: where.attempt,
    });
  } catch (error: unknown) {
    failure = error;
  }
  if (!saved) {
    if (failure instanceof LinkTakenError) {
      return { kind: 'cannot-link' };
    }
    // Already posted for staff where it was thrown.
    if (failure instanceof NonMemberError) {
      return { kind: 'not-in-group', message: failure.message };
    }
    logger.warn(`Meetup link not saved: ${errorName(failure)}`);
    return { kind: 'unavailable' };
  }

  try {
    await deps.keepTokens(discordUserId, tokens);
  } catch (error: unknown) {
    logger.warn(`Meetup link tokens not kept: ${errorName(error)}`);
  }
  const linked = { meetupId: self.id, meetupName: self.name };
  if (summary !== undefined) {
    return { kind: 'linked', ...linked, summary };
  }
  let inServer = true;
  try {
    inServer = await deps.isServerMember(discordUserId);
  } catch (error: unknown) {
    logger.warn(`Server check after a link failed: ${errorName(error)}`);
  }
  if (!inServer) {
    return { kind: 'not-in-server', ...linked };
  }
  logger.warn(`Roles after a Meetup link failed: ${errorName(failure)}`);
  post(() =>
    deps.alert({
      title: `Roles not updated after linking (${where.name})`,
      description:
        `${ids} is linked, but the roles and badges could not be updated ` +
        `(${errorName(failure)}). They were shown a button to try again.`,
    }),
  );
  return { kind: 'roles-failed', ...linked };
}
