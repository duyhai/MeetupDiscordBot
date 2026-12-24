import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  case: 'busy' | 'calm' | 'none' | 'long';
}

const meta: Meta<Args> = {
  title: 'Host/Home',
  render: (args, { globals }) => realPage('home', { case: args.case }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Three events, the last with no picture; two people waiting for an answer. */
export const Busy: Story = { args: { case: 'busy' } };
/** Two events, nothing waiting. */
export const Calm: Story = { args: { case: 'calm' } };
/** No upcoming events, in June (no Wrapped strip). */
export const NoEvents: Story = { args: { case: 'none' } };
/** A very long title and name, a change that did not finish, not linked to Discord. */
export const LongText: Story = { args: { case: 'long' } };
