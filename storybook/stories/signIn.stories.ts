import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  next: string;
  notice: string;
}

const meta: Meta<Args> = {
  title: 'Host/Sign-in',
  args: { next: '', notice: '' },
  render: (args, { globals }) => realPage('signin', { ...args }, globals),
};
export default meta;

type Story = StoryObj<Args>;

export const SignIn: Story = {};
/** From a pay link: Meetup only. The address is a made-up pay page. */
export const FromPayLink: Story = { args: { next: '/host/pay/abcdef' } };
/** After a sign-in that did not work. */
export const WithNotice: Story = {
  args: { notice: 'That sign-in did not finish. Please try again.' },
};
