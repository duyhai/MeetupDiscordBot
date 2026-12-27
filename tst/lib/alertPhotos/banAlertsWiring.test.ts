import { Client } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import {
  BanHit,
  productionBanAlertDeps,
} from '../../../src/lib/bans/watch/alert.js';
import { plenty } from './helpers.js';

const made = vi.hoisted(() => ({
  banAlertPicture: vi.fn(async () => undefined),
  defaultBanPhotoDeps: vi.fn(() => 'deps'),
}));
vi.mock('../../../src/lib/alertPhotos/banPhotos.js', () => made);

const logAlert = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../src/lib/helpers/discordLogger.js', () => ({ logAlert }));

const client = {} as Client;

describe('the production wiring of a ban alert', () => {
  it('asks for the photos of the ids on the hit, and passes no name', async () => {
    const hit: BanHit = {
      source: 'link',
      match: { banId: 7, reason: 'meetup-id' },
      subject: {
        meetupId: '1001',
        discordId: '111111111111111111',
        name: 'Sample Person',
      },
    };
    await productionBanAlertDeps(client).picture?.(hit, ['url'], plenty);
    expect(made.banAlertPicture).toHaveBeenCalledWith(
      'deps',
      7,
      { meetupId: '1001', discordId: '111111111111111111' },
      ['url'],
      plenty,
    );
  });

  it('posts through logAlert, with a third argument only for a picture', async () => {
    const { post } = productionBanAlertDeps(client);
    const entry = { title: 'x' };
    const picture = { jpeg: Buffer.from('x'), alt: 'x' };
    await post(entry);
    await post(entry, picture);
    expect(logAlert.mock.calls).toEqual([
      [client, entry],
      [client, entry, { pictures: [picture] }],
    ]);
  });
});
