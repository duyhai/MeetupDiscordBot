import crypto from 'crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  LinkMeetupDeps,
  linkMeetupAccount,
} from '../../src/lib/hosts/linkMeetup.js';
import { PostgresMemberRepository } from '../../src/lib/repositories/postgresMemberRepository.js';

// Linking from the website on the real table: whoever is first keeps the
// link, and the other one changes nothing.
const digits = (length: number) =>
  `1${Array.from({ length: length - 1 }, () => crypto.randomInt(10)).join('')}`;

(process.env.DATABASE_URL ? describe : describe.skip)(
  'linking on the website (integration)',
  () => {
    let repo: PostgresMemberRepository;
    beforeAll(async () => {
      repo = await PostgresMemberRepository.instance();
    });

    /** The code stands for the Meetup account that signs in. */
    const link = (discordUserId: string, meetupId: string) => {
      const summary = {
        meetupName: 'Sample Ann',
        meetupMemberUrl: `https://www.meetup.com/members/${meetupId}/`,
        rolesGranted: [],
        hostedCount: 0,
        attendedCount: 0,
      };
      const deps: LinkMeetupDeps = {
        organizerMemberId: async () => 'organizer',
        exchangeCode: async (code) => ({
          accessToken: code,
          refreshToken: 'r',
          expiresAt: 1,
        }),
        fetchSelf: async (id) => ({ id, name: 'Sample Ann' }),
        watchBans: async () => undefined,
        isBanned: async () => false,
        members: async () => repo,
        verify: async (id, _discord, { saveLink }) => {
          await saveLink({
            meetupId: id,
            meetupName: 'Sample Ann',
            meetupMemberUrl: summary.meetupMemberUrl,
          });
          return summary;
        },
        isServerMember: async () => true,
        keepTokens: async () => undefined,
        activity: async () => undefined,
        alert: async () => undefined,
      };
      return linkMeetupAccount(deps, {
        discordUserId,
        code: meetupId,
        site: 'host',
      });
    };
    const kinds = (results: { kind: string }[]) =>
      results.map(({ kind }) => kind).sort();

    it('two Discord accounts for one Meetup account: one is linked', async () => {
      const meetupId = digits(9);
      const discords = [digits(18), digits(18)];
      const results = await Promise.all(
        discords.map((discord) => link(discord, meetupId)),
      );
      expect(kinds(results)).toEqual(['cannot-link', 'linked']);
      const winner = discords[results.findIndex((r) => r.kind === 'linked')];
      expect((await repo.findByMeetupId(meetupId))?.discordUserId).toBe(winner);
      const rows = await Promise.all(
        discords.map((discord) => repo.findByDiscordId(discord)),
      );
      expect(rows.filter((r) => r?.meetupId === meetupId)).toHaveLength(1);
    });

    it('two Meetup accounts for one Discord account: one is linked', async () => {
      const discord = digits(18);
      const meetups = [digits(9), digits(9)];
      const results = await Promise.all(
        meetups.map((meetupId) => link(discord, meetupId)),
      );
      expect(kinds(results)).toEqual(['cannot-link', 'linked']);
      const winner = meetups[results.findIndex((r) => r.kind === 'linked')];
      expect((await repo.findByDiscordId(discord))?.meetupId).toBe(winner);
    });

    it('the same two accounts again are fine, which is how a retry works', async () => {
      const [discord, meetupId] = [digits(18), digits(9)];
      expect((await link(discord, meetupId)).kind).toBe('linked');
      expect((await link(discord, meetupId)).kind).toBe('linked');
      expect((await link(discord, digits(9))).kind).toBe('cannot-link');
      expect((await repo.findByDiscordId(discord))?.meetupId).toBe(meetupId);
    });
  },
);
