import { Logger } from 'tslog';

import { isCancelledStatus } from '../eventAudit/types.js';
import { LogEntry, alertText } from '../helpers/discordLogger.js';
import { neutralizeMentions } from '../helpers/neutralizeMentions.js';
import type {
  CohostRequest,
  Opening,
  PostgresCohostRepository,
} from '../repositories/postgresCohostRepository.js';
import { spotsLeft } from './cohostRules.js';
import type { LiveEvent } from './liveEvent.js';

const logger = new Logger({ name: 'changeHosts' });

/** A claim untouched for this long has lost its process, and may be taken again. */
export const STUCK_CLAIM_MS = 10 * 60 * 1000;

type Store = Pick<
  PostgresCohostRepository,
  'claim' | 'finish' | 'recordHostChange' | 'openings' | 'forEvents'
>;

export interface ChangeHostsDeps {
  store: Store;
  /** Fresh, never cached; undefined when Meetup has no such event. */
  read: (eventId: string) => Promise<LiveEvent | undefined>;
  /** editEvent on the organizer login with the full host list. Never retried. */
  write: (eventId: string, hostIds: string[]) => Promise<unknown>;
  writesAllowed: (eventId: string) => boolean;
  /** #meetup-bot-alerts, plain; fire and forget. */
  alert: (entry: LogEntry) => Promise<unknown>;
  requestUrl: (requestId: string) => string;
  now: () => Date;
}

/** 'done' and 'needs-hand' may have changed Meetup; every other code did not. */
export type ChangeCode =
  | 'done'
  | 'needs-hand'
  | 'busy'
  | 'stale'
  | 'full'
  | 'started'
  | 'cancelled'
  | 'unavailable'
  | 'not-enabled';

/** Why Meetup and the request disagree: stored, shown to the hosts, and alerted. */
const FAILURES = {
  addUnconfirmed: 'Meetup did not confirm that the co-host was added.',
  removeUnconfirmed: 'Meetup did not confirm that the co-host was removed.',
  unread: "The event could not be read again, so we can't tell what changed.",
  notAdded: 'Meetup does not list the co-host.',
  notRemoved: 'Meetup still lists the co-host.',
  hostLost: 'Someone who was a host before is no longer listed.',
  settings: 'The title or RSVP settings are not what they were before.',
  onlyHost: 'They are the only host left, and an event needs one.',
  unfinished: 'The co-host still has to be added on Meetup.',
} as const;

const shown = (text: string) => neutralizeMentions(alertText(text));

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * COHOST_WRITE_EVENTS, the events whose hosts this site may change on
 * Meetup: unset or empty is none, 'all' is every event, anything else is a
 * comma-separated list of event ids.
 */
export function cohostWritesFromEnv(
  env: Record<string, string | undefined>,
): (eventId: string) => boolean {
  const value = env.COHOST_WRITE_EVENTS?.trim() ?? '';
  if (value === 'all') {
    return () => true;
  }
  const ids = new Set(
    value
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );
  return (eventId) => ids.has(eventId);
}

function tellStaff(
  deps: ChangeHostsDeps,
  request: CohostRequest,
  event: LiveEvent,
  title: string,
  description: string,
): void {
  deps
    .alert({
      title,
      description,
      fields: [
        { name: 'Event', value: shown(event.title).slice(0, 1000) || '-' },
        { name: 'Co-host', value: shown(request.memberName).slice(0, 200) },
        { name: 'Request', value: deps.requestUrl(request.id) },
      ],
    })
    .catch(() => undefined);
}

/** Takes the event's one write slot for this request. */
const claim = (
  deps: ChangeHostsDeps,
  request: CohostRequest,
  to: 'accepting' | 'removing',
  actor: string,
) =>
  deps.store.claim(
    request.id,
    request.version,
    to,
    actor,
    new Date(deps.now().getTime() - STUCK_CLAIM_MS),
  );

type FinishTo = Parameters<Store['finish']>[2];

/** Ends the claim; false when that could not be saved. */
async function finish(
  deps: ChangeHostsDeps,
  held: CohostRequest,
  to: FinishTo,
  extra: { failure?: string; note?: string | null } = {},
): Promise<boolean> {
  try {
    if (await deps.store.finish(held.id, held.version, to, extra)) {
      return true;
    }
    logger.warn(`Co-host request not saved as ${to}: it moved on`);
  } catch (error: unknown) {
    logger.error(
      `Co-host request not saved as ${to}: ${errorName(error)}. It can be tried again in 10 minutes.`,
    );
  }
  return false;
}

const isCancelled = (event: LiveEvent) =>
  isCancelledStatus(event.status) ||
  (event.status !== 'ACTIVE' && event.status !== 'PAST');

const hasStarted = (event: LiveEvent, now: Date) =>
  event.status === 'PAST' ||
  new Date(event.dateTime).getTime() <= now.getTime();

/** What went wrong with everything but the co-host, comparing before and after. */
function sideEffects(
  before: LiveEvent,
  after: LiveEvent,
  expected: string[],
): string[] {
  return [
    ...(expected.every((id) => after.hostIds.includes(id))
      ? []
      : [FAILURES.hostLost]),
    ...(after.title === before.title && after.rsvp === before.rsvp
      ? []
      : [FAILURES.settings]),
  ];
}

/**
 * Sends the host list once and reads the event back. undefined when `check`
 * finds nothing wrong; else what is, in plain words.
 */
async function writeAndCheck(
  deps: ChangeHostsDeps,
  before: LiveEvent,
  hostIds: string[],
  unconfirmed: string,
  check: (after: LiveEvent) => string[],
): Promise<string | undefined> {
  try {
    await deps.write(before.id, hostIds);
  } catch (error: unknown) {
    logger.error(`Changing an event's hosts failed: ${errorName(error)}`);
    return unconfirmed;
  }
  let after: LiveEvent | undefined;
  try {
    after = await deps.read(before.id);
  } catch (error: unknown) {
    logger.error(`Reading the hosts back failed: ${errorName(error)}`);
  }
  if (after === undefined) {
    return FAILURES.unread;
  }
  return check(after).join(' ') || undefined;
}

/**
 * Makes the volunteer a co-host on Meetup. Order: allowed, claim, read the
 * event, record the change, send the full host list once, read it back.
 * Accepted only when the volunteer and every earlier host are listed and the
 * title and RSVP settings did not change; anything else needs a hand.
 *
 * Retry is the same call on a needs_hand request, or on one whose process
 * died: a volunteer already listed is accepted without another write.
 * Without a `note` the one saved before stays.
 */
export async function acceptVolunteer(
  deps: ChangeHostsDeps,
  request: CohostRequest,
  actor: string,
  note?: string | null,
): Promise<ChangeCode> {
  if (!deps.writesAllowed(request.eventId)) {
    return 'not-enabled';
  }
  const held = await claim(deps, request, 'accepting', actor);
  if (held === 'busy' || held === 'stale') {
    return held;
  }
  const volunteer = request.meetupMemberId;
  const noted = note === undefined ? {} : { note };

  /** An earlier try may have added them, so only a new request waits again. */
  const unavailable = async (error: unknown): Promise<ChangeCode> => {
    logger.warn(`Accepting a co-host stopped early: ${errorName(error)}`);
    if (request.status === 'pending') {
      await finish(deps, held, 'pending');
    } else {
      const failure = request.failure ?? FAILURES.unfinished;
      await finish(deps, held, 'needs_hand', { failure });
    }
    return 'unavailable';
  };
  /** Nothing was written and they are not a host: the request waits again. */
  const giveBack = async (code: ChangeCode): Promise<ChangeCode> => {
    await finish(deps, held, 'pending');
    return code;
  };
  const accepted = async (event: LiveEvent): Promise<ChangeCode> => {
    if (!(await finish(deps, held, 'accepted', noted))) {
      tellStaff(
        deps,
        request,
        event,
        'A co-host was added, but not saved here',
        'They were added on Meetup, but the request could not be saved as accepted. ' +
          'A host can press Retry on the request in 10 minutes. It will not add them twice.',
      );
    }
    return 'done';
  };

  let before: LiveEvent | undefined;
  let opening: Opening;
  let others: CohostRequest[];
  try {
    const [openings, requests] = await Promise.all([
      deps.store.openings([request.eventId]),
      deps.store.forEvents([request.eventId]),
    ]);
    opening = openings.get(request.eventId) ?? {
      eventId: request.eventId,
      spots: 0,
      version: 0,
    };
    others = requests.filter((r) => r.id !== request.id);
    // Last: the list sent back should be as new as possible.
    before = await deps.read(request.eventId);
  } catch (error: unknown) {
    return unavailable(error);
  }
  if (before === undefined || isCancelled(before)) {
    return giveBack('cancelled');
  }
  if (before.hostIds.includes(volunteer)) {
    return accepted(before);
  }
  if (hasStarted(before, deps.now())) {
    return giveBack('started');
  }
  const hosts = before.hostIds.map((id) => ({ id }));
  if (spotsLeft({ id: request.eventId, hosts }, opening, others) === 0) {
    return giveBack('full');
  }
  try {
    await deps.store.recordHostChange({
      eventId: request.eventId,
      memberId: volunteer,
      action: 'add',
    });
  } catch (error: unknown) {
    return unavailable(error);
  }
  const { hostIds } = before;
  const event = before;
  const failure = await writeAndCheck(
    deps,
    event,
    [...hostIds, volunteer],
    FAILURES.addUnconfirmed,
    (after) => [
      ...(after.hostIds.includes(volunteer) ? [] : [FAILURES.notAdded]),
      ...sideEffects(event, after, hostIds),
    ],
  );
  if (failure === undefined) {
    return accepted(event);
  }
  await finish(deps, held, 'needs_hand', { failure, ...noted });
  tellStaff(
    deps,
    request,
    event,
    'A co-host needs to be added by hand',
    `${failure} Check the event's hosts, title and RSVP settings on Meetup, and add ` +
      'the co-host there. A host can then press Retry on the request.',
  );
  return 'needs-hand';
}

/**
 * Takes an accepted co-host off the event on Meetup, and nobody else: the
 * same claim, full host list and read-back as accepting. Only for someone
 * accepted here (the claim refuses any other request). When it fails they
 * stay accepted, with the reason in `failure`.
 */
export async function removeCohost(
  deps: ChangeHostsDeps,
  request: CohostRequest,
  actor: string,
  as: 'stepped_down' | 'removed',
): Promise<ChangeCode> {
  if (!deps.writesAllowed(request.eventId)) {
    return 'not-enabled';
  }
  const held = await claim(deps, request, 'removing', actor);
  if (held === 'busy' || held === 'stale') {
    return held;
  }
  const cohost = request.meetupMemberId;
  const keep = async (
    code: ChangeCode,
    failure?: string,
  ): Promise<ChangeCode> => {
    await finish(
      deps,
      held,
      'accepted',
      failure === undefined ? {} : { failure },
    );
    return code;
  };
  const gone = async (event: LiveEvent): Promise<ChangeCode> => {
    if (!(await finish(deps, held, as))) {
      tellStaff(
        deps,
        request,
        event,
        'A co-host was removed, but not saved here',
        'They are no longer a host on Meetup, but the request could not be saved. ' +
          'Trying again on the request in 10 minutes finishes it.',
      );
    }
    return 'done';
  };

  let before: LiveEvent | undefined;
  try {
    before = await deps.read(request.eventId);
  } catch (error: unknown) {
    logger.warn(`Removing a co-host stopped early: ${errorName(error)}`);
    return keep('unavailable');
  }
  if (before === undefined || isCancelled(before)) {
    return keep('cancelled');
  }
  if (!before.hostIds.includes(cohost)) {
    return gone(before);
  }
  if (hasStarted(before, deps.now())) {
    return keep('started');
  }
  const event = before;
  const others = event.hostIds.filter((id) => id !== cohost);
  let failure: string | undefined;
  if (others.length === 0) {
    failure = FAILURES.onlyHost;
  } else {
    try {
      await deps.store.recordHostChange({
        eventId: request.eventId,
        memberId: cohost,
        action: 'remove',
      });
    } catch (error: unknown) {
      logger.warn(`Removing a co-host stopped early: ${errorName(error)}`);
      return keep('unavailable');
    }
    failure = await writeAndCheck(
      deps,
      event,
      others,
      FAILURES.removeUnconfirmed,
      (after) => [
        ...(after.hostIds.includes(cohost) ? [FAILURES.notRemoved] : []),
        ...sideEffects(event, after, others),
      ],
    );
  }
  if (failure === undefined) {
    return gone(event);
  }
  await keep('needs-hand', failure);
  tellStaff(
    deps,
    request,
    event,
    'A co-host needs to be removed by hand',
    `${failure} Check the event's hosts, title and RSVP settings on Meetup, and remove ` +
      'the co-host there. Trying again on the request then finishes it.',
  );
  return 'needs-hand';
}
