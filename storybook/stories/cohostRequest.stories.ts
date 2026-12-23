import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  who: 'host' | 'volunteer';
  id: '1' | '2' | '3';
}

const meta: Meta<Args> = {
  title: 'Host/Co-host request',
  args: { who: 'host', id: '1' },
  render: (args, { globals }) => realPage('request', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** What the host sees when someone asks to co-host. */
export const HostAnswers: Story = {};
/** The same request, seen by the person who asked. */
export const VolunteerWaits: Story = { args: { who: 'volunteer' } };
export const Accepted: Story = { args: { id: '2' } };
export const Declined: Story = { args: { who: 'volunteer', id: '3' } };
