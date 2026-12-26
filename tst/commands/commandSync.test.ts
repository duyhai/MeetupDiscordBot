import { Collection } from 'discord.js';
import { Client, MetadataStorage } from 'discordx';
import { describe, expect, it, vi } from 'vitest';

import '../../src/commands/index.js';

// What src/index.ts does at start (client.initApplicationCommands with
// botGuilds), against a server that still lists a command we removed.
describe('the command list sent to Discord at start', () => {
  it('leaves out a command that is no longer in the code, so Discord deletes it', async () => {
    await MetadataStorage.instance.build();
    const guildId = '1';
    const set = vi.fn((_list: { name: string }[]) => Promise.resolve());
    const onDiscord = new Collection([
      ['70', { name: 'meetup_run_noshow_report', type: 1, guildId }],
    ]);
    const client = new Client({
      intents: [],
      silent: true,
      botGuilds: [(bot) => bot.guilds.cache.map((guild) => guild.id)],
    });
    client.guilds.cache.set(guildId, {
      id: guildId,
      commands: { fetch: () => Promise.resolve(onDiscord), set },
    } as never);
    client.application = {
      commands: { fetch: () => Promise.resolve(new Collection()) },
    } as never;

    await client.initApplicationCommands();

    // `set` is Discord's bulk overwrite: what is not in the list is deleted.
    expect(set).toHaveBeenCalledTimes(1);
    const names = set.mock.calls[0][0].map(({ name }) => name);
    expect(names).not.toContain('meetup_run_noshow_report');
    // The other no-show and suspension commands stay.
    expect(names).toEqual(
      expect.arrayContaining([
        'meetup_get_noshow_event_stats',
        'meetup_list_suspensions',
        'meetup_record_suspension',
        'meetup_void_suspension',
      ]),
    );
  });
});
