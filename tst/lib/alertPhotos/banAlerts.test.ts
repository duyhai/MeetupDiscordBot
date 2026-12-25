import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  banAlertPicture,
  BanPhotoDeps,
} from '../../../src/lib/alertPhotos/banPhotos.js';
import { BanWatchEntry } from '../../../src/lib/bans/types.js';
import {
  BAN_PICTURE_MS,
  BAN_PICTURES_RUN_MS,
  BanAlertDeps,
  BanHit,
  banHitEntry,
  banReportRun,
  reportBanHits,
} from '../../../src/lib/bans/watch/alert.js';
import {
  BAN_LIVE_CEILING_MS,
  checkBanLive,
} from '../../../src/lib/bans/watch/live.js';
import {
  LogEntry,
  LogPicture,
} from '../../../src/lib/helpers/discordLogger.js';
import { fakeAlertDeps, fakeHitStore } from '../bans/watch/fakeHitStore.js';
import { withPngChunks, textBombs } from '../bans/pictures/hostileFiles.js';
import { BLUE, plain, RED } from './helpers.js';

// The real picture code behind the real claim, post and mark steps.

let red: Buffer;
let blue: Buffer;
beforeAll(async () => {
  red = await plain(RED);
  blue = await plain(BLUE);
});
afterEach(() => vi.useRealTimers());

const nameHit = (meetupId = '1001', banId = 7): BanHit => ({
  match: { banId, reason: 'name' },
  source: 'roster',
  subject: { meetupId, name: 'Sample Person' },
});

const never = () => new Promise<never>(() => undefined);
const boom = async () => {
  throw new Error('db down');
};

function setUp(over: Partial<BanPhotoDeps> = {}, postOk = true) {
  const photos: BanPhotoDeps = {
    enabled: async () => true,
    banPhoto: async () => red,
    meetupPhoto: async () => blue,
    discordPhoto: async () => undefined,
    fetchBytes: async () => null,
    ...over,
  };
  const store = fakeHitStore();
  const base = fakeAlertDeps({ store, postOk });
  const posts: { entry: LogEntry; picture?: LogPicture; args: number }[] = [];
  const order: string[] = [];
  const deps = {
    ...base.deps,
    claimHit: vi.fn(async (claim: Parameters<typeof store.claimHit>[0]) => {
      order.push('claim');
      return store.claimHit(claim);
    }),
    picture: vi.fn<BanAlertDeps['picture']>(
      async ({ match, subject }, urls, time) => {
        order.push('picture');
        return banAlertPicture(photos, match.banId, subject, urls, time);
      },
    ),
    stands: vi.fn(async (_hit: BanHit) => {
      order.push('stands');
      return true;
    }),
    post: vi.fn(async (...args: [LogEntry, LogPicture?]) => {
      order.push('post');
      posts.push({ entry: args[0], picture: args[1], args: args.length });
      return postOk;
    }),
    markPosted: vi.fn(async (...args: Parameters<typeof store.markPosted>) => {
      order.push('mark');
      return store.markPosted(...args);
    }),
  } satisfies BanAlertDeps;
  return { deps, store, posts, order };
}

describe('a ban alert with its picture', () => {
  it.each(['name', 'meetup-id', 'picture'] as const)(
    'goes out once with the same text as before (%s)',
    async (reason) => {
      const hit = { ...nameHit(), match: { banId: 7, reason } };
      const t = setUp();
      expect(await reportBanHits(t.deps, [hit])).toMatchObject({ posted: 1 });
      expect(t.order).toEqual(['claim', 'picture', 'stands', 'post', 'mark']);
      expect(t.posts[0].entry).toEqual(banHitEntry(hit));
      expect(t.posts[0].picture?.jpeg.length).toBeGreaterThan(1000);
      await reportBanHits(t.deps, [hit]);
      expect(t.posts).toHaveLength(1);
    },
  );

  it('a match on a name still says it is most likely someone else, and nothing says who', async () => {
    const t = setUp();
    await reportBanHits(t.deps, [nameHit()]);
    const [{ entry, picture }] = t.posts;
    expect(entry.description).toContain(
      'this is most likely a different person',
    );
    expect(JSON.stringify(entry) + picture.alt).not.toMatch(/Sample|Person/);
    expect(picture).not.toHaveProperty('note');
  });

  it('Off: posted with the same single argument as before', async () => {
    const t = setUp({ enabled: async () => false });
    await reportBanHits(t.deps, [nameHit()]);
    expect(t.posts).toEqual([
      { entry: banHitEntry(nameHit()), picture: undefined, args: 1 },
    ]);
  });

  it.each<[string, Partial<BanPhotoDeps>, boolean]>([
    ['no ban photo', { banPhoto: async () => undefined }, true],
    ['no photo of the person', { meetupPhoto: async () => undefined }, true],
    [
      'neither photo',
      { banPhoto: async () => undefined, meetupPhoto: async () => undefined },
      false,
    ],
    ['a broken photo', { meetupPhoto: async () => Buffer.from('x') }, true],
    ['a photo of 2 MB', { meetupPhoto: async () => Buffer.alloc(2e6) }, true],
    ['the database down', { banPhoto: boom, meetupPhoto: boom }, false],
    ['the switch unreadable', { enabled: boom }, false],
    ['a download that throws', { fetchBytes: boom }, false],
  ])(
    '%s: the text goes out, once, and is marked',
    async (_what, over, shown) => {
      const t = setUp(over);
      const run = { ...banReportRun(), photoUrls: () => ['https://a.test/a'] };
      const counts = await reportBanHits(
        t.deps,
        [nameHit()],
        undefined,
        undefined,
        run,
      );
      expect(counts).toMatchObject({ posted: 1, failed: 0 });
      expect(t.posts).toHaveLength(1);
      expect(t.posts[0].entry).toEqual(banHitEntry(nameHit()));
      expect(t.posts[0].picture !== undefined).toBe(shown);
      expect(t.store.postedCount()).toBe(1);
    },
  );

  it('a file packed with 100 MB of text is shown as the small photo it is', async () => {
    const packed = withPngChunks(red, textBombs('zTXt', 20, 5_000_000));
    const t = setUp({ banPhoto: async () => packed });
    await reportBanHits(t.deps, [nameHit()]);
    expect(t.posts).toHaveLength(1);
  });

  it('reads that hang hold the text up for 3 s, and 10 s for a whole run', async () => {
    vi.useFakeTimers();
    const t = setUp({ banPhoto: never });
    const hits = ['1', '2', '3', '4', '5', '6'].map((id) => nameHit(id));
    const startedAt = Date.now();
    const at: number[] = [];
    t.deps.post.mockImplementation(async () => {
      at.push(Date.now() - startedAt);
      return true;
    });
    const done = reportBanHits(t.deps, hits);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await done).toMatchObject({ posted: 6 });
    expect(at).toEqual([3000, 6000, 9000, 10000, 10000, 10000]);
    expect([BAN_PICTURE_MS, BAN_PICTURES_RUN_MS]).toEqual([3000, 10_000]);
    expect(t.deps.picture).toHaveBeenCalledTimes(4);
  });

  it('makes none after the time a run set for them', async () => {
    const t = setUp();
    const run = { ...banReportRun(), picturesUntil: Date.now() + 500 };
    await reportBanHits(t.deps, [nameHit()], undefined, undefined, run);
    expect(t.deps.picture).not.toHaveBeenCalled();
    expect(t.posts[0].picture).toBeUndefined();
  });

  it('no longer true when asked right before the post: nothing is sent', async () => {
    const t = setUp();
    t.deps.stands.mockResolvedValue(false);
    expect(await reportBanHits(t.deps, [nameHit()])).toMatchObject({
      posted: 0,
      suppressed: 1,
    });
    expect(t.posts).toEqual([]);
    expect(t.deps.release).toHaveBeenCalledTimes(1);
  });

  it('a run cancelled while the picture is made posts nothing and gives the claim back', async () => {
    const cancel = new AbortController();
    const t = setUp({
      banPhoto: async () => {
        cancel.abort();
        return red;
      },
    });
    expect(
      await reportBanHits(t.deps, [nameHit()], undefined, cancel.signal),
    ).toMatchObject({ posted: 0, stopped: 1 });
    expect(t.posts).toEqual([]);
    expect(t.deps.release).toHaveBeenCalledTimes(1);
  });

  it('a post that did not land is released, not marked, for a later run', async () => {
    const t = setUp({}, false);
    expect(await reportBanHits(t.deps, [nameHit()])).toMatchObject({
      posted: 0,
      failed: 1,
    });
    expect(t.posts).toHaveLength(1);
    expect(t.deps.markPosted).not.toHaveBeenCalled();
    expect(t.deps.release).toHaveBeenCalledTimes(1);
  });

  it('photo addresses go to the picture and are never stored', async () => {
    const t = setUp();
    const url = 'https://secure.meetupstatic.com/photos/member/a.jpeg';
    const run = { ...banReportRun(), photoUrls: () => [url] };
    await reportBanHits(t.deps, [nameHit()], undefined, undefined, run);
    expect(t.deps.picture.mock.calls[0][1]).toEqual([url]);
    expect(JSON.stringify(t.deps.claimHit.mock.calls)).not.toContain('http');
  });
});

describe('a check while someone verifies, links or joins', () => {
  it('still answers within 2 s when the photos hang, and then posts the text once', async () => {
    vi.useFakeTimers();
    const t = setUp({ banPhoto: never });
    const ban: BanWatchEntry = {
      banId: 7,
      meetupIds: ['1001'],
      discordIds: [],
      names: [],
    };
    const startedAt = Date.now();
    let waited = -1;
    const check = checkBanLive(
      {
        enabled: async () => true,
        watchList: async () => [ban],
        report: (hits) => reportBanHits(t.deps, hits),
        leftServer: async () => undefined,
      },
      'verify',
      { meetupId: '1001' },
    ).then(() => {
      waited = Date.now() - startedAt;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await check;
    expect(waited).toBe(BAN_LIVE_CEILING_MS);
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0].picture).toBeUndefined();
  });
});
