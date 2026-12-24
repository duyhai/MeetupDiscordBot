import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  view: 'month' | 'all';
  hosts: 'short' | 'all';
}

const meta: Meta<Args> = {
  title: 'Host/Leaderboard',
  args: { view: 'all', hosts: 'short' },
  render: (args, { globals }) => realPage('leaderboard', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** What the Leaderboard tab opens: this month. */
export const ThisMonth: Story = { args: { view: 'month' } };
/** The hall of fame: the top of the list, then the rows around you. */
export const ShortList: Story = {};
/** The hall of fame with every host. */
export const AllHosts: Story = { args: { hosts: 'all' } };
