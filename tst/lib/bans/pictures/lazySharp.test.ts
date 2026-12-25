import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Client } from 'discord.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultReusedPictureDeps,
  reusedPictureEnabled,
  runReusedPictureDaily,
} from '../../../../src/lib/bans/pictures/daily.js';
import {
  hashPicture,
  PICTURE_MAX_PIXELS,
  PICTURE_TIME_LIMIT_S,
  PictureToolMissing,
} from '../../../../src/lib/bans/pictures/pictureHash.js';
import type { BanHit } from '../../../../src/lib/bans/watch/alert.js';
import type { LogEntry } from '../../../../src/lib/helpers/discordLogger.js';
import { pngChunk } from './hostileFiles.js';

// The production wiring over fakes of what it reaches: with the flag Off
// nothing is read, downloaded, decoded or written, and sharp is not loaded.

const fakes = vi.hoisted(() => ({
  stage: 'off',
  version: 0,
  sharpLoads: 0,
  sharpBroken: false,
  sharp: Object.assign(vi.fn(), {
    cache: vi.fn(),
    concurrency: vi.fn(),
    block: vi.fn(),
    unblock: vi.fn(),
  }),
  flagGet: vi.fn(),
  hashes: vi.fn(),
  bans: vi.fn(),
  fetchBytes: vi.fn(),
  logAlert: vi.fn<(client: unknown, entry: LogEntry) => Promise<boolean>>(),
}));

vi.mock('sharp', () => {
  fakes.sharpLoads += 1;
  if (fakes.sharpBroken) {
    throw new Error('no binary for this machine');
  }
  return { default: fakes.sharp };
});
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
const URL_OK = 'https://secure.meetupstatic.com/photos/member/a/thumb.jpeg';
const roster = [
  {
    id: '2002',
    name: 'Sample Person',
    username: null,
    status: 'ACTIVE',
    memberPhoto: { id: 'p1', thumbUrl: URL_OK },
  },
];
/** Well formed as far as its chunks go, with nothing in them. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  pngChunk('IDAT', Buffer.alloc(0)),
  pngChunk('IEND', Buffer.alloc(0)),
]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DATABASE_URL', 'postgres://reused-picture.invalid/none');
  fakes.stage = 'off';
  fakes.version = 0;
  fakes.sharpBroken = false;
  fakes.flagGet.mockImplementation(async () => ({
    stage: fakes.stage,
    version: fakes.version,
  }));
});

describe('with the flag Off', () => {
  it('reads no ban, downloads nothing, posts nothing and never loads sharp', async () => {
    const result = await runReusedPictureDaily(
      defaultReusedPictureDeps(client),
      roster,
    );
    expect(fakes.flagGet).toHaveBeenCalledWith('reused-picture');
    expect(result.checked).toBe(0);
    expect(fakes.hashes).not.toHaveBeenCalled();
    expect(fakes.bans).not.toHaveBeenCalled();
    expect(fakes.fetchBytes).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
    expect(fakes.sharpLoads).toBe(0);
  });

  it('switched back to Off, it only empties the hash tables', async () => {
    fakes.version = 2;
    const clearHashes = vi.fn(async () => undefined);
    fakes.hashes.mockResolvedValue({ clearHashes });
    await runReusedPictureDaily(defaultReusedPictureDeps(client), roster);
    expect(clearHashes).toHaveBeenCalledTimes(1);
    expect(fakes.fetchBytes).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
    expect(fakes.sharpLoads).toBe(0);
  });

  it('posts nothing even when handed a match', async () => {
    const hit: BanHit = {
      source: 'picture',
      match: { banId: 7, reason: 'picture' },
      subject: { meetupId: '2002' },
    };
    const stands = async () => true;
    await defaultReusedPictureDeps(client).report([hit], stands);
    expect(fakes.bans).not.toHaveBeenCalled();
    expect(fakes.logAlert).not.toHaveBeenCalled();
  });

  it('no database configured is Off', async () => {
    fakes.stage = 'on';
    expect(await reusedPictureEnabled()).toBe(true);
    vi.stubEnv('DATABASE_URL', '');
    expect(await reusedPictureEnabled()).toBe(false);
  });

  it('no file in src imports sharp except when it is first needed', () => {
    const root = path.resolve(import.meta.dirname, '../../../../src');
    const users = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) =>
        /['"]sharp['"]/.test(readFileSync(path.join(root, file), 'utf8')),
      );
    expect(users).toEqual([
      path.join('lib', 'bans', 'pictures', 'pictureHash.ts'),
    ]);
    const text = readFileSync(path.join(root, users[0]), 'utf8');
    expect(text).not.toMatch(/^import (?!type)[^;]*['"]sharp['"]/m);
  });
});

describe('downloads', () => {
  it('go only to Meetup photo addresses', async () => {
    fakes.fetchBytes.mockResolvedValue(PNG);
    const { fetchBytes } = defaultReusedPictureDeps(client);
    for (const url of [
      'http://secure.meetupstatic.com/photos/member/a.jpeg',
      'https://secure.meetupstatic.com:8443/photos/member/a.jpeg',
      'https://secure.meetupstatic.com.example.test/photos/a.jpeg',
      'https://cdn.discordapp.com/photos/a.jpeg',
      'https://127.0.0.1/photos/a.jpeg',
      // Meetup's own artwork, such as a default picture.
      'https://secure.meetupstatic.com/images/default.png',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await fetchBytes(url)).toBeNull();
    }
    expect(fakes.fetchBytes).not.toHaveBeenCalled();
    expect(await fetchBytes(URL_OK)).toBe(PNG);
    expect(fakes.fetchBytes).toHaveBeenCalledWith(URL_OK, 153_600, 5_000);
  });
});

describe('sharp, when it is needed', () => {
  it('missing on this machine is its own error, and is tried again', async () => {
    fakes.sharpBroken = true;
    await expect(hashPicture(PNG)).rejects.toThrow(PictureToolMissing);
  });

  it('is loaded once with no cache, one thread and only three decoders, and every decode has its limits', async () => {
    vi.resetModules();
    const fresh =
      await import('../../../../src/lib/bans/pictures/pictureHash.js');
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    for (const step of [
      'timeout',
      'flatten',
      'toColourspace',
      'removeAlpha',
      'resize',
      'raw',
    ]) {
      chain[step] = vi.fn(() => chain);
    }
    chain.metadata = vi.fn(async () => ({}));
    chain.toBuffer = vi.fn(async () => {
      throw new Error('timeout: 40% complete');
    });
    fakes.sharp.mockReturnValue(chain);
    const loads = fakes.sharpLoads;
    const slow = { ok: false, reason: 'slow' };
    expect(await fresh.hashPicture(PNG)).toEqual(slow);
    expect(await fresh.hashPicture(PNG)).toEqual(slow);
    expect(fakes.sharpLoads - loads).toBeLessThanOrEqual(1);
    expect(fakes.sharp.cache).toHaveBeenCalledExactlyOnceWith(false);
    expect(fakes.sharp.concurrency).toHaveBeenCalledExactlyOnceWith(1);
    expect(fakes.sharp.block).toHaveBeenCalledWith({
      operation: ['VipsForeignLoad'],
    });
    expect(fakes.sharp).toHaveBeenCalledWith(PNG, {
      limitInputPixels: PICTURE_MAX_PIXELS,
      failOn: 'error',
      pages: 1,
    });
    expect(chain.timeout).toHaveBeenCalledWith({
      seconds: PICTURE_TIME_LIMIT_S,
    });
  });
});
