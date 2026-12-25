import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Host promotion profile',
  args: { show: 'promotionhost', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Leadership: Story = {};
/** Promoting is for leadership. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** Someone who has never hosted. */
export const Gone: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
