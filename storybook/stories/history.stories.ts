import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/My hosting',
  args: {},
  render: (args, { globals }) => realPage('history', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** The year's heat map and every past event. */
export const ThisYear: Story = {};
/** After picking one type under the heading. */
export const OneType: Story = { args: { type: 'food' } };
/** With check-in: our button on yesterday's event, Meetup's beside it. */
export const WithCheckIn: Story = { args: { checkin: '1' } };
