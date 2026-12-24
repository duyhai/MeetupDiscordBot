import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Host profile',
  args: {},
  render: (args, { globals }) => realPage('profile', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The profile the leaderboard links your own row to. */
export const YourOwn: Story = {};
