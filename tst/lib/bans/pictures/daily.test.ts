import sharp from 'sharp';
import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isMemberPhotoUrl,
  PICTURE_BUDGET_MS,
  PICTURE_FLAG_EVERY,
  PICTURE_DEADLINE_MS,
  PICTURE_RUN_MAX,
  PICTURE_SHARED_MAX,
  pictureWindow,
  ReusedPictureDeps,
  ReusedPictureStage,
  runReusedPictureDaily,
  runReusedPictureDailySafely,
} from '../../../../src/lib/bans/pictures/daily.js';
import {
  hashPicture,
  PictureToolMissing,
} from '../../../../src/lib/bans/pictures/pictureHash.js';
import {
  BanPhotoVersion,
  PICTURE_HASH_BYTES,
  StoredPictureHash,
} from '../../../../src/lib/bans/pictures/types.js';
import { BanHit, reportBanHits } from '../../../../src/lib/bans/watch/alert.js';
import { MeetupGroupMember } from '../../../../src/lib/client/meetup/types.js';
import { fakeAlertDeps } from '../watch/fakeHitStore.js';
import { drawFlat, drawScene } from './drawnImages.js';

const url = (name: string) =>
  `https://secure.meetupstatic.com/photos/member/${name}.jpeg`;

const member = (id: string, photo: string | null): MeetupGroupMember => ({
  id,
  name: 'Sample Person',
  username: null,
  status: 'ACTIVE',
  memberPhoto:
    photo === null
      ? null
      : {
          id: photo,
          thumbUrl: url(`${photo}-thumb`),
          standardUrl: url(photo),
        },
});

interface FakeBan {
  id: number;
  photo: Buffer;
  meetupIds: string[];
  /** Another one is another photo; 'v1' when not given. */
  version?: string;
}

/** The hash repository in memory, and the pictures the photo host has. */
function setup(bans: FakeBan[], photos: Record<string, Buffer> = {}) {
  const banRows = new Map<number, Buffer | null>();
  const members = new Map<string, StoredPictureHash>();
  const state = { cursor: undefined as string | undefined, now: 0 };
  const repo = {
    purgeBanHashes: vi.fn(async () => {
      const active = new Set(bans.map((b) => b.id));
      const gone = [...banRows.keys()].filter((id) => !active.has(id));
      gone.forEach((id) => banRows.delete(id));
      return gone.length;
    }),
    bansToHash: vi.fn(async () =>
      bans
        .filter((b) => !banRows.has(b.id))
        .map((b) => ({ banId: b.id, version: b.version ?? 'v1' })),
    ),
    banPhoto: vi.fn(
      async (ban: BanPhotoVersion) =>
        bans.find((b) => b.id === ban.banId)?.photo,
    ),
    photoStands: vi.fn(async (ban: BanPhotoVersion, memberId: string) =>
      bans.some(
        (b) =>
          b.id === ban.banId &&
          (b.version ?? 'v1') === ban.version &&
          !b.meetupIds.includes(memberId),
      ),
    ),
    putBanHash: vi.fn(async (ban: BanPhotoVersion, hash: Buffer | null) => {
      banRows.set(ban.banId, hash);
      return true;
    }),
    banHashes: vi.fn(async () =>
      bans.flatMap((b) => {
        const hash = banRows.get(b.id);
        return hash
          ? [
              {
                banId: b.id,
                version: b.version ?? 'v1',
                hash,
                meetupIds: b.meetupIds,
              },
            ]
          : [];
      }),
    ),
    memberHashes: vi.fn(async () => new Map(members)),
    putMemberHash: vi.fn(
      async (id: string, photoId: string, hash: Buffer | null) => {
        members.set(id, { photoId, hash });
      },
    ),
    deleteMemberHashes: vi.fn(async (ids: readonly string[]) => {
      ids.forEach((id) => members.delete(id));
      return ids.length;
    }),
    clearHashes: vi.fn(async () => {
      banRows.clear();
      members.clear();
      state.cursor = undefined;
    }),
    clearMemberHashes: vi.fn(async () => {
      members.clear();
      state.cursor = undefined;
    }),
    cursor: vi.fn(async () => state.cursor),
    setCursor: vi.fn(async (id: string) => {
      state.cursor = id;
    }),
  };
  const alerts = fakeAlertDeps();
  const deps = {
    stage: vi.fn(async (): Promise<ReusedPictureStage> => 'on'),
    hashes: vi.fn(async () => repo),
    fetchBytes: vi.fn(
      async (address: string): Promise<Buffer | 'too-large' | null> =>
        photos[address] ?? null,
    ),
    hash: vi.fn(hashPicture),
    report: vi.fn(
      (
        hits: readonly BanHit[],
        stands: (hit: BanHit) => Promise<boolean>,
        signal?: AbortSignal,
      ) => reportBanHits({ ...alerts.deps, stands }, hits, undefined, signal),
    ),
    now: () => state.now,
  } satisfies ReusedPictureDeps;
  return { deps, repo, members, banRows, state, alerts, bans, photos };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runReusedPictureDaily', () => {
  it('finds a resized, re-compressed copy and says only that the picture is the same', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('copy')]: await sharp(picture)
        .resize(90)
        .jpeg({ quality: 60 })
        .toBuffer(),
      [url('other')]: await drawScene(2),
    });
    const result = await runReusedPictureDaily(t.deps, [
      member('2002', 'copy'),
      member('3003', 'other'),
      member('4004', null),
    ]);
    expect(result).toMatchObject({
      bans: 1,
      checked: 2,
      matches: 1,
      posted: 1,
    });
    expect(t.alerts.posted).toHaveLength(1);
    const [entry] = t.alerts.posted;
    expect(entry.title).toBe('Check: looks like the picture on ban record 7');
    expect(entry.description).toContain('Meetup member 2002');
    expect(entry.description).toContain(
      'looks like the same picture as the photo on ban record 7. ' +
        'Please compare them yourself.',
    );
    expect(entry.description).toContain(
      'The bot has taken no action. A person decides.',
    );
    expect(JSON.stringify(entry)).not.toMatch(
      /Sample Person|URGENT|<@|meetupstatic|%/,
    );
  });

  it('leaves out who is on the roster and not in the group, and forgets their picture', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('copy')]: picture,
    });
    const here = member('2002', 'copy');
    const gone = { ...here, status: 'REMOVED' };
    const other = member('3003', null);
    await runReusedPictureDaily(t.deps, [gone, other]);
    expect(t.deps.fetchBytes).not.toHaveBeenCalled();
    expect(t.alerts.posted).toEqual([]);
    await runReusedPictureDaily(t.deps, [here]);
    expect(t.alerts.posted).toHaveLength(1);
    expect(t.members.size).toBe(1);
    await runReusedPictureDaily(t.deps, [gone, other]);
    expect(t.members.size).toBe(0);
  });

  it.each([null, undefined, 'SOMETHING_NEW'])(
    'leaves someone whose status is %j for a later day, and keeps what it knows',
    async (status) => {
      const picture = await drawScene(1);
      const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
        [url('copy')]: picture,
      });
      const here = member('2002', 'copy');
      const unsaid = { ...here, status };
      const other = member('3003', null);
      const first = await runReusedPictureDaily(t.deps, [unsaid, other]);
      expect(first).toMatchObject({ checked: 0, unknown: 1, matches: 0 });
      expect(t.deps.fetchBytes).not.toHaveBeenCalled();
      expect(t.members.size).toBe(0);
      t.alerts.state.postOk = false;
      await runReusedPictureDaily(t.deps, [here, other]);
      t.alerts.state.postOk = true;
      expect(t.members.size).toBe(1);
      await runReusedPictureDaily(t.deps, [unsaid, other]);
      expect(t.alerts.posted).toEqual([]);
      expect(t.members.size).toBe(1);
      await runReusedPictureDaily(t.deps, [here, other]);
      expect(t.alerts.posted).toHaveLength(1);
      expect(t.deps.fetchBytes).toHaveBeenCalledTimes(1);
    },
  );

  it.each([null, 'REMOVED'])(
    'does nothing when everybody is %s, and logs how many are unknown',
    async (status) => {
      const picture = await drawScene(1);
      const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
        [url('copy')]: picture,
      });
      await runReusedPictureDaily(t.deps, [member('2002', 'copy')]);
      const info = vi
        .spyOn(Logger.prototype, 'info')
        .mockReturnValue(undefined);
      try {
        await runReusedPictureDailySafely(t.deps, [
          { ...member('2002', 'copy'), status },
        ]);
        expect(String(info.mock.calls.at(-1)?.[0])).toContain(
          `${status === null ? 1 : 0} of unknown status`,
        );
      } finally {
        info.mockRestore();
      }
      expect(t.members.size).toBe(1);
      expect(t.alerts.posted).toHaveLength(1);
      expect(t.deps.fetchBytes).toHaveBeenCalledTimes(1);
    },
  );

  it('alerts once per person and ban record, however often it runs, and again only after a post that failed', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('copy')]: picture,
    });
    const roster = [member('2002', 'copy')];
    t.alerts.state.postOk = false;
    await runReusedPictureDaily(t.deps, roster);
    expect(t.alerts.posted).toHaveLength(0);
    t.alerts.state.postOk = true;
    for (let day = 0; day < 3; day += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runReusedPictureDaily(t.deps, roster);
    }
    expect(t.alerts.posted).toHaveLength(1);
    // The picture itself was downloaded once.
    expect(t.deps.fetchBytes).toHaveBeenCalledTimes(1);

    // Another ban record with the same picture is another alert.
    t.bans.push({ id: 8, photo: picture, meetupIds: ['5005'] });
    await runReusedPictureDaily(t.deps, roster);
    expect(t.alerts.posted.map((e) => e.title)).toEqual([
      'Check: looks like the picture on ban record 7',
      'Check: looks like the picture on ban record 8',
    ]);
    expect(t.deps.fetchBytes).toHaveBeenCalledTimes(1);
  });

  it('the banned account itself is left to the ban watch', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001', '1002'] }], {
      [url('same')]: picture,
    });
    const result = await runReusedPictureDaily(t.deps, [
      member('1001', 'same'),
      member('1002', 'same'),
    ]);
    expect(result).toMatchObject({ checked: 2, matches: 0 });
    expect(t.deps.report).not.toHaveBeenCalled();
  });

  it('blank pictures never match, on either side', async () => {
    const t = setup(
      [{ id: 7, photo: await drawFlat([200, 0, 0]), meetupIds: ['1001'] }],
      {
        [url('flat')]: await drawFlat([200, 0, 0]),
      },
    );
    const alone = await runReusedPictureDaily(t.deps, [member('2002', 'flat')]);
    // No ban photo to compare with: nobody's picture is downloaded.
    expect(alone).toMatchObject({ bans: 0, checked: 0 });
    expect(t.deps.fetchBytes).not.toHaveBeenCalled();

    t.bans.push({ id: 8, photo: await drawScene(1), meetupIds: ['1008'] });
    const both = await runReusedPictureDaily(t.deps, [member('2002', 'flat')]);
    expect(both).toMatchObject({ bans: 1, checked: 1, plain: 1, matches: 0 });
  });

  it('a picture many members have is counted, not alerted', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('stock')]: picture,
    });
    const roster = Array.from({ length: PICTURE_SHARED_MAX + 1 }, (_, i) =>
      member(String(2000 + i), 'stock'),
    );
    expect(await runReusedPictureDaily(t.deps, roster)).toMatchObject({
      shared: 1,
      matches: 0,
      posted: 0,
    });
    expect(await runReusedPictureDaily(t.deps, roster.slice(1))).toMatchObject({
      shared: 0,
      matches: PICTURE_SHARED_MAX,
      posted: PICTURE_SHARED_MAX,
    });
  });

  it('a broken picture is skipped and counted, and not asked for again until it changes', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('broken')]: Buffer.from('not a picture'),
      [url('copy')]: picture,
    });
    const roster = [member('2001', 'broken'), member('2002', 'copy')];
    expect(await runReusedPictureDaily(t.deps, roster)).toMatchObject({
      checked: 2,
      unreadable: 1,
      matches: 1,
      waiting: 0,
    });
    expect(await runReusedPictureDaily(t.deps, roster)).toMatchObject({
      checked: 0,
    });
    expect(
      await runReusedPictureDaily(t.deps, [member('2001', 'copy'), roster[1]]),
    ).toMatchObject({ checked: 1, matches: 2 });
  });

  it('a failed download or a slow decode is tried again another day', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('slow')]: Buffer.from('slow'),
    });
    t.deps.hash.mockImplementation(async (bytes) => {
      if (bytes.toString() === 'slow') {
        return { ok: false, reason: 'slow' };
      }
      return hashPicture(bytes);
    });
    const roster = [member('2001', 'gone'), member('2002', 'slow')];
    expect(await runReusedPictureDaily(t.deps, roster)).toMatchObject({
      checked: 2,
      failed: 2,
      waiting: 2,
    });
    expect(t.members.size).toBe(0);
    expect(await runReusedPictureDaily(t.deps, roster)).toMatchObject({
      checked: 2,
    });
  });

  it('takes the thumbnail when the standard size is over the byte cap', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }]);
    t.deps.fetchBytes.mockImplementation(async (address) => {
      if (address === url('big-thumb')) {
        return picture;
      }
      return 'too-large';
    });
    expect(
      await runReusedPictureDaily(t.deps, [
        member('2002', 'big'),
        member('2003', 'huge'),
      ]),
    ).toMatchObject({ checked: 2, matches: 1, unreadable: 1 });
  });

  it('never asks for a picture that is not a Meetup member photo', async () => {
    const t = setup([
      { id: 7, photo: await drawScene(1), meetupIds: ['1001'] },
    ]);
    const odd = member('2002', 'x');
    odd.memberPhoto = {
      id: 'default',
      thumbUrl: 'https://secure.meetupstatic.com/images/default.png',
      standardUrl: 'https://photos.example.test/photos/a.jpeg',
    };
    expect(await runReusedPictureDaily(t.deps, [odd])).toMatchObject({
      checked: 0,
      notAllowed: 1,
    });
    expect(t.deps.fetchBytes).not.toHaveBeenCalled();
  });

  it('deletes the hash of a member who left, changed or removed their picture, but not on a failed roster read', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('a')]: await drawScene(5),
    });
    const everyone = ['2001', '2002', '2003', '2004'].map((id) =>
      member(id, 'a'),
    );
    await runReusedPictureDaily(t.deps, everyone);
    expect(t.members.size).toBe(4);

    await runReusedPictureDaily(t.deps, undefined);
    await runReusedPictureDaily(t.deps, []);
    expect(t.members.size).toBe(4);

    // 2002 left, 2003 has no picture now, 2004 has a new one (not loading).
    await runReusedPictureDaily(t.deps, [
      everyone[0],
      member('2003', null),
      member('2004', 'b'),
    ]);
    expect([...t.members.keys()]).toEqual(['2001']);
  });

  it('reaches every member over several days, a capped number a day, failures included', async () => {
    const t = setup([
      { id: 7, photo: await drawScene(1), meetupIds: ['1001'] },
    ]);
    const total = PICTURE_RUN_MAX * 2 + 10;
    const roster = Array.from({ length: total }, (_, i) =>
      member(String(10_000 + i), `p${i}`),
    );
    const asked = new Set<string>();
    // Every download fails, the worst case: nothing is ever stored.
    t.deps.fetchBytes.mockImplementation(async (address) => {
      asked.add(address);
      return null;
    });
    const checked: number[] = [];
    for (let day = 0; day < 3; day += 1) {
      // eslint-disable-next-line no-await-in-loop
      checked.push((await runReusedPictureDaily(t.deps, roster)).checked);
    }
    expect(checked).toEqual([
      PICTURE_RUN_MAX,
      PICTURE_RUN_MAX,
      PICTURE_RUN_MAX,
    ]);
    expect(asked.size).toBe(total);
  });

  it('stops downloading when its time is up, keeps its place and still compares', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('copy')]: picture,
    });
    t.deps.fetchBytes.mockImplementation(async (address) => {
      t.state.now += PICTURE_BUDGET_MS;
      return t.photos[address] ?? null;
    });
    expect(
      await runReusedPictureDaily(t.deps, [
        member('2001', 'copy'),
        member('2002', 'copy'),
      ]),
    ).toMatchObject({ checked: 1, waiting: 1, matches: 1, posted: 1 });
    expect(t.state.cursor).toBe('2001');
  });

  it('downloads and decodes one picture at a time', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }]);
    let busy = 0;
    let most = 0;
    const alone = async <T>(work: () => Promise<T>): Promise<T> => {
      busy += 1;
      most = Math.max(most, busy);
      await Promise.resolve();
      const done = await work();
      busy -= 1;
      return done;
    };
    t.deps.fetchBytes.mockImplementation(() => alone(async () => picture));
    t.deps.hash.mockImplementation((bytes) => alone(() => hashPicture(bytes)));
    await runReusedPictureDaily(
      t.deps,
      ['2001', '2002', '2003'].map((id) => member(id, 'a')),
    );
    expect(most).toBe(1);
  });

  it('a flag that was never On touches nothing', async () => {
    const t = setup([
      { id: 7, photo: await drawScene(1), meetupIds: ['1001'] },
    ]);
    t.deps.stage.mockResolvedValue('never');
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect(t.deps.hashes).not.toHaveBeenCalled();
    expect(t.deps.fetchBytes).not.toHaveBeenCalled();
    expect(t.deps.hash).not.toHaveBeenCalled();
    expect(t.deps.report).not.toHaveBeenCalled();
  });

  it('switched Off after it was On, it empties the hashes and does nothing else, roster or not', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('a')]: picture,
    });
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect([t.members.size, t.banRows.size]).toEqual([1, 1]);
    vi.clearAllMocks();
    t.deps.stage.mockResolvedValue('off');
    await runReusedPictureDaily(t.deps, undefined);
    expect([t.members.size, t.banRows.size]).toEqual([0, 0]);
    expect(t.repo.clearHashes).toHaveBeenCalledTimes(1);
    expect(t.repo.bansToHash).not.toHaveBeenCalled();
    expect(t.deps.fetchBytes).not.toHaveBeenCalled();
    expect(t.deps.report).not.toHaveBeenCalled();
  });

  it('switched Off during a run, it stops within 25 pictures, empties the hashes and posts nothing', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }]);
    let now: ReusedPictureStage = 'on';
    t.deps.stage.mockImplementation(async () => now);
    t.deps.fetchBytes.mockImplementation(async () => {
      now = 'off';
      return picture;
    });
    await runReusedPictureDaily(
      t.deps,
      Array.from({ length: 60 }, (_, i) => member(String(2000 + i), 'a')),
    );
    expect(PICTURE_FLAG_EVERY).toBe(25);
    expect(t.deps.fetchBytes).toHaveBeenCalledTimes(PICTURE_FLAG_EVERY);
    expect([t.members.size, t.banRows.size]).toEqual([0, 0]);
    expect(t.deps.report).not.toHaveBeenCalled();
  });

  it('a ban lifted, or a photo replaced, during the run is not alerted', async () => {
    const picture = await drawScene(1);
    const t = setup([
      { id: 7, photo: picture, meetupIds: ['1001'] },
      { id: 8, photo: picture, meetupIds: ['1002'] },
    ]);
    t.deps.fetchBytes.mockImplementation(async () => {
      t.bans.splice(
        t.bans.findIndex((b) => b.id === 7),
        1,
      );
      return picture;
    });
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect(t.alerts.posted.map((e) => e.title)).toEqual([
      'Check: looks like the picture on ban record 8',
    ]);
  });

  it.each<[string, (bans: FakeBan[]) => void]>([
    ['the ban is lifted', (bans) => bans.pop()],
    [
      'its photo is replaced',
      (bans) => {
        bans[1] = { ...bans[1], version: 'v2' };
      },
    ],
    [
      'the member is added to the ban',
      (bans) => {
        bans[1] = { ...bans[1], meetupIds: ['1002', '2002'] };
      },
    ],
  ])('nor while the alert before it is being sent: %s', async (_, change) => {
    const picture = await drawScene(1);
    const t = setup(
      [
        { id: 7, photo: picture, meetupIds: ['1001'] },
        { id: 8, photo: picture, meetupIds: ['1002'] },
      ],
      { [url('a')]: picture },
    );
    t.alerts.state.postOk = () => {
      change(t.bans);
      return true;
    };
    expect(
      await runReusedPictureDaily(t.deps, [member('2002', 'a')]),
    ).toMatchObject({ matches: 2, posted: 1 });
    expect(t.alerts.posted.map((e) => e.title)).toEqual([
      'Check: looks like the picture on ban record 7',
    ]);
  });

  it('a check before the alert that fails holds it back until a later run', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('a')]: picture,
    });
    t.repo.photoStands.mockRejectedValueOnce(new Error('no connection'));
    const roster = [member('2002', 'a')];
    await runReusedPictureDaily(t.deps, roster);
    expect(t.alerts.posted).toHaveLength(0);
    await runReusedPictureDaily(t.deps, roster);
    expect(t.alerts.posted).toHaveLength(1);
  });

  it('a run that dies on one picture is not stopped by it again: the next one goes on, compares and alerts', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('ok')]: picture,
      [url('deadly')]: Buffer.from('deadly'),
    });
    const roster = [
      member('2001', 'ok'),
      member('2002', 'deadly'),
      member('2003', 'ok'),
    ];
    // The process is gone in the middle of this one: nothing after it runs.
    const deadly = vi.fn();
    t.deps.hash.mockImplementation((bytes) => {
      if (bytes.toString() === 'deadly') {
        deadly();
        return new Promise(() => undefined);
      }
      return hashPicture(bytes);
    });
    runReusedPictureDaily(t.deps, roster).catch(() => undefined);
    await vi.waitFor(() => expect(deadly).toHaveBeenCalledTimes(1));
    expect(t.state.cursor).toBe('2002');
    expect(t.alerts.posted).toHaveLength(0);

    for (let day = 2; day <= 3; day += 1) {
      // eslint-disable-next-line no-await-in-loop
      await runReusedPictureDaily(t.deps, roster);
    }
    expect(deadly).toHaveBeenCalledTimes(1);
    expect(t.alerts.posted).toHaveLength(2);
    // A new picture gets its chance.
    await runReusedPictureDaily(t.deps, [
      roster[0],
      member('2002', 'ok'),
      roster[2],
    ]);
    expect(t.alerts.posted).toHaveLength(3);
  });

  it('a run that ends on an error goes on after that member the next day', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('a')]: picture,
    });
    const roster = ['2001', '2002', '2003'].map((id) => member(id, 'a'));
    t.deps.fetchBytes.mockImplementationOnce(async () => picture);
    t.deps.fetchBytes.mockRejectedValueOnce(new Error('broken'));
    await expect(runReusedPictureDaily(t.deps, roster)).rejects.toThrow(
      'broken',
    );
    expect(t.state.cursor).toBe('2002');
    await runReusedPictureDaily(t.deps, roster);
    expect([...t.members.keys()]).toEqual(['2001', '2003', '2002']);
  });

  it('a ban photo that was too slow to read is tried again another day, a broken one is not', async () => {
    const t = setup([
      { id: 7, photo: Buffer.from('slow'), meetupIds: ['1001'] },
      { id: 8, photo: Buffer.from('broken'), meetupIds: ['1002'] },
    ]);
    t.deps.hash.mockImplementation(async (bytes) => ({
      ok: false,
      reason: bytes.toString() === 'slow' ? 'slow' : 'unreadable',
    }));
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect([...t.banRows]).toEqual([[8, null]]);
    t.deps.hash.mockClear();
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect(t.deps.hash.mock.calls.map(([b]) => b.toString())).toEqual(['slow']);
  });

  it('stops hashing ban photos when its time is up, and goes on with them the next day', async () => {
    const picture = await drawScene(1);
    const t = setup(
      [7, 8, 9].map((id) => ({
        id,
        photo: picture,
        meetupIds: [String(1000 + id)],
      })),
    );
    t.deps.hash.mockImplementation(async (bytes) => {
      t.state.now += PICTURE_BUDGET_MS / 2;
      return hashPicture(bytes);
    });
    await runReusedPictureDaily(t.deps, []);
    expect([...t.banRows.keys()]).toEqual([7, 8]);
    await runReusedPictureDaily(t.deps, []);
    expect([...t.banRows.keys()]).toEqual([7, 8, 9]);
  });

  it('an account added to the ban during the run is not alerted', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }]);
    t.deps.fetchBytes.mockImplementation(async () => {
      t.bans[0] = { ...t.bans[0], meetupIds: ['1001', '2002'] };
      return picture;
    });
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect(t.deps.report).not.toHaveBeenCalled();
  });

  it('with no ban photo left to compare with, the member hashes go too, roster or not', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }], {
      [url('a')]: picture,
    });
    await runReusedPictureDaily(t.deps, [member('2002', 'a')]);
    expect(t.members.size).toBe(1);
    t.bans.pop();
    await runReusedPictureDaily(t.deps, undefined);
    expect(t.members.size).toBe(0);
    expect(t.state.cursor).toBeUndefined();
  });
});

describe('runReusedPictureDailySafely', () => {
  it('never rejects: a missing decoder ends the run', async () => {
    const t = setup([
      { id: 7, photo: await drawScene(1), meetupIds: ['1001'] },
    ]);
    t.deps.hash.mockRejectedValue(new PictureToolMissing());
    await expect(
      runReusedPictureDailySafely(t.deps, [member('2002', 'a')]),
    ).resolves.toBeUndefined();
    expect(t.members.size).toBe(0);
    expect(t.banRows.size).toBe(0);
  });

  it('past its deadline it is cancelled and posts nothing', async () => {
    const picture = await drawScene(1);
    const t = setup([{ id: 7, photo: picture, meetupIds: ['1001'] }]);
    t.deps.hash.mockImplementation(async () => ({
      ok: true,
      hash: Buffer.alloc(PICTURE_HASH_BYTES, 255),
    }));
    let finish: (body: Buffer) => void = () => undefined;
    t.deps.fetchBytes.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    vi.useFakeTimers();
    const run = runReusedPictureDailySafely(t.deps, [member('2002', 'a')]);
    await vi.advanceTimersByTimeAsync(PICTURE_DEADLINE_MS);
    await run;
    finish(picture);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.members.size).toBe(1);
    expect(t.deps.report).not.toHaveBeenCalled();
  });
});

describe('pictureWindow', () => {
  it('goes on after the cursor and round to the start', () => {
    const ids = ['3', '1', '2', '4'];
    expect(pictureWindow(ids, undefined, 2)).toEqual(['1', '2']);
    expect(pictureWindow(ids, '2', 3)).toEqual(['3', '4', '1']);
    expect(pictureWindow(ids, '4', 2)).toEqual(['1', '2']);
    expect(pictureWindow([], '4', 2)).toEqual([]);
  });
});

describe('isMemberPhotoUrl', () => {
  it('is a photo on the Meetup photo host', () => {
    expect(isMemberPhotoUrl(url('a'))).toBe(true);
    expect(isMemberPhotoUrl(null)).toBe(false);
    expect(
      isMemberPhotoUrl('https://user@secure.meetupstatic.com/photos/a.jpeg'),
    ).toBe(false);
  });
});
