import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Co-host events',
  args: { who: 'volunteer' },
  render: (args, { globals }) => realPage('cohost', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Someone who has not hosted, looking for an event to help with. */
export const AsAMember: Story = {};
export const AsAHost: Story = { args: { who: 'host' } };
