import type { ChangeCode } from '../../lib/hostingPath/changeHosts.js';

/** The buttons that change an event's hosts on Meetup. */
export type ChangeAction = 'accept' | 'retry' | 'remove' | 'step-down';

/** `slow`: the page stopped waiting; the change goes on without it. */
export type ChangeResult = ChangeCode | 'slow';

export interface Result {
  ok: boolean;
  text: string;
}

const no = (text: string): Result => ({ ok: false, text });
const yes = (text: string): Result => ({ ok: true, text });

const COMMON = {
  busy: no(
    "Another change to this event's hosts is running, so nothing was changed. Try again in a minute.",
  ),
  stale: no(
    'This request changed since you opened the page, so nothing was changed. Check it and try again.',
  ),
  started: no('Nothing was changed. The event has already started.'),
  cancelled: no(
    'Nothing was changed. The event is cancelled or no longer on Meetup.',
  ),
  unavailable: no(
    "Nothing was changed. The event can't be checked right now. Try again in a few minutes.",
  ),
  full: no(
    'Nothing was changed. The event has no co-host spot left, or already has 5 hosts.',
  ),
  slow: no(
    'This is taking longer than usual. Open this page again in a minute to see how it went.',
  ),
};

const ADD: Record<ChangeResult, Result> = {
  ...COMMON,
  done: yes('Done. They are now a co-host on Meetup.'),
  'needs-hand': no(
    'We could not confirm this on Meetup. Add them as a host of the event on Meetup yourself, then press Retry.',
  ),
  'not-enabled': no("Accepting isn't switched on for this event yet."),
};

/** One plain sentence for each way a change can end, by button. */
const CHANGE_RESULTS: Record<ChangeAction, Record<ChangeResult, Result>> = {
  accept: ADD,
  retry: ADD,
  remove: {
    ...COMMON,
    done: yes('Done. They are no longer a co-host on Meetup.'),
    'needs-hand': no(
      'We could not confirm this on Meetup. Remove them from the hosts of the event on Meetup yourself, then press Remove again.',
    ),
    'not-enabled': no(
      "Removing a co-host here isn't switched on for this event yet.",
    ),
  },
  'step-down': {
    ...COMMON,
    done: yes('Done. You are no longer a co-host on Meetup.'),
    'needs-hand': no(
      'We could not confirm this on Meetup, and told Leadership. Ask a host of the event to remove you there.',
    ),
    'not-enabled': no(
      "Stepping down here isn't switched on for this event yet. Ask a host of the event to remove you on Meetup.",
    ),
  },
};

/** The sentence when a button is not there because changes are off. */
export const notEnabled = (action: ChangeAction): string =>
  CHANGE_RESULTS[action]['not-enabled'].text;

/** `?result=` on the request page. */
export const REQUEST_RESULTS: ReadonlyMap<string, Result> = new Map([
  ['sent', yes('Your request was sent.')],
  ['withdrawn', yes('You withdrew your request.')],
  ['declined', yes('You declined this request.')],
  ['commented', yes('Your comment was added.')],
  [
    'answered',
    no('This request was already answered or withdrawn, so nothing changed.'),
  ],
  ['closed', no('This request is closed, so nothing changed.')],
  ['empty', no('Nothing was added. Write something first.')],
  ...Object.entries(CHANGE_RESULTS).flatMap(([action, results]) =>
    Object.entries(results).map(([code, result]): [string, Result] => [
      `${action}-${code}`,
      result,
    ]),
  ),
]);
