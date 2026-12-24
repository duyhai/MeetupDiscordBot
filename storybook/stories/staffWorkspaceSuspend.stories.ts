import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Staff/No-show suspension',
  args: { show: 'suspend', who: 'leadership', data: 'usual' },
  render: (args, { globals }) => realPage('staff', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Recording a suspension from a card, on another date. */
export const Leadership: Story = {};
/** Leadership only. */
export const Moderator: Story = { args: { who: 'moderator' } };
/** The card is not there any more. */
export const Gone: Story = { args: { data: 'empty' } };
/** The page when its data cannot be read. */
export const NotAnswering: Story = { args: { data: 'down' } };
