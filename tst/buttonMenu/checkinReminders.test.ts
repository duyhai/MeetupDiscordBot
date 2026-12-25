/** The button under the "check-in is open" message: stop, and turn back on. */
import type { ButtonInteraction } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { MetadataStorage } from 'discordx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CheckinReminderCommands,
  NOT_SAVED,
  NOT_YOURS,
  pressReminder,
} from '../../src/buttonMenu/checkinReminders.js';
import Commands from '../../src/buttonMenu/index.js';
import { openingWords } from '../../src/lib/hosts/checkinOpeningTick.js';
import {
  readReminderButton,
  reminderButtonId,
  reminderPayload,
} from '../../src/lib/hosts/checkinReminders.js';
import { PostgresCheckinReminderRepository } from '../../src/lib/repositories/postgresCheckinReminderRepository.js';
import { InMemoryMemberRepository } from '../../src/lib/repositories/inMemoryMemberRepository.js';
import { HOST_ID, sampleEvent } from '../web/host/checkinFakes.js';

afterEach(() => vi.restoreAllMocks());

const FIRST = openingWords(sampleEvent());
const ORIGIN = 'https://site.example';
const WHOSE = { memberId: HOST_ID, eventId: '900' };
const STOPPED = `${FIRST.content}

**You stopped these reminders.** Check-in still shows on Home, and messages about your host and co-host requests keep coming.
To turn them back on, press the button below, or open Check-in reminders in the menu on our site.`;

interface Shown {
  content: string;
  allowedMentions: unknown;
  components: {
    components: { label: string; url?: string; custom_id?: string }[];
  }[];
}
const shown = (payload: unknown) =>
  JSON.parse(JSON.stringify(payload)) as Shown;
const labels = (payload: Shown) =>
  payload.components.map((row) => row.components.map((b) => b.label));

function press(stop: boolean, content = FIRST.content, by = 'd4242') {
  const customId = reminderButtonId({ ...WHOSE, stop });
  const message = { content, edit: vi.fn() };
  const interaction = {
    customId,
    user: { id: by },
    message,
    deferUpdate: vi.fn(async () => undefined),
    editReply: vi.fn(async (_payload: unknown) => undefined),
    followUp: vi.fn(async (_payload: unknown) => undefined),
  };
  const deps = {
    linkedDiscordId: vi.fn(
      async (_id: string): Promise<string | undefined> => 'd4242',
    ),
    choose: vi.fn(async (_id: string, _stopped: boolean) => undefined),
    origin: () => ORIGIN,
  };
  return {
    interaction,
    deps,
    run: () => pressReminder(deps, interaction as unknown as ButtonInteraction),
  };
}

describe('pressing Stop these reminders', () => {
  it('saves it, and the same message says so and offers the way back', async () => {
    const p = press(true);
    await p.run();
    expect(p.deps.choose.mock.calls).toEqual([[HOST_ID, true]]);
    const [[payload]] = p.interaction.editReply.mock.calls;
    const now = shown(payload);
    expect(now.content).toBe(STOPPED);
    expect(labels(now)).toEqual([
      ['Open check-in'],
      ['Turn reminders back on'],
    ]);
    expect(now.components[0].components[0].url).toBe(
      `${ORIGIN}/host/events/900/checkin`,
    );
    expect(now.allowedMentions).toEqual({ parse: [] });
    // Through the interaction, never the message itself.
    expect(p.interaction.message.edit).not.toHaveBeenCalled();
    expect(p.interaction.followUp).not.toHaveBeenCalled();
  });

  it('answers Discord before it touches the database', async () => {
    const p = press(true);
    await p.run();
    const [answered] = p.interaction.deferUpdate.mock.invocationCallOrder;
    expect(answered).toBeLessThan(
      p.deps.linkedDiscordId.mock.invocationCallOrder[0],
    );
  });

  it('turning them back on brings the first message back, word for word', async () => {
    const p = press(false, STOPPED);
    await p.run();
    expect(p.deps.choose.mock.calls).toEqual([[HOST_ID, false]]);
    const [[payload]] = p.interaction.editReply.mock.calls;
    expect(shown(payload)).toEqual(
      shown(reminderPayload(FIRST, WHOSE, false, ORIGIN)),
    );
    expect(shown(payload).content).toBe(FIRST.content);
  });

  it('pressed twice, or on a message that says so already: the words are there once', async () => {
    const p = press(true, STOPPED);
    await p.run();
    const [[payload]] = p.interaction.editReply.mock.calls;
    expect(shown(payload).content).toBe(STOPPED);
  });
});

describe('who may press it', () => {
  it.each([
    ['now linked to someone else', async () => 'd9'],
    ['not linked any more', async () => undefined],
  ])('an account %s changes nothing', async (_what, linked) => {
    const p = press(true);
    p.deps.linkedDiscordId.mockImplementation(linked);
    await p.run();
    expect(p.deps.linkedDiscordId).toHaveBeenCalledWith(HOST_ID);
    expect(p.deps.choose).not.toHaveBeenCalled();
    expect(p.interaction.editReply).not.toHaveBeenCalled();
    expect(p.interaction.followUp).toHaveBeenCalledWith({
      content: NOT_YOURS,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  });
});

describe('when something fails, it is caught', () => {
  const down = async () => Promise.reject(new Error('down'));

  it('not saved: it says so, and the message stays as it was', async () => {
    for (const what of ['choose', 'linkedDiscordId'] as const) {
      const p = press(true);
      p.deps[what].mockImplementation(down);
      // eslint-disable-next-line no-await-in-loop -- one case after another
      await p.run();
      expect(p.interaction.editReply).not.toHaveBeenCalled();
      expect(p.interaction.followUp.mock.calls[0][0]).toMatchObject({
        content: NOT_SAVED,
      });
    }
  });

  it('a failed first answer still saves the choice', async () => {
    const p = press(true);
    p.interaction.deferUpdate.mockImplementation(down);
    p.interaction.editReply.mockImplementation(down);
    await expect(p.run()).resolves.toBeUndefined();
    expect(p.deps.choose).toHaveBeenCalledWith(HOST_ID, true);
    // Saved: it must not claim that nothing changed.
    expect(p.interaction.followUp).not.toHaveBeenCalled();
  });

  it('a failed error reply is only logged', async () => {
    const p = press(true);
    p.deps.choose.mockImplementation(down);
    p.interaction.followUp.mockImplementation(down);
    await expect(p.run()).resolves.toBeUndefined();
  });
});

describe('the button as Discord sends it back', () => {
  it('is read only in its own form', () => {
    expect(readReminderButton('checkin-reminders:stop:4242:900')).toEqual({
      stop: true,
      memberId: '4242',
      eventId: '900',
    });
    for (const id of [
      'checkin-reminders:stop:4242',
      'checkin-reminders:pause:4242:900',
      'checkin-reminders:on:4242:900/../x',
      'message_mods',
    ]) {
      expect(readReminderButton(id)).toBeUndefined();
    }
  });

  it('reaches the handler, on the real link and the real table', async () => {
    expect(Commands).toContain(CheckinReminderCommands);
    await MetadataStorage.instance.build();
    const mine = MetadataStorage.instance.buttonComponents.filter((button) =>
      button.isId('checkin-reminders:on:4242:900'),
    );
    expect(mine).toHaveLength(1);
    // Without DATABASE_URL, as in these tests, the links are kept in memory.
    vi.spyOn(InMemoryMemberRepository, 'instance').mockReturnValue({
      findByMeetupId: async () => ({ discordUserId: 'd4242' }),
    } as never);
    const choose = vi.fn(async () => undefined);
    vi.spyOn(PostgresCheckinReminderRepository, 'instance').mockResolvedValue({
      choose,
    } as never);
    const p = press(false, STOPPED);
    await new CheckinReminderCommands().checkinReminderHandler(
      p.interaction as unknown as ButtonInteraction,
    );
    expect(choose).toHaveBeenCalledWith(HOST_ID, false);
    expect(p.interaction.editReply).toHaveBeenCalledTimes(1);
  });
});
