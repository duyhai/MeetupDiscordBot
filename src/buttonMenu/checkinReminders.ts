/**
 * The button under the "check-in is open" message: stop these messages, or
 * turn them back on. It only ever changes the choice of the member the
 * message was for, and only while the account that presses is still linked
 * to them. The check-in switch is not asked: a choice made while it is Off
 * is kept.
 *
 * index.ts waits for this without a catch, so nothing here may reject.
 */
import type { ButtonInteraction } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { ButtonComponent, Discord } from 'discordx';
import { Logger } from 'tslog';

import { checkinPathOf } from '../lib/hosts/checkinOpeningTick.js';
import {
  OPEN_CHECKIN,
  REMINDER_BUTTON,
  readReminderButton,
  reminderPayload,
} from '../lib/hosts/checkinReminders.js';
import { PostgresCheckinReminderRepository } from '../lib/repositories/postgresCheckinReminderRepository.js';
import { ApplicationMemberRepository } from '../util/memberRepository.js';
import { dashboardOrigin } from '../web/dashboardDeps.js';

const logger = new Logger({ name: 'checkinReminders' });

export const NOT_SAVED =
  'That did not save, so nothing changed. Please press the button again.';
export const NOT_YOURS =
  'This Discord account is no longer linked to the Meetup account this message was for, so nothing changed. ' +
  'You can choose under Check-in reminders in the menu on our site.';

export interface ReminderPressDeps {
  /** The Discord account linked to a member now. */
  linkedDiscordId: (meetupMemberId: string) => Promise<string | undefined>;
  choose: (meetupMemberId: string, stopped: boolean) => Promise<void>;
  origin: () => string;
}

export const productionReminderPressDeps: ReminderPressDeps = {
  linkedDiscordId: async (id) =>
    (await (await ApplicationMemberRepository()).findByMeetupId(id))
      ?.discordUserId,
  choose: async (id, stopped) =>
    (await PostgresCheckinReminderRepository.instance()).choose(id, stopped),
  origin: () => dashboardOrigin(),
};

/** `step`'s answer; undefined, and one line in the log, when it fails. */
async function attempt<T>(
  what: string,
  step: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await step();
  } catch (error: unknown) {
    // Only the name: a message may carry an id.
    logger.warn(
      `Check-in reminder button, ${what}: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return undefined;
  }
}

/** Never rejects. */
export async function pressReminder(
  deps: ReminderPressDeps,
  interaction: ButtonInteraction,
): Promise<void> {
  // Discord waits 3 seconds for a first answer; the database may take longer.
  // When it does not get one, the choice is saved all the same.
  await attempt('first answer not sent', () => interaction.deferUpdate());
  const press = readReminderButton(interaction.customId);
  if (!press) {
    return;
  }
  const { memberId, eventId, stop } = press;
  const outcome = await attempt('choice not saved', async () => {
    if ((await deps.linkedDiscordId(memberId)) !== interaction.user.id) {
      return 'not theirs' as const;
    }
    await deps.choose(memberId, stop);
    return 'saved' as const;
  });
  if (outcome === 'saved') {
    await attempt('message not changed', () =>
      interaction.editReply(
        reminderPayload(
          {
            content: interaction.message.content,
            button: OPEN_CHECKIN,
            path: checkinPathOf(eventId),
          },
          { memberId, eventId },
          stop,
          deps.origin(),
        ),
      ),
    );
    return;
  }
  await attempt('error not shown', () =>
    interaction.followUp({
      content: outcome === undefined ? NOT_SAVED : NOT_YOURS,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    }),
  );
}

@Discord()
export class CheckinReminderCommands {
  @ButtonComponent({ id: REMINDER_BUTTON })
  async checkinReminderHandler(interaction: ButtonInteraction) {
    await pressReminder(productionReminderPressDeps, interaction);
  }
}
