import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Event request',
  args: { id: '31' },
  render: (args, { globals }) => realPage('eventrequest', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Waiting: Story = {};
export const Published: Story = { args: { id: '30' } };
