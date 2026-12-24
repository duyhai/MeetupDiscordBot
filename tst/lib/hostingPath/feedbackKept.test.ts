import { describe, expect, it, vi } from 'vitest';

import { coHostsAmong } from '../../../src/lib/hostingPath/feedbackKept.js';

const event = (hostIds: string[], title = 'Sample noodle night') => ({
  eventId: '900',
  title,
  dateTime: '2025-12-01T03:00:00.000Z',
  hostIds,
});

describe('coHostsAmong', () => {
  it('gives the ones who hosted a counted event with someone else', async () => {
    const hostedWith = vi.fn(async () => [
      event(['1', '9']),
      event(['2']),
      event(['3', '9'], 'CANCELLED: Sample dinner'),
      event(['4', '9'], '[Open House] Sample games'),
    ]);
    const ids = ['1', '2', '3', '4', '5'];
    expect(
      await coHostsAmong({ isReady: async () => true, hostedWith }, ids),
    ).toEqual(['1']);
    expect(hostedWith.mock.calls).toEqual([[ids]]);
  });

  it('rejects before the first full pull, when an empty list means nothing', async () => {
    await expect(
      coHostsAmong({ isReady: async () => false, hostedWith: async () => [] }, [
        '1',
      ]),
    ).rejects.toThrow('not ready');
  });
});
