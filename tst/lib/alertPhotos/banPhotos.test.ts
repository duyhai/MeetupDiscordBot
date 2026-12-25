import { Client } from 'discord.js';
import nock from 'nock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  banAlertPicture,
  BanPhotoDeps,
  defaultBanPhotoDeps,
} from '../../../src/lib/alertPhotos/banPhotos.js';
import { withinPictureTime } from '../../../src/lib/alertPhotos/time.js';
import { GUILD_ID } from '../../../src/constants.js';
import { BLUE, colourAt, GREEN, near, plain, plenty, RED } from './helpers.js';

const DISCORD = '111111111111111111';
const URLS = [
  'https://secure.meetupstatic.com/photos/member/a/standard.jpeg',
  'https://secure.meetupstatic.com/photos/member/a/thumb.jpeg',
];

const repo = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getMeetupPhoto: vi.fn(),
}));
vi.mock(
  '../../../src/lib/repositories/postgresIdentityRepository.js',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    PostgresIdentityRepository: { instance: async () => repo },
  }),
);

let red: Buffer;
let blue: Buffer;
let green: Buffer;

beforeEach(async () => {
  vi.clearAllMocks();
  red = await plain(RED);
  blue = await plain(BLUE);
  green = await plain(GREEN);
});

const fakeDeps = (over: Partial<BanPhotoDeps> = {}) =>
  ({
    enabled: vi.fn(async () => true),
    banPhoto: vi.fn(async () => red),
    meetupPhoto: vi.fn(async () => blue),
    discordPhoto: vi.fn(async () => undefined),
    fetchBytes: vi.fn(async () => null),
    ...over,
  }) satisfies BanPhotoDeps;

const person = (jpeg: Buffer) => colourAt(jpeg, 600, 250);

describe('banAlertPicture', () => {
  it('Off: reads nothing and makes nothing', async () => {
    const deps = fakeDeps({ enabled: vi.fn(async () => false) });
    const subject = { meetupId: '1', discordId: DISCORD };
    expect(
      await banAlertPicture(deps, 7, subject, URLS, plenty),
    ).toBeUndefined();
    for (const read of [
      deps.banPhoto,
      deps.meetupPhoto,
      deps.discordPhoto,
      deps.fetchBytes,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it('takes today’s Meetup photo before the small one on file', async () => {
    const deps = fakeDeps({ fetchBytes: vi.fn(async () => green) });
    const made = await banAlertPicture(
      deps,
      7,
      { meetupId: '1' },
      URLS,
      plenty,
    );
    expect(near(await person(made.jpeg), GREEN)).toBe(true);
    expect(deps.fetchBytes).toHaveBeenCalledTimes(1);
    expect(deps.meetupPhoto).not.toHaveBeenCalled();
    expect(made.alt).toBe(
      "Left: the photo on the ban record. Right: this person's Meetup picture.",
    );
  });

  it('a download that fails, is too large or cannot be read leaves the one on file', async () => {
    for (const body of [null, 'too-large' as const, Buffer.from('<html>')]) {
      const deps = fakeDeps({ fetchBytes: vi.fn(async () => body) });
      // eslint-disable-next-line no-await-in-loop
      const made = await banAlertPicture(
        deps,
        7,
        { meetupId: '1' },
        URLS,
        plenty,
      );
      // eslint-disable-next-line no-await-in-loop
      expect(near(await person(made.jpeg), BLUE)).toBe(true);
      expect(deps.fetchBytes).toHaveBeenCalledTimes(2);
    }
  });

  it('with no Meetup photo it takes the Discord one, larger before stored', async () => {
    const discordPhoto = vi.fn(async () => ({
      urls: ['https://cdn.discordapp.com/avatars/1/a.webp?size=256'],
      stored: [blue],
    }));
    const subject = { meetupId: '1', discordId: DISCORD };
    const meetupPhoto = vi.fn(async () => undefined);
    const large = await banAlertPicture(
      fakeDeps({
        meetupPhoto,
        discordPhoto,
        fetchBytes: vi.fn(async () => green),
      }),
      7,
      subject,
      [],
      plenty,
    );
    expect(near(await person(large.jpeg), GREEN)).toBe(true);
    expect(large.alt).toContain("this person's Discord picture");
    const small = await banAlertPicture(
      fakeDeps({ meetupPhoto, discordPhoto }),
      7,
      subject,
      [],
      plenty,
    );
    expect(near(await person(small.jpeg), BLUE)).toBe(true);
  });

  it.each([
    [
      'no photo on the record',
      async () => undefined,
      'no photo on the ban record',
    ],
    [
      'a failed read',
      async () => {
        throw new Error('db down');
      },
      'the photo on the ban record is not available',
    ],
    [
      'a broken photo',
      async () => Buffer.from('broken'),
      'the photo on the ban record is not available',
    ],
  ])('%s still shows the person', async (_what, banPhoto, words) => {
    const made = await banAlertPicture(
      fakeDeps({ banPhoto }),
      7,
      { meetupId: '1' },
      [],
      plenty,
    );
    expect(near(await person(made.jpeg), BLUE)).toBe(true);
    expect(made.alt).toContain(`Left: ${words}.`);
  });

  it('no photo of the person still shows the ban photo; neither is no picture', async () => {
    const meetupPhoto = vi.fn(async () => undefined);
    const made = await banAlertPicture(
      fakeDeps({ meetupPhoto }),
      7,
      { meetupId: '1' },
      [],
      plenty,
    );
    expect(near(await colourAt(made.jpeg, 200, 250), RED)).toBe(true);
    expect(made.alt).toContain('no picture of this person is available');
    expect(
      await banAlertPicture(
        fakeDeps({ meetupPhoto, banPhoto: vi.fn(async () => undefined) }),
        7,
        { meetupId: '1' },
        [],
        plenty,
      ),
    ).toBeUndefined();
  });

  it('downloads that hang to their limit still leave time for the photo on file', async () => {
    const asked: number[] = [];
    const deps = fakeDeps({
      // As the real download: null once its time is over.
      fetchBytes: vi.fn(async (_url: string, ms: number) => {
        asked.push(ms);
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
        return null;
      }),
    });
    const startedAt = Date.now();
    const made = await withinPictureTime(3000, (time) =>
      banAlertPicture(deps, 7, { meetupId: '1' }, URLS, time),
    );
    expect(near(await person(made.jpeg), BLUE)).toBe(true);
    expect(asked[0]).toBeLessThanOrEqual(1200);
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it('the description says nothing about who it is or whether they match', async () => {
    const made = await banAlertPicture(
      fakeDeps(),
      712,
      { meetupId: '100200300', discordId: DISCORD, name: 'Sample Person' },
      [],
      plenty,
    );
    expect(made.alt).not.toMatch(/[0-9]|Sample|match|same|looks/i);
  });
});

describe('the production reads', () => {
  const client = (member?: object) =>
    ({
      guilds: {
        cache: new Map([
          [
            GUILD_ID,
            { members: { cache: new Map(member ? [[DISCORD, member]] : []) } },
          ],
        ]),
      },
    }) as unknown as Client;

  it('downloads only from Discord’s and Meetup’s picture hosts', async () => {
    const { fetchBytes } = defaultBanPhotoDeps(client());
    const seen: string[] = [];
    nock.emitter.on('no match', (req: { host?: string }) => {
      seen.push(String(req.host));
    });
    for (const url of [
      'http://secure.meetupstatic.com/photos/a.jpeg',
      'https://secure.meetupstatic.com.example.test/a.jpeg',
      'https://127.0.0.1/a.jpeg',
      'https://example.test/a.jpeg',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await fetchBytes(url, 1000)).toBeNull();
    }
    nock.emitter.removeAllListeners('no match');
    expect(seen).toEqual([]);
  });

  it('takes a photo from there, but not one over the size limit', async () => {
    const { fetchBytes } = defaultBanPhotoDeps(client());
    const host = nock('https://secure.meetupstatic.com');
    host.get('/photos/a.jpeg').reply(200, red);
    host.get('/photos/b.jpeg').reply(200, Buffer.alloc(153_601));
    const at = (name: string) =>
      `https://secure.meetupstatic.com/photos/${name}`;
    expect(await fetchBytes(at('a.jpeg'), 1000)).toEqual(red);
    expect(await fetchBytes(at('b.jpeg'), 1000)).toBe('too-large');
    nock.cleanAll();
  });

  it('asks for the 256 pixel Discord avatar, server avatar first', async () => {
    repo.getSnapshot.mockResolvedValue({
      memberAvatarHash: 'mmm',
      userAvatarHash: 'uuu',
      memberAvatarThumb: red,
      userAvatarThumb: blue,
    });
    const found = await defaultBanPhotoDeps(client()).discordPhoto(DISCORD);
    expect(found).toEqual({
      urls: [
        `https://cdn.discordapp.com/guilds/${GUILD_ID}/users/${DISCORD}/avatars/mmm.webp?size=256`,
        `https://cdn.discordapp.com/avatars/${DISCORD}/uuu.webp?size=256`,
      ],
      stored: [red, blue],
    });
  });

  it('someone new, not on file, is taken from the bot’s own member list', async () => {
    repo.getSnapshot.mockResolvedValue(undefined);
    const found = await defaultBanPhotoDeps(
      client({ avatar: null, user: { avatar: 'new' } }),
    ).discordPhoto(DISCORD);
    expect(found).toEqual({
      urls: [`https://cdn.discordapp.com/avatars/${DISCORD}/new.webp?size=256`],
      stored: [],
    });
  });

  it('a copy on file of a picture they no longer have is not "now"', async () => {
    repo.getSnapshot.mockResolvedValue({
      memberAvatarHash: null,
      userAvatarHash: 'old',
      memberAvatarThumb: null,
      userAvatarThumb: blue,
    });
    const found = await defaultBanPhotoDeps(
      client({ avatar: null, user: { avatar: 'new' } }),
    ).discordPhoto(DISCORD);
    expect(found?.stored).toEqual([]);
  });
});
