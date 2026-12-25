import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Meetup organizer login',
  args: { show: 'organizerlogin', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Leadership: Story = {};
export const NothingStored: Story = { args: { data: 'empty' } };
/** Meetup turned the stored login down. */
export const Failing: Story = { args: { data: 'down' } };
