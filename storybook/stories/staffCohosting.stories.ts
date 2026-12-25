import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Co-hosting',
  args: { show: 'cohosting', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Part of “Become a host”, which has a switch of its own. */
export const Leadership: Story = {};
/** Leadership only. */
export const Moderator: Story = { args: { who: 'moderator' } };
export const Accepted: Story = { args: { show: 'cohostingaccepted' } };
export const Closed: Story = { args: { show: 'cohostingclosed' } };
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
