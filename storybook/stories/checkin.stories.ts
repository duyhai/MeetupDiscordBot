import type { Meta, StoryObj } from '@storybook/html-vite';

import { realPage } from './page';

interface Args {
  case: string;
}

const meta: Meta<Args> = {
  title: 'Host/Check-in',
  render: (args, { globals }) =>
    realPage('checkin', { case: args.case }, globals),
};
export default meta;

type Story = StoryObj<Args>;

/** At the door: nobody marked yet, three people to compare with their photo. */
export const AtTheDoor: Story = { args: { case: 'door' } };
/** Mid event: seven of twelve marked, the last mark confirmed with Undo. */
export const MidEvent: Story = { args: { case: 'mid' } };
/** Changing one person's mark. */
export const ChangingAMark: Story = { args: { case: 'change' } };
/** After "Someone is here who is not on the list". */
export const NotOnTheList: Story = { args: { case: 'noted' } };
/** No signal: two marks wait on the phone. */
export const NoSignal: Story = { args: { case: 'offline' } };
/** After the event, with three people still to mark. */
export const StillToMark: Story = { args: { case: 'unmarked' } };
/** After the event, everyone marked: Finish is open. */
export const ReadyToFinish: Story = { args: { case: 'ready' } };
/** After the event, the last person just marked: the confirmation sits in their row, clear of Finish. */
export const LastPersonMarked: Story = { args: { case: 'lastMarked' } };
/** Words were added to the note three times: no more can be added. */
export const NoteAddedThreeTimes: Story = { args: { case: 'notedFull' } };
/** A 43-letter name with no space, just marked: the name wraps and Undo stays in reach. */
export const LongName: Story = { args: { case: 'longName' } };
/** The same long name still to mark after the event: it wraps in the Finish card. */
export const LongNameLeft: Story = { args: { case: 'longNameLeft' } };
/** The photo store cannot be read. */
export const PhotosUnavailable: Story = { args: { case: 'photosDown' } };
/** Notes that did not reach leadership. */
export const NoteNotSent: Story = { args: { case: 'noteNotSent' } };
/** The host is on the going list: counted as here when they opened check-in. */
export const OwnRow: Story = { args: { case: 'ownRow' } };
/** The same row as a co-host sees it, with a Change link. */
export const HostRowForCohost: Story = { args: { case: 'hostRowForCohost' } };
/** The host first opened check-in after the event: a co-host or leadership marks them. */
export const OwnRowUnmarked: Story = { args: { case: 'ownRowUnmarked' } };
/** Closed, with someone who was marked and then left the list. */
export const ClosedWithSomeoneWhoLeft: Story = { args: { case: 'closedLeft' } };
/** Finished, with a mark that still waits on this phone. */
export const FinishedWithAMarkWaiting: Story = {
  args: { case: 'finishedWaiting' },
};
/** Finished. */
export const Finished: Story = { args: { case: 'finished' } };
/** A day before: check-in is not open yet. */
export const NotOpenYet: Story = { args: { case: 'before' } };
/** Nobody on the list. */
export const NobodyGoing: Story = { args: { case: 'empty' } };
/** A week later: read only. */
export const Closed: Story = { args: { case: 'closed' } };
/** Closed, for leadership: they can still correct a mark, and one was. */
export const ClosedForLeadership: Story = {
  args: { case: 'closedLeadership' },
};
/** Leadership corrects a mark after closing. */
export const CorrectingAfterClosing: Story = { args: { case: 'closedChange' } };
/** Leadership corrects the mark of someone who left the list. */
export const CorrectingSomeoneWhoLeft: Story = {
  args: { case: 'leftChange' },
};
/** Opened by leadership, for an event they do not host. */
export const AsLeadership: Story = { args: { case: 'leadership' } };
