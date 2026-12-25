import { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultReusedPictureDeps,
  runReusedPictureDailySafely,
} from '../../../../src/lib/bans/pictures/daily.js';
import type {
  LogEntry,
  LogPictures,
} from '../../../../src/lib/helpers/discordLogger.js';
import { fakeHitStore } from '../watch/fakeHitStore.js';
import { drawScene } from './drawnImages.js';

// The production wiring from the flag to the alert, over fakes of the
// database, the photo host and Discord. The decode and the hashes are real.

const fakes = vi.hoisted(() => ({
  flagGet: vi.fn(),
  hashes: vi.fn(),
  bans: vi.fn(),
  photoStands: vi.fn(),
  fetchBytes: vi.fn(),
  logAlert:
    vi.fn<
      (
        client: unknown,
        entry: LogEntry,
        shown?: LogPictures,
      ) => Promise<boolean>
    >(),
}));
vi.mock(
  '../../../../src/lib/repositories/postgresFeatureFlagRepository.js',
  () => ({
    PostgresFeatureFlagRepository: {
      instance: async () => ({ get: fakes.flagGet }),
    },
  }),
);
vi.mock(
  '../../../../src/lib/repositories/postgresPictureHashRepository.js',
  () => ({ PostgresPictureHashRepository: { instance: fakes.hashes } }),
);
vi.mock('../../../../src/lib/repositories/postgresBanRepository.js', () => ({
  PostgresBanRepository: { instance: fakes.bans },
}));
vi.mock(
  '../../../../src/lib/repositories/postgresIdentityRepository.js',
  () => ({
    PostgresIdentityRepository: {
      instance: async () => ({ getMeetupPhoto: async () => undefined }),
    },
  }),
);
vi.mock('../../../../src/util/boundedFetch.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../../src/util/boundedFetch.js')
  >()),
  fetchBytesCappedOutcome: fakes.fetchBytes,
}));
vi.mock('../../../../src/lib/helpers/discordLogger.js', () => ({
  logAlert: fakes.logAlert,
}));

const client = {} as Client;
const roster = [
  {
    id: '2002',
    name: 'Sample Person',
    username: null,
    status: 'ACTIVE',
    memberPhoto: {
      id: 'p1',
      thumbUrl: 'https://secure.meetupstatic.com/photos/member/a/thumb.jpeg',
    },
  },
];

beforeEach(async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://reused-picture.invalid/none');
  const picture = await drawScene(1);
  let ban: Buffer | null = null;
  fakes.hashes.mockResolvedValue({
    purgeBanHashes: async () => 0,
    bansToHash: async () => [{ banId: 7, version: 'v1' }],
    banPhoto: async () => picture,
    putBanHash: async (_: unknown, hash: Buffer | null) => {
      ban = hash;
      return true;
    },
    banHashes: async () => [
      { banId: 7, version: 'v1', hash: ban, meetupIds: ['1001'] },
    ],
    photoStands: fakes.photoStands,
    memberHashes: async () => new Map(),
    putMemberHash: async () => undefined,
    deleteMemberHashes: async () => 0,
    cursor: async () => undefined,
    setCursor: async () => undefined,
  });
  const store = fakeHitStore();
  fakes.bans.mockResolvedValue({
    postedHits: store.posted,
    claimHit: store.claimHit,
    markHitPosted: store.markPosted,
    releaseHit: store.release,
    getPhoto: async () => picture,
  });
  fakes.fetchBytes.mockResolvedValue(picture);
  fakes.logAlert.mockResolvedValue(true);
  fakes.photoStands.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('the production wiring', () => {
  it('with reused-picture On and ban-watch Off, a match is alerted, once', async () => {
    fakes.flagGet.mockImplementation(async (key: string) => {
      if (key === 'reused-picture') {
        return { stage: 'on', version: 1 };
      }
      return { stage: 'off', version: 0 };
    });
    await runReusedPictureDailySafely(defaultReusedPictureDeps(client), roster);
    await runReusedPictureDailySafely(defaultReusedPictureDeps(client), roster);
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.logAlert.mock.calls[0][1].title).toBe(
      'Check: looks like the picture on ban record 7',
    );
    const asked = new Set(fakes.flagGet.mock.calls.map(([key]) => String(key)));
    expect([...asked]).toEqual(['reused-picture', 'alert-photos']);
  });

  it("the alert's picture shows the member's own Meetup photo from today", async () => {
    fakes.flagGet.mockResolvedValue({ stage: 'on', version: 1 });
    await runReusedPictureDailySafely(defaultReusedPictureDeps(client), roster);
    // Once to compare it, and once more for the alert.
    expect(fakes.fetchBytes.mock.calls.map(([url]) => String(url))).toEqual([
      roster[0].memberPhoto.thumbUrl,
      roster[0].memberPhoto.thumbUrl,
    ]);
    expect(fakes.logAlert).toHaveBeenCalledTimes(1);
    expect(fakes.logAlert.mock.calls[0][2]?.pictures[0].alt).toBe(
      "Left: the photo on the ban record. Right: this person's Meetup picture.",
    );
  });

  it('nothing is alerted when the ban or its photo changed just before', async () => {
    fakes.flagGet.mockResolvedValue({ stage: 'on', version: 1 });
    fakes.photoStands.mockResolvedValue(false);
    await runReusedPictureDailySafely(defaultReusedPictureDeps(client), roster);
    expect(fakes.photoStands).toHaveBeenCalledExactlyOnceWith(
      { banId: 7, version: 'v1' },
      '2002',
    );
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('with ban-watch On and reused-picture Off, nothing is', async () => {
    fakes.flagGet.mockImplementation(async (key: string) => {
      if (key === 'reused-picture') {
        return { stage: 'off', version: 0 };
      }
      return { stage: 'on', version: 1 };
    });
    await runReusedPictureDailySafely(defaultReusedPictureDeps(client), roster);
    expect(fakes.logAlert).not.toHaveBeenCalled();
    expect(fakes.fetchBytes).not.toHaveBeenCalled();
  });
});
