import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  hosts: 'short' | 'all';
}

const meta: Meta<Args> = {
  title: 'Host/Leaderboard',
  render: (args, { globals }) =>
    realPage('leaderboard', { hosts: args.hosts }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The top of the list, then the rows around you. */
export const ShortList: Story = { args: { hosts: 'short' } };
/** Every host. */
export const AllHosts: Story = { args: { hosts: 'all' } };
