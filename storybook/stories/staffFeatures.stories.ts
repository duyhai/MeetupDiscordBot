import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Features',
  args: { show: 'features', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The stages here are made up. */
export const Leadership: Story = {};
/** Reads only. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** Everything off. */
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
