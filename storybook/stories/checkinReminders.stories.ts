import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Check-in reminders',
  args: { reminders: 'on' },
  render: (args, { globals }) => realPage('reminders', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The "check-in is open" message comes on Discord. */
export const On: Story = {};
/** After stopping it, here or with the button in Discord. */
export const Off: Story = { args: { reminders: 'off' } };
/** Right after pressing Stop. */
export const JustStopped: Story = {
  args: { reminders: 'off', saved: 'stopped' },
};
/** Right after turning them back on. */
export const JustTurnedOn: Story = { args: { saved: 'on' } };
/** The save failed: the state stays as it was. */
export const NotSaved: Story = {
  args: { reminders: 'off', saved: 'error', choice: 'on' },
};
/** Signed in with Meetup, with no Discord account to send it to. */
export const NotLinked: Story = { args: { reminders: 'unlinked' } };
/** The same page for someone hosting for the first time. */
export const FirstTimeHost: Story = { args: { who: 'volunteer' } };
