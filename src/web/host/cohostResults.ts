import type { ChangeCode } from '../../lib/hostingPath/changeHosts.js';

/** The buttons that change an event's hosts on Meetup, or accept them as they are. */
export type ChangeAction =
  'accept' | 'retry' | 'confirm' | 'remove' | 'step-down';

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
  // Never why: hosts may not know about suspensions and bans.
  'not-now': no(
    "The site can't add this person as a co-host right now. Ask the 1.5 Leadership Team.",
  ),
  'not-listed': no(
    'Nothing was changed. Meetup does not list them as a host of the event. Use Retry to add them.',
  ),
  slow: no(
    'This is taking longer than usual. Open this page again in a minute to see how it went.',
  ),
};

const ADD: Record<ChangeResult, Result> = {
  ...COMMON,
  done: yes('Done. They are now a co-host on Meetup.'),
  'needs-hand': no(
    'We could not confirm that this went well on Meetup. Look at the event there, then use the buttons below.',
  ),
  'not-enabled': no("Accepting isn't switched on for this event yet."),
};

/** One plain sentence for each way a change can end, by button. */
const CHANGE_RESULTS: Record<ChangeAction, Record<ChangeResult, Result>> = {
  accept: ADD,
  retry: ADD,
  confirm: ADD,
  remove: {
    ...COMMON,
    done: yes('Done. They are no longer a co-host on Meetup.'),
    'needs-hand': no(
      'We could not confirm this on Meetup. Remove them from the hosts of the event on Meetup yourself, then use the button below again.',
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
  ['close-unavailable', COMMON.unavailable],
  [
    'decline-still-host',
    no(
      'Nothing was changed. Meetup lists them as a host of the event. Use Retry or Remove.',
    ),
  ],
  [
    'withdraw-still-host',
    no(
      'Nothing was changed. Meetup lists you as a host of the event. Use Step down.',
    ),
  ],
  [
    'leaving',
    no(
      'Nothing was changed. This co-host is leaving, so the only thing left is to finish that.',
    ),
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
