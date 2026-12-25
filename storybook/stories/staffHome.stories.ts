import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Home',
  args: { show: 'home', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Leadership: Story = {};
/** No list of what needs a leader. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** Nothing has been built or asked yet. */
export const Empty: Story = { args: { data: 'empty' } };
/** Each card says for itself that it cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
