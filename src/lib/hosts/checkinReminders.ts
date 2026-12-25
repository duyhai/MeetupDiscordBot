/**
 * The words and the buttons under the "check-in is open" message: a host can
 * stop these messages with one press, and turn them back on with the next.
 * Who may press, and what is saved, is in src/buttonMenu/checkinReminders.ts.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';

import { REMINDERS_ON, STOP_REMINDERS } from '../checkin/reminderWords.js';
import type { OpeningMessage } from './checkinOpeningTick.js';

/** Whose message it is, and about which event. */
export interface ReminderOf {
  memberId: string;
  eventId: string;
}

export interface ReminderPress extends ReminderOf {
  /** True for "stop", false for "turn back on". */
  stop: boolean;
}

/** `checkin-reminders:<stop|on>:<Meetup member id>:<event id>` */
export const REMINDER_BUTTON =
  /^checkin-reminders:(stop|on):([0-9]{1,20}):([0-9]{1,20})$/;

export const reminderButtonId = ({ stop, memberId, eventId }: ReminderPress) =>
  `checkin-reminders:${stop ? 'stop' : 'on'}:${memberId}:${eventId}`;

export function readReminderButton(id: string): ReminderPress | undefined {
  const found = REMINDER_BUTTON.exec(id);
  return found
    ? { stop: found[1] === 'stop', memberId: found[2], eventId: found[3] }
    : undefined;
}

/** A title cannot fake this: safeTitle keeps ** and new lines out of it. */
const STOPPED_HEAD = '\n\n**You stopped these reminders.**';
const STOPPED =
  `${STOPPED_HEAD} Check-in still shows on Home, and messages about your host and co-host requests keep coming.\n` +
  'To turn them back on, press the button below, or open Check-in reminders in the menu on our site.';

/** The first words of the message, with or without the "you stopped" part. */
export const reminderContent = (content: string, stopped: boolean) =>
  `${content.split(STOPPED_HEAD)[0]}${stopped ? STOPPED : ''}`;

export const OPEN_CHECKIN = 'Open check-in';

/**
 * The message as Discord is given it, first or after a press: the link, and
 * under it the one button that changes what is so now. It pings nobody.
 */
export function reminderPayload(
  message: OpeningMessage,
  whose: ReminderOf,
  stopped: boolean,
  origin: string,
) {
  const row = (button: ButtonBuilder) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(button);
  return {
    content: reminderContent(message.content, stopped),
    components: [
      row(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setLabel(message.button)
          .setURL(`${origin}${message.path}`),
      ),
      row(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Secondary)
          .setLabel(stopped ? REMINDERS_ON : STOP_REMINDERS)
          .setCustomId(reminderButtonId({ ...whose, stop: !stopped })),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}
