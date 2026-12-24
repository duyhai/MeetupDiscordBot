import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/Check a suspension',
  args: { show: 'suspensioncheck', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The step between typing a suspension and recording it. */
export const Ready: Story = {};
/** The days are taken by another suspension. */
export const AlreadySuspended: Story = { args: { show: 'suspensionclash' } };
