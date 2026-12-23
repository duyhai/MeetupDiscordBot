import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  who: 'host' | 'member' | 'leader' | 'out';
  current: string;
  open: '0' | '1';
  name: string;
}

const meta: Meta<Args> = {
  title: 'Host/Header, account menu and bottom bar',
  args: { who: 'host', current: 'home', open: '0', name: 'Dee Sample' },
  render: (args, { globals }) => realPage('shell', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Host: Story = {};
export const MenuOpen: Story = { args: { open: '1' } };
/** A page that lives in the menu: the menu line and the button are marked. */
export const OnWrapped: Story = { args: { current: 'wrapped', open: '1' } };
export const LongName: Story = {
  args: { name: 'Sample Alexandra-Christopher Nguyen-Tran' },
};
export const Member: Story = { args: { who: 'member', open: '1' } };
export const WithStaffLink: Story = { args: { who: 'leader', open: '1' } };
export const SignedOut: Story = { args: { who: 'out' } };
