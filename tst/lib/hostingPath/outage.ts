import { type Client, TextChannel } from 'discord.js';
import { vi } from 'vitest';

import type { AnnounceSchedulerOptions } from '../../../src/lib/hosts/announceTick.js';
import { LEASE_WAIT_MS } from '../../../src/lib/hostingPath/tickCache.js';

/**
 * Starts a scheduler on fake timers, with a stand-in alerts channel. `ticks`
 * fires its interval and lets each tick's wait for Redis run out. The test
 * goes back to real timers itself.
 */
export async function startOnFakeTime(
  start: (client: Client, options: AnnounceSchedulerOptions) => void,
) {
  vi.useFakeTimers();
  const alerts: (string | undefined)[] = [];
  const channel: unknown = Object.assign(
    Object.create(TextChannel.prototype) as object,
    {
      send: async ({ embeds }: { embeds: { data: { title?: string } }[] }) => {
        alerts.push(embeds[0].data.title);
      },
    },
  );
  const client = { channels: { fetch: async () => channel } };
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  let again: () => void = () => undefined;
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  start(client as unknown as Client, {
    env: { DATABASE_URL: 'postgres://x' },
    log,
    setIntervalFn: ((fn: () => void) => {
      again = fn;
    }) as never,
  });
  await wait(LEASE_WAIT_MS);
  return {
    alerts,
    log,
    wait,
    ticks: async (count: number) => {
      for (let i = 0; i < count; i += 1) {
        again();
        // eslint-disable-next-line no-await-in-loop -- one tick after another
        await wait(LEASE_WAIT_MS);
      }
    },
  };
}
