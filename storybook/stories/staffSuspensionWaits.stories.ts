import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Suspension that waits for an answer',
  args: { show: 'workspacewaits', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Our site and Meetup differ: one question on a card, and two on another. */
export const Leadership: Story = {};
/** The same cards: a moderator reads who answers. */
export const Moderator: Story = { args: { who: 'moderator' } };
