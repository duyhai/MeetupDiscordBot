import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/How to host',
  args: { who: 'volunteer', attended: '5', passed: '0' },
  render: (args, { globals }) => realPage('guide', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const Guide: Story = {};
