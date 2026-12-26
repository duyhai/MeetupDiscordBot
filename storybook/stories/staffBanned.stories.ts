import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Banned',
  args: { show: 'bans', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** With Add a ban and each ban’s Manage. */
export const Leadership: Story = {};
/** Reads only. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** One ban, open: where an alert’s link and Manage on the Reference go. */
export const OneBan: Story = { args: { show: 'banlink' } };
export const OneBanAsAModerator: Story = {
  args: { show: 'banlink', who: 'moderator' },
};
export const Lifted: Story = { args: { show: 'banslifted' } };
/** Add a ban, open again after a refusal. */
export const AddRefused: Story = { args: { show: 'banadd' } };
/** Add ban, for someone whose event with a fee is coming up. Nothing is saved yet. */
export const EventWithAFee: Story = { args: { show: 'banstep' } };
/** The same for two events without a fee. */
export const EventsWithoutAFee: Story = { args: { show: 'banstepfree' } };
/** Meetup and our copy both did not answer: Ban now still works. */
export const EventsNotChecked: Story = { args: { show: 'banstepunknown' } };
/** Saved after that step: what is left for people to do. */
export const NextSteps: Story = { args: { show: 'banafter' } };
/** One more account for a ban, whose person has an event coming up. */
export const CheckAnAccountWithEvents: Story = {
  args: { show: 'bancheckevents' },
};
/** One more account for a ban, that is on another ban too. */
export const CheckAnAccount: Story = { args: { show: 'bancheck' } };
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
