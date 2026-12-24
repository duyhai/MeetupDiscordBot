import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Calendar',
  args: { view: 'tiles' },
  render: (args, { globals }) => realPage('calendar', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** December, as picture tiles. */
export const Tiles: Story = {};
/** The same month as a list. */
export const List: Story = { args: { view: 'list' } };
