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
/** One more account for a ban, that is on another ban too. */
export const CheckAnAccount: Story = { args: { show: 'bancheck' } };
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
