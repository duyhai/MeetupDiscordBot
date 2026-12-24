import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  who: 'volunteer' | 'host';
  attended: string;
  passed: '0' | '1';
  results?: '1';
}

const meta: Meta<Args> = {
  title: 'Host/Hosting path quiz',
  args: { who: 'volunteer', attended: '5', passed: '0' },
  render: (args, { globals }) => realPage('quiz', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** Enough events attended: the questions. */
export const Questions: Story = {};
/** Too few events yet: why the quiz is not offered. */
export const NotOpenYet: Story = { args: { attended: '1' } };
export const AlreadyPassed: Story = { args: { passed: '1' } };
/** After passing: the answers, explained. */
export const Results: Story = { args: { passed: '1', results: '1' } };
