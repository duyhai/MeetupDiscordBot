import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  case:
    | 'busy'
    | 'calm'
    | 'none'
    | 'notLinked'
    | 'long'
    | 'checkinToday'
    | 'checkinOpen'
    | 'checkinFinish';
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
/** Signed in with Meetup, no Discord account linked yet. */
export const NotLinked: Story = { args: { case: 'notLinked' } };
/** A very long title and name, a change that did not finish, not linked to Discord. */
export const LongText: Story = { args: { case: 'long' } };
/** The morning of an event: check-in opens later that day. */
export const CheckInToday: Story = { args: { case: 'checkinToday' } };
/** Check-in is open for tonight's event. */
export const CheckInOpen: Story = { args: { case: 'checkinOpen' } };
/** The day after: check-in is not finished yet. */
export const FinishCheckIn: Story = { args: { case: 'checkinFinish' } };
