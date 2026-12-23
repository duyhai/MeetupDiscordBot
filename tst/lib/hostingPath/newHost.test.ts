import { describe, expect, it, vi } from 'vitest';

import {
  HostedWith,
  hostRecords,
  isNewHost,
  newHostCheck,
  newHostReader,
} from '../../../src/lib/hostingPath/newHost.js';

let nextId = 0;
const event = (
  hostIds: string[],
  over: Partial<HostedWith> = {},
): HostedWith => {
  nextId += 1;
  return {
    eventId: String(nextId),
    title: 'Sample noodle night',
    dateTime: '2026-12-19T03:00:00.000Z',
    hostIds,
    ...over,
  };
};
const together = () => event(['1', '2']);

const NOW = new Date('2026-12-23T12:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3600_000);

const storeOf = (
  events: HostedWith[],
  ready = true,
  listedAt: Date | undefined = hoursAgo(5),
) => ({
  isReady: async () => ready,
  // A run can finish after a short listing: never what dates the record.
  updatedAt: async () => hoursAgo(1),
  lastCompleteListing: async () => listedAt,
  hostedWith: vi.fn(async (_ids: string[]) => events),
});

describe('isNewHost', () => {
  it.each([
    ['no events', [], true],
    ['one co-hosted event', [together()], true],
    ['two co-hosted events', [together(), together()], true],
    ['three co-hosted events', [together(), together(), together()], false],
    ['one event hosted alone', [event(['1'])], false],
    ['one alone after one co-hosted', [together(), event(['1'])], false],
  ])('%s', (_what, counted, expected) => {
    expect(isNewHost('1', counted)).toBe(expected);
  });
});

describe('hostRecords', () => {
  it('gives everyone a record of their own events, in the order read', async () => {
    const newer = event(['2', '1']);
    const older = event(['1', '3']);
    const records = await hostRecords(storeOf([newer, older]), ['1', '2', '9']);
    expect(records.get('1')).toEqual({ newHost: true, hosted: [newer, older] });
    expect(records.get('2')).toEqual({ newHost: true, hosted: [newer] });
    expect(records.get('9')).toEqual({ newHost: true, hosted: [] });
    expect(records.has('3')).toBe(false);
  });

  it.each(['CANCELLED: Dinner', '[Open House] Games'])(
    'leaves out %s, even hosted alone',
    async (title) => {
      const records = await hostRecords(storeOf([event(['1'], { title })]), [
        '1',
      ]);
      expect(records.get('1')).toEqual({ newHost: true, hosted: [] });
    },
  );

  it('rejects before the first full pull, rather than call everyone new', async () => {
    await expect(hostRecords(storeOf([], false), ['1'])).rejects.toThrow(
      'not ready',
    );
  });
});

describe('newHostReader', () => {
  const setup = (over: Partial<Parameters<typeof newHostReader>[0]> = {}) => {
    const store = storeOf([together()]);
    const enabled = vi.fn(async () => true);
    return {
      store,
      enabled,
      read: newHostReader({
        features: { enabled },
        snapshot: async () => store,
        names: async () => new Map([['2', 'Sample Dee']]),
        now: () => NOW.getTime(),
        ...over,
      }),
    };
  };

  it('reads the records and the names', async () => {
    const { read, enabled } = setup();
    const answer = await read(['1']);
    expect(answer?.records.get('1')?.newHost).toBe(true);
    expect(answer?.names.get('2')).toBe('Sample Dee');
    expect(answer?.asOf).toEqual(hoursAgo(5));
    expect(enabled).toHaveBeenCalledWith(
      'hosting-path',
      expect.objectContaining({ leadership: true }),
    );
  });

  it('is undefined with the feature off, and reads nothing', async () => {
    const { read, store } = setup({
      features: { enabled: async () => false },
    });
    expect(await read(['1'])).toBeUndefined();
    expect(store.hostedWith).not.toHaveBeenCalled();
  });

  it('works without the names', async () => {
    const { read } = setup({
      names: async () => {
        throw new Error('names down');
      },
    });
    const answer = await read(['1']);
    expect(answer?.records.get('1')?.newHost).toBe(true);
    expect(answer?.names.size).toBe(0);
  });

  it('rejects when the snapshot fails or never answers', async () => {
    await expect(
      setup({ snapshot: async () => storeOf([], false) }).read(['1']),
    ).rejects.toThrow();
    await expect(
      setup({
        snapshot: () => new Promise(() => undefined),
        deadlineMs: 5,
      }).read(['1']),
    ).rejects.toThrow();
  });

  it.each([
    ['just inside 48 hours', 47, true],
    ['exactly 48 hours old', 48, true],
    ['older than 48 hours', 49, false],
  ])('a snapshot %s', async (_what, hours, readable) => {
    const { read } = setup({
      snapshot: async () => storeOf([together()], true, hoursAgo(hours)),
    });
    if (readable) {
      expect((await read(['1']))?.asOf).toEqual(hoursAgo(hours));
    } else {
      await expect(read(['1'])).rejects.toThrow('too old');
    }
  });

  it('rejects after a short listing, however lately that run finished', async () => {
    await expect(
      setup({
        snapshot: async () => ({
          ...storeOf([together()]),
          lastCompleteListing: async () => undefined,
        }),
      }).read(['1']),
    ).rejects.toThrow('too old');
  });
});

describe('newHostCheck', () => {
  const record = (newHost: boolean) => ({
    records: new Map([['1', { newHost, hosted: [] }]]),
    names: new Map<string, string>(),
    asOf: NOW,
  });

  it('answers new, not-new and off from the reader', async () => {
    expect(await newHostCheck(async () => record(true))('1')).toBe('new');
    expect(await newHostCheck(async () => record(false))('1')).toBe('not-new');
    expect(await newHostCheck(async () => undefined)('1')).toBe('off');
  });

  it('asks about that one member', async () => {
    const read = vi.fn(async (_ids: string[]) => record(true));
    await newHostCheck(read)('1');
    expect(read).toHaveBeenCalledWith(['1']);
  });

  it('rejects when the record cannot be read, never "not new"', async () => {
    await expect(
      newHostCheck(async () => {
        throw new Error('the event snapshot is too old or incomplete');
      })('1'),
    ).rejects.toThrow('too old');
    // No record for them in the answer.
    await expect(newHostCheck(async () => record(true))('2')).rejects.toThrow(
      'no hosting record',
    );
  });
});
