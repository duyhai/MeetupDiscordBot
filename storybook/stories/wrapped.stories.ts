import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Wrapped',
  args: {},
  render: (args, { globals }) => realPage('wrapped', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** A made-up year. */
export const ThisYear: Story = {};
