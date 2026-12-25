import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Settings',
  args: { show: 'settings', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Leadership: Story = {};
/** Nothing has run yet. */
export const Empty: Story = { args: { data: 'empty' } };
/** The Meetup login is failing and the jobs cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
