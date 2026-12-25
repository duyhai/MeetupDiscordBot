import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Suspensions',
  args: { show: 'suspensions', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Leadership: Story = {};
/** Reads and comments; no adding or changing. */
export const Moderator: Story = { args: { who: 'moderator' } };
export const Past: Story = { args: { show: 'suspensionspast' } };
export const Voided: Story = { args: { show: 'suspensionsvoided' } };
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
