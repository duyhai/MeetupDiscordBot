import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Previews/Not in the previews',
  args: {},
  render: (args, { globals }) => realPage('note', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Where a link with no preview lands, and every form. */
export const Note: Story = {};
