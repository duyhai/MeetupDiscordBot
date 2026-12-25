import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageActionRowComponentBuilder,
} from 'discord.js';

/** Answered by MeetupSyncAccountCommands, whichever message the button is on. */
export const LINK_MEETUP_BUTTON_ID = 'sync_meetup_account';

/** The Link Meetup Account button, for any of the bot's messages. */
export function linkMeetupButtonRow(): ActionRowBuilder<MessageActionRowComponentBuilder> {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Link Meetup Account')
      .setEmoji('🔗')
      .setStyle(ButtonStyle.Danger)
      .setCustomId(LINK_MEETUP_BUTTON_ID),
  );
}
