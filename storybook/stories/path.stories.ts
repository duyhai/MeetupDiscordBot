import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

type Args = Record<string, string>;

const meta: Meta<Args> = {
  title: 'Host/Become a host',
  args: { who: 'volunteer', attended: '5', passed: '0' },
  render: (args, { globals }) => realPage('path', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** One event attended: the first step is still open. */
export const JustStarted: Story = { args: { attended: '1' } };
/** Enough events: the quiz is next. */
export const QuizNext: Story = {};
export const QuizPassed: Story = { args: { passed: '1' } };
/** What someone who already hosts sees. */
export const AsAHost: Story = { args: { who: 'host', passed: '1' } };
