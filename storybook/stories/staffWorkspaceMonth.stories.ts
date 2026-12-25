import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/No-show workspace month',
  args: { show: 'workspacemonth', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** A month at work: to do, on hold and done. */
export const Leadership: Story = {};
/** A suspension is for leadership to record. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** The report is there and nobody is on it. */
export const Empty: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
