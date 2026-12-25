import {
  AttachmentBuilder,
  Client,
  EmbedBuilder,
  TextChannel,
} from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LogEntry,
  LogPicture,
  logAlert,
} from '../../../src/lib/helpers/discordLogger.js';

interface Sent {
  embeds: EmbedBuilder[];
  files?: AttachmentBuilder[];
  nonce?: string;
  enforceNonce?: boolean;
}

function channelThat(send: (payload: Sent) => Promise<unknown>) {
  const channel = Object.create(TextChannel.prototype) as TextChannel;
  const sent = vi.fn(send);
  Object.assign(channel, { send: sent });
  const client = {
    channels: { fetch: async () => channel },
  } as unknown as Client;
  return {
    client,
    payloads: () => sent.mock.calls.map(([payload]) => payload),
  };
}

const answer = (status: number, name = 'DiscordAPIError') =>
  Object.assign(new Error('no'), { name, status });

const ENTRY: LogEntry = { title: 'Check', description: 'One line' };
const picture = (over: Partial<LogPicture> = {}): LogPicture => ({
  jpeg: Buffer.from('jpeg'),
  alt: 'Left and right.',
  ...over,
});

afterEach(() => vi.useRealTimers());

describe('logAlert with pictures', () => {
  it('without any, sends exactly what it sent before', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { client, payloads } = channelThat(async () => undefined);
    await logAlert(client, ENTRY);
    await logAlert(client, ENTRY, { pictures: [] });
    expect(JSON.parse(JSON.stringify(payloads()[0]))).toEqual({
      embeds: [
        {
          title: 'Check',
          color: expect.any(Number) as number,
          timestamp: '1970-01-01T00:16:40.000Z',
          description: 'One line',
        },
      ],
      allowedMentions: { parse: [] },
    });
    expect(Object.keys(payloads()[0])).toEqual(['embeds', 'allowedMentions']);
    expect(JSON.stringify(payloads()[1])).toBe(JSON.stringify(payloads()[0]));
  });

  it('puts the first under the text and each other in an embed of its own, in one message', async () => {
    const { client, payloads } = channelThat(async () => undefined);
    const pictures = [picture({ note: '**1** Sample' }), picture(), picture()];
    expect(await logAlert(client, ENTRY, { pictures })).toBe(true);
    expect(payloads()).toHaveLength(1);
    const [{ embeds, files, nonce, enforceNonce }] = payloads();
    expect(embeds.map((e) => e.data.title)).toEqual([
      'Check',
      undefined,
      undefined,
    ]);
    expect(embeds.map((e) => e.data.image?.url)).toEqual([
      'attachment://photos-1.jpg',
      'attachment://photos-2.jpg',
      'attachment://photos-3.jpg',
    ]);
    expect(embeds[0].data.fields).toEqual([
      { name: 'In this picture', value: '**1** Sample' },
    ]);
    expect(files.map((f) => [f.name, f.description])).toEqual([
      ['photos-1.jpg', 'Left and right.'],
      ['photos-2.jpg', 'Left and right.'],
      ['photos-3.jpg', 'Left and right.'],
    ]);
    // Discord takes at most 25 characters.
    expect(nonce).toMatch(/^[0-9a-f]{24}$/);
    expect(enforceNonce).toBe(true);
    expect(payloads()[0]).toMatchObject({ allowedMentions: { parse: [] } });
  });

  it.each([400, 403, 413])(
    'a clear no (%i) sends the text once more, without the picture',
    async (status) => {
      const { client, payloads } = channelThat(async ({ files }) => {
        if (files) throw answer(status);
      });
      const without = { ...ENTRY, description: 'No numbers' };
      expect(
        await logAlert(client, ENTRY, { pictures: [picture()], without }),
      ).toBe(true);
      const [first, second, ...more] = payloads();
      expect(more).toEqual([]);
      expect(second).not.toHaveProperty('files');
      expect(second.embeds[0].data.description).toBe('No numbers');
      expect(second.embeds[0].data.image).toBeUndefined();
      // The same number: should the first have landed after all, no second.
      expect(second.nonce).toBe(first.nonce);
    },
  );

  it.each([
    ['a 500', answer(500, 'HTTPError')],
    ['a 503', answer(503, 'HTTPError')],
    ['a 408', answer(408)],
    ['a timeout', new DOMException('This operation was aborted', 'AbortError')],
    [
      'a lost connection',
      Object.assign(new Error('x'), { code: 'ECONNRESET' }),
    ],
  ])(
    'after %s nobody knows, so nothing is sent again',
    async (_what, error) => {
      const { client, payloads } = channelThat(async () => {
        throw error;
      });
      expect(await logAlert(client, ENTRY, { pictures: [picture()] })).toBe(
        false,
      );
      expect(payloads()).toHaveLength(1);
    },
  );

  it('a refused text is not landed, and is not tried a third time', async () => {
    const { client, payloads } = channelThat(async () => {
      throw answer(403);
    });
    expect(await logAlert(client, ENTRY, { pictures: [picture()] })).toBe(
      false,
    );
    expect(payloads()).toHaveLength(2);
  });

  it('a picture that cannot be added to the message leaves the text', async () => {
    const { client, payloads } = channelThat(async () => undefined);
    // Over Discord's 1024 characters: the message cannot be made.
    const pictures = [picture({ note: 'x'.repeat(1025) })];
    expect(await logAlert(client, ENTRY, { pictures })).toBe(true);
    expect(payloads()).toHaveLength(1);
    expect(payloads()[0]).not.toHaveProperty('files');
  });
});
