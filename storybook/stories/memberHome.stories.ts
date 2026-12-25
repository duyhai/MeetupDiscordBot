import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Home as a member',
  args: {},
  render: (args, { globals }) => realPage('member', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Home for someone who has not hosted yet. */
export const Member: Story = {};
/** The same, with a first event of their own coming up. */
export const FirstEvent: Story = { args: { checkin: '1' } };
