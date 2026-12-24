import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Host an event',
  args: {},
  render: (args, { globals }) => realPage('create', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The request form, empty. Sending it shows the note page. */
export const Form: Story = {};
