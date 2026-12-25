import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Photo checks',
  args: { show: 'photochecks', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Where a leader starts, and the saves made before. */
export const Leadership: Story = {};
/** Leadership only. */
export const Moderator: Story = { args: { who: 'moderator' } };
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
