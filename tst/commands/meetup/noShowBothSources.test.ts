import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MeetupGetEventStatsCommands } from '../../../src/commands/meetup/getEventStats.js';
import { openNoShowSiteFacts } from '../../../src/lib/noShows/facts.js';
import { NoShowWorld, sampleEvent } from '../../fixtures/meetup/noShowWorld.js';
import { fakeSiteFacts } from '../../fixtures/meetup/siteFacts.js';
import { GoldenEvent, fakeInteraction } from './goldenHarness.js';

// The event stats commands with our own marks merged in. With the switch off
// they are held by their golden tests.

const state = vi.hoisted(() => ({
  events: [] as unknown[],
  client: undefined,
}));

vi.mock('../../../src/util/discord.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/discord.js')>()),
  discordCommandWrapper: (_i: unknown, fn: () => Promise<void>) => fn(),
  requireModOrOrganizer: async () => undefined,
  logModerationAction: async () => undefined,
  withDiscordFileAttachment: async (
    fileName: string,
    data: string,
    handler: (args: unknown) => Promise<void>,
  ) => {
    state.events.push({ kind: 'attachment', fileName, data: String(data) });
    await handler({ files: [] });
  },
}));
vi.mock('../../../src/util/meetup.js', () => ({
  withMeetupClient: (_i: unknown, fn: (client: unknown) => Promise<void>) =>
    fn(state.client),
}));
vi.mock('../../../src/lib/noShows/facts.js', () => ({
  openNoShowSiteFacts: vi.fn(),
}));

const A = '9005';
const B = '9019';
let world: NoShowWorld;

beforeEach(() => {
  state.events.length = 0;
  world = new NoShowWorld()
    .event(sampleEvent(A, '2026-09-05T19:00:00-07:00'), {
      '1001': 'NO_SHOW',
      '1002': 'YES',
    })
    .event(sampleEvent(B, '2026-09-19T19:00:00-07:00'), { '1002': 'YES' });
  state.client = world.client();
});

const recorder = { events: state.events as GoldenEvent[] };
const attached = () =>
  (state.events as GoldenEvent[])
    .flatMap((e) => {
      return e.kind === 'attachment' ? [e.data] : [];
    })
    .join('\n');

const stats = () =>
  new MeetupGetEventStatsCommands().meetupGetNoShowEventStatsHandler(
    2026,
    9,
    undefined,
    undefined,
    fakeInteraction(recorder as never),
  );
const ours = (marks: Parameters<typeof fakeSiteFacts>[0]['marks']) =>
  vi.mocked(openNoShowSiteFacts).mockResolvedValue(fakeSiteFacts({ marks }));

describe('/meetup_get_noshow_event_stats with both places', () => {
  it('counts each once, and says what differs', async () => {
    ours([
      [A, '1001', 'no-show'],
      [B, '1002', 'no-show'],
    ]);
    await stats();
    expect(attached()).toContain('**Total: 2**');
    expect(attached()).not.toContain('differ');

    state.events.length = 0;
    ours([[A, '1001', 'here']]);
    await stats();
    expect(attached()).toContain('**Total: 1**');
    expect(attached()).toContain('1 mark differs between our site and Meetup');
  });

  it('fails when our side cannot be read', async () => {
    vi.mocked(openNoShowSiteFacts).mockRejectedValue(new Error('no database'));
    await expect(stats()).rejects.toThrow('no database');
    expect(world.calls).toEqual([]);
  });
});

describe('/meetup_get_host_event_stats with both places', () => {
  const hostStats = async () => {
    state.events.length = 0;
    await new MeetupGetEventStatsCommands().meetupGetHostEventStatsHandler(
      2026,
      9,
      undefined,
      undefined,
      fakeInteraction(recorder as never),
    );
    return attached();
  };

  it('counts RSVPs without a no-show only our site has', async () => {
    vi.mocked(openNoShowSiteFacts).mockResolvedValue(undefined);
    const off = await hostStats();
    ours([[B, '1002', 'no-show']]);
    const on = await hostStats();
    expect(off.match(/\(1\/10\)/g)).toHaveLength(2);
    expect(on.match(/\(1\/10\)/g)).toHaveLength(1);
    expect(on.match(/\(0\/10\)/g)).toHaveLength(1);

    // Unreadable: Meetup's counts, not an error.
    vi.mocked(openNoShowSiteFacts).mockRejectedValue(new Error('no database'));
    expect(await hostStats()).toBe(off);
  });
});
