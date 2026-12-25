import { Logger } from 'tslog';

import { isCancelledStatus } from '../eventAudit/types.js';
import { LogEntry, alertText } from '../helpers/discordLogger.js';
import { neutralizeMentions } from '../helpers/neutralizeMentions.js';
import type {
  CohostRequest,
  HostBaseline,
  Opening,
  PostgresCohostRepository,
} from '../repositories/postgresCohostRepository.js';
import { spotsLeft } from './cohostRules.js';
import type { LiveEvent } from './liveEvent.js';

const logger = new Logger({ name: 'changeHosts' });

/** A claim untouched for this long has lost its process, and may be taken again. */
export const STUCK_CLAIM_MS = 10 * 60 * 1000;

/** Still changing Meetup, for too long: nobody is working on it any more. */
export const isStuck = (
  request: Pick<CohostRequest, 'status' | 'updatedAt'>,
  now: Date,
): boolean =>
  (request.status === 'accepting' || request.status === 'removing') &&
  now.getTime() - request.updatedAt.getTime() > STUCK_CLAIM_MS;

type Store = Pick<
  PostgresCohostRepository,
  | 'claim'
  | 'finish'
  | 'saveBaseline'
  | 'recordHostChange'
  | 'takeBackHostChange'
  | 'hostChangesAfter'
  | 'openings'
  | 'forEvents'
  | 'acceptAsIs'
  | 'close'
>;

/** editEvent on the organizer login with the full host list. Never retried. */
export type SendHosts = (
  eventId: string,
  hostIds: string[],
) => Promise<unknown>;

export interface ChangeHostsDeps {
  store: Store;
  /** Fresh, never cached; undefined when Meetup has no such event. */
  read: (eventId: string) => Promise<LiveEvent | undefined>;
  /** Gets the login first, so nothing slow is between the last read and the write. */
  writer: () => Promise<SendHosts>;
  /** Not suspended and not banned, read afresh. Rejects when either can't be read. */
  mayCohost: (memberId: string) => Promise<boolean>;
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
  | 'not-enabled'
  /** They may not co-host now. Hosts are never told why, here or anywhere. */
  | 'not-now'
  | 'not-listed';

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
  unfinished: 'The change on Meetup did not finish.',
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
  leaving: CohostRequest['leaving'] = null,
) =>
  deps.store.claim(
    request.id,
    request.version,
    to,
    actor,
    new Date(deps.now().getTime() - STUCK_CLAIM_MS),
    leaving,
  );

type FinishTo = Parameters<Store['finish']>[2];

/** 'moved': the request went to a recreated event, or someone took it over. */
async function finish(
  deps: ChangeHostsDeps,
  held: CohostRequest,
  to: FinishTo,
  extra: { failure?: string; note?: string | null } = {},
): Promise<'saved' | 'moved' | 'failed'> {
  try {
    if (await deps.store.finish(held.id, held.version, to, extra)) {
      return 'saved';
    }
    logger.warn(`Co-host request not saved as ${to}: it moved on`);
    return 'moved';
  } catch (error: unknown) {
    logger.error(
      `Co-host request not saved as ${to}: ${errorName(error)}. It can be tried again in 10 minutes.`,
    );
    return 'failed';
  }
}

const isCancelled = (event: LiveEvent) =>
  isCancelledStatus(event.status) ||
  (event.status !== 'ACTIVE' && event.status !== 'PAST');

const hasStarted = (event: LiveEvent, now: Date) =>
  event.status === 'PAST' ||
  new Date(event.dateTime).getTime() <= now.getTime();

const baselineOf = ({ hostIds, title, rsvp }: LiveEvent): HostBaseline => ({
  hostIds,
  title,
  rsvp,
});

/**
 * The event before the first try, with the host changes the site itself made
 * for other requests since: whoever it removed is not a lost host. Someone it
 * added counts only once their request is accepted, as the add may have
 * failed. Read while this request holds the event's one write slot, so no
 * other change is running.
 */
async function knownBaseline(
  deps: { store: Pick<Store, 'hostChangesAfter' | 'forEvents'> },
  { baseline, eventId }: CohostRequest,
): Promise<HostBaseline | null> {
  if (baseline === null) {
    return null;
  }
  const [changes, requests] = await Promise.all([
    deps.store.hostChangesAfter(eventId, baseline.lastChange ?? '0'),
    deps.store.forEvents([eventId]),
  ]);
  const accepted = new Set(
    requests
      .filter((r) => r.status === 'accepted')
      .map((r) => r.meetupMemberId),
  );
  const hostIds = new Set(baseline.hostIds);
  changes.forEach(({ memberId, action }) => {
    if (action === 'remove') {
      hostIds.delete(memberId);
    } else if (accepted.has(memberId)) {
      hostIds.add(memberId);
    }
  });
  return { ...baseline, hostIds: [...hostIds] };
}

/** What is wrong with everything but the co-host, compared with before. */
function sideEffects(
  before: HostBaseline,
  after: LiveEvent,
  cohost: string,
): string[] {
  const lost = before.hostIds.some(
    (id) => id !== cohost && !after.hostIds.includes(id),
  );
  const same = after.title === before.title && after.rsvp === before.rsvp;
  return [
    ...(lost ? [FAILURES.hostLost] : []),
    ...(same ? [] : [FAILURES.settings]),
  ];
}

/** Why nothing has to be sent, or can be; undefined when it can. */
type Stop = 'already' | 'only-host' | ChangeCode | undefined;

interface Plan {
  action: 'add' | 'remove';
  stop: (event: LiveEvent | undefined) => Stop;
  hostIds: (event: LiveEvent) => string[];
}

type Outcome =
  /** Nothing was sent. */
  | { kind: 'stopped'; stop: Exclude<Stop, undefined>; event?: LiveEvent }
  /** `failure` when reading back found something wrong. */
  | { kind: 'sent'; event: LiveEvent; failure: string | undefined };

/** Sends the host list once and reads the event back. */
async function sendAndCheck(
  deps: ChangeHostsDeps,
  held: CohostRequest,
  plan: Plan,
  send: SendHosts,
  before: LiveEvent,
): Promise<string | undefined> {
  const adding = plan.action === 'add';
  const cohost = held.meetupMemberId;
  try {
    await send(before.id, plan.hostIds(before));
  } catch (error: unknown) {
    logger.error(`Changing an event's hosts failed: ${errorName(error)}`);
    return adding ? FAILURES.addUnconfirmed : FAILURES.removeUnconfirmed;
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
  const wrong = new Set(sideEffects(before, after, cohost));
  if (after.hostIds.includes(cohost) !== adding) {
    wrong.add(adding ? FAILURES.notAdded : FAILURES.notRemoved);
  }
  // An earlier try may have lost a host before this one started.
  if (adding && held.baseline !== null) {
    sideEffects(held.baseline, after, cohost).forEach((w) => wrong.add(w));
  }
  return [...wrong].join(' ') || undefined;
}

/**
 * Everything between the claim and its end. The login, the event as it was
 * and the note of the change for the audit all come first; then the event is
 * read once more and the list sent right after, so someone changing the
 * hosts on Meetup has as little time as possible to be overwritten.
 */
async function changeOnMeetup(
  deps: ChangeHostsDeps,
  held: CohostRequest,
  plan: Plan,
): Promise<Outcome> {
  const { eventId, meetupMemberId: memberId } = held;
  const stopped = (stop: Exclude<Stop, undefined>, event?: LiveEvent) => ({
    kind: 'stopped' as const,
    stop,
    event,
  });
  const early = (error: unknown) => {
    logger.warn(`Changing a co-host stopped early: ${errorName(error)}`);
    return stopped('unavailable');
  };
  const save = (event: LiveEvent) =>
    deps.store.saveBaseline(
      held.id,
      held.version,
      held.baseline ?? baselineOf(event),
    );
  let send: SendHosts;
  let first: LiveEvent | undefined;
  let noted: string;
  try {
    send = await deps.writer();
    first = await deps.read(eventId);
    const stop = plan.stop(first);
    if (stop !== undefined || first === undefined) {
      return stopped(stop ?? 'cancelled', first);
    }
    if (!(await save(first))) {
      return stopped('stale');
    }
    noted = await deps.store.recordHostChange({
      eventId,
      memberId,
      action: plan.action,
    });
  } catch (error: unknown) {
    return early(error);
  }
  /** Noted for the audit but not sent. If this fails the audit only says more. */
  const takeBack = async () => {
    await deps.store.takeBackHostChange(noted).catch((error: unknown) => {
      logger.warn(`Taking back a host change failed: ${errorName(error)}`);
    });
  };
  let event: LiveEvent | undefined;
  try {
    event = await deps.read(eventId);
    const stop = plan.stop(event);
    if (stop !== undefined || event === undefined) {
      await takeBack();
      return stopped(stop ?? 'cancelled', event);
    }
    const changed =
      JSON.stringify(baselineOf(event)) !== JSON.stringify(baselineOf(first));
    if (held.baseline === null && changed && !(await save(event))) {
      await takeBack();
      return stopped('stale');
    }
  } catch (error: unknown) {
    await takeBack();
    return early(error);
  }
  return {
    kind: 'sent',
    event,
    failure: await sendAndCheck(deps, held, plan, send, event),
  };
}

/** Whether they may be added now; the answer for the host when not. */
async function refusal(
  deps: ChangeHostsDeps,
  memberId: string,
): Promise<'not-now' | 'unavailable' | undefined> {
  try {
    return (await deps.mayCohost(memberId)) ? undefined : 'not-now';
  } catch (error: unknown) {
    logger.warn(
      `Whether a volunteer may co-host could not be read: ${errorName(error)}`,
    );
    return 'unavailable';
  }
}

/**
 * Makes the volunteer a co-host on Meetup. Order: allowed, may they, claim,
 * then changeOnMeetup. Accepted only when the volunteer and every earlier
 * host are listed and the title and RSVP settings did not change; anything
 * else needs a hand.
 *
 * Retry is the same call on a needs_hand request, or on one whose process
 * died. A volunteer already listed is not sent again, but everything else is
 * still compared with the event before the first try (`baseline`). Without a
 * `note` the one saved before stays.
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
  const volunteer = request.meetupMemberId;
  const refused = await refusal(deps, volunteer);
  if (refused !== undefined) {
    return refused;
  }
  const held = await claim(deps, request, 'accepting', actor);
  if (held === 'busy' || held === 'stale') {
    return held;
  }
  const noted = note === undefined ? {} : { note };
  /** The baseline is saved before anything is sent, so without one nothing was. */
  const neverSent =
    request.status === 'pending' ||
    (request.status === 'accepting' && held.baseline === null);

  /** Nothing was sent now. If nothing ever was, the request waits again. */
  const giveBack = async (code: ChangeCode): Promise<ChangeCode> => {
    if (neverSent) {
      await finish(deps, held, 'pending', { note: null });
    } else {
      const failure = request.failure ?? FAILURES.unfinished;
      await finish(deps, held, 'needs_hand', { failure });
    }
    return code;
  };
  const accepted = async (event: LiveEvent): Promise<ChangeCode> => {
    const saved = await finish(deps, held, 'accepted', noted);
    if (saved === 'saved') {
      return 'done';
    }
    tellStaff(
      deps,
      request,
      event,
      'A co-host was added, but not saved here',
      'They were added on Meetup, but the request could not be saved as accepted. ' +
        'It finishes by itself (checked every 10 minutes, 10 AM to 8 PM Pacific), or a host ' +
        'can press Retry on the request in 10 minutes. It will not add them twice.',
    );
    // Not 'done': the volunteer is told once, when the request is finished.
    return 'needs-hand';
  };
  const needsHand = async (
    event: LiveEvent,
    failure: string,
    alert: boolean,
  ): Promise<ChangeCode> => {
    await finish(deps, held, 'needs_hand', { failure, ...noted });
    if (alert) {
      tellStaff(
        deps,
        request,
        event,
        'A co-host needs to be added by hand',
        `${failure} Check the event's hosts, title and RSVP settings on Meetup, and add ` +
          'the co-host there if they are missing. Once Meetup lists them and the rest is as it ' +
          'was before, the request finishes by itself (checked every 10 minutes, 10 AM to 8 PM ' +
          'Pacific). If something else changed on purpose, a host can finish it on the request.',
      );
    }
    return 'needs-hand';
  };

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
    held.baseline = await knownBaseline(deps, held);
  } catch (error: unknown) {
    logger.warn(`Accepting a co-host stopped early: ${errorName(error)}`);
    return giveBack('unavailable');
  }
  const result = await changeOnMeetup(deps, held, {
    action: 'add',
    hostIds: (event) => [...event.hostIds, volunteer],
    stop: (event) => {
      if (event === undefined || isCancelled(event)) {
        return 'cancelled';
      }
      if (event.hostIds.includes(volunteer)) {
        return 'already';
      }
      if (hasStarted(event, deps.now())) {
        return 'started';
      }
      const hosts = event.hostIds.map((id) => ({ id }));
      return spotsLeft({ id: event.id, hosts }, opening, others) === 0
        ? 'full'
        : undefined;
    },
  });
  if (result.kind === 'sent') {
    return result.failure === undefined
      ? accepted(result.event)
      : needsHand(result.event, result.failure, true);
  }
  const { stop, event } = result;
  if (stop === 'already' && event !== undefined) {
    const wrong =
      held.baseline === null
        ? []
        : sideEffects(held.baseline, event, volunteer);
    // After a crash nobody has heard of it yet.
    return wrong.length === 0
      ? accepted(event)
      : needsHand(event, wrong.join(' '), request.status === 'accepting');
  }
  return giveBack(
    stop === 'already' || stop === 'only-host' ? 'unavailable' : stop,
  );
}

/**
 * A host looked at the event on Meetup and it is right as it is now: ends a
 * needs_hand request as accepted, only when the volunteer is listed. Nothing
 * is claimed or sent, so it works while changes are off.
 */
export async function acceptAsItIs(
  deps: ChangeHostsDeps,
  request: CohostRequest,
  actor: string,
): Promise<ChangeCode> {
  const refused = await refusal(deps, request.meetupMemberId);
  if (refused !== undefined) {
    return refused;
  }
  let event: LiveEvent | undefined;
  try {
    event = await deps.read(request.eventId);
  } catch (error: unknown) {
    logger.warn(`Accepting as it is stopped early: ${errorName(error)}`);
    return 'unavailable';
  }
  if (event === undefined || isCancelled(event)) {
    return 'cancelled';
  }
  if (!event.hostIds.includes(request.meetupMemberId)) {
    return 'not-listed';
  }
  return (await deps.store.acceptAsIs(request.id, request.version, actor))
    ? 'done'
    : 'stale';
}

export interface CheckListedDeps extends Pick<
  ChangeHostsDeps,
  'read' | 'mayCohost' | 'now'
> {
  store: Pick<Store, 'hostChangesAfter' | 'forEvents'>;
}

/**
 * Whether an unfinished request can end as accepted with nobody looking: a
 * fresh read lists the volunteer on an event still to come, they may
 * co-host, and nothing else is different from before the first try, the same
 * comparison as Retry. Sends nothing. Rejects when it can't be told.
 */
export async function rightAsItIs(
  deps: CheckListedDeps,
  request: CohostRequest,
): Promise<boolean> {
  const volunteer = request.meetupMemberId;
  if (!(await deps.mayCohost(volunteer))) {
    return false;
  }
  const event = await deps.read(request.eventId);
  if (
    event === undefined ||
    isCancelled(event) ||
    hasStarted(event, deps.now()) ||
    !event.hostIds.includes(volunteer)
  ) {
    return false;
  }
  // After the event, so a change the site made meanwhile is known.
  const before = await knownBaseline(deps, request);
  return before === null || sideEffects(before, event, volunteer).length === 0;
}

export type CloseCode =
  | 'done'
  | 'stale'
  | 'still-host'
  /** The one declining is no longer a host themselves. */
  | 'not-host'
  | 'unavailable';

/**
 * Declines or withdraws a needs_hand request, only while a fresh read shows
 * the volunteer is not a host on Meetup. Rejects when it cannot be saved.
 */
export async function closeUnfinished(
  deps: { store: Pick<Store, 'close'>; read: ChangeHostsDeps['read'] },
  request: CohostRequest,
  to: 'declined' | 'withdrawn',
  actor: string,
  note: string | null,
): Promise<CloseCode> {
  let event: LiveEvent | undefined;
  try {
    event = await deps.read(request.eventId);
  } catch (error: unknown) {
    logger.warn(`Closing a co-host request stopped early: ${errorName(error)}`);
    return 'unavailable';
  }
  if (to === 'declined' && event && !event.hostIds.includes(actor)) {
    return 'not-host';
  }
  if (event?.hostIds.includes(request.meetupMemberId)) {
    return 'still-host';
  }
  const { id, version } = request;
  return (await deps.store.close(id, version, to, actor, note, 'needs_hand'))
    ? 'done'
    : 'stale';
}

/**
 * Takes a co-host off the event on Meetup, and nobody else: the same claim,
 * full host list and read-back as accepting. Only for someone taken on here
 * (the claim refuses any other request); also for one that still needs a
 * hand, or whose process died. When it fails the request stays what it was,
 * with the reason in `failure`. A suspension or ban never gets in the way.
 *
 * Once tried, it can only be finished (`leaving`). That also works with
 * changes off when Meetup no longer lists them: then nothing is sent.
 */
export async function removeCohost(
  deps: ChangeHostsDeps,
  request: CohostRequest,
  actor: string,
  as: 'stepped_down' | 'removed',
): Promise<ChangeCode> {
  const allowed = deps.writesAllowed(request.eventId);
  if (!allowed && request.leaving === null) {
    return 'not-enabled';
  }
  const held = await claim(deps, request, 'removing', actor, as);
  if (held === 'busy' || held === 'stale') {
    return held;
  }
  const cohost = request.meetupMemberId;
  /** Without a new reason the one from an earlier try stays. */
  const keep = async (code: ChangeCode, why?: string): Promise<ChangeCode> => {
    const failure = why ?? request.failure ?? undefined;
    if (request.status === 'accepted') {
      await finish(
        deps,
        held,
        'accepted',
        failure === undefined ? {} : { failure },
      );
    } else {
      // Whether they are a host is not known, so it is not called accepted.
      await finish(deps, held, 'needs_hand', {
        failure: failure ?? FAILURES.unfinished,
      });
    }
    return code;
  };
  const gone = async (event: LiveEvent): Promise<ChangeCode> => {
    const saved = await finish(deps, held, held.leaving ?? as);
    if (saved === 'saved') {
      return 'done';
    }
    if (saved === 'moved') {
      tellStaff(
        deps,
        request,
        event,
        'A co-host was removed from an event that was recreated',
        'They are no longer a host of the event below, but their request changed ' +
          'meanwhile, most likely because the event was recreated. Open the request. ' +
          'If it says they are still leaving, press the button there: it takes them off ' +
          'the new event if Meetup lists them as a host of it.',
      );
      return 'needs-hand';
    }
    tellStaff(
      deps,
      request,
      event,
      'A co-host was removed, but not saved here',
      'They are no longer a host on Meetup, but the request could not be saved. ' +
        'Trying again on the request in 10 minutes finishes it.',
    );
    return 'done';
  };
  const byHand = async (
    event: LiveEvent,
    failure: string,
  ): Promise<ChangeCode> => {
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
  };

  try {
    held.baseline = await knownBaseline(deps, held);
  } catch (error: unknown) {
    logger.warn(`Removing a co-host stopped early: ${errorName(error)}`);
    return keep('unavailable');
  }
  const without = (event: LiveEvent) =>
    event.hostIds.filter((id) => id !== cohost);
  const result = await changeOnMeetup(deps, held, {
    action: 'remove',
    hostIds: without,
    stop: (event) => {
      if (event === undefined || isCancelled(event)) {
        return 'cancelled';
      }
      if (!event.hostIds.includes(cohost)) {
        return 'already';
      }
      if (!allowed) {
        return 'not-enabled';
      }
      if (hasStarted(event, deps.now())) {
        return 'started';
      }
      return without(event).length === 0 ? 'only-host' : undefined;
    },
  });
  if (result.kind === 'sent') {
    return result.failure === undefined
      ? gone(result.event)
      : byHand(result.event, result.failure);
  }
  const { stop, event } = result;
  if (event !== undefined && stop === 'only-host') {
    return byHand(event, FAILURES.onlyHost);
  }
  if (event !== undefined && stop === 'already') {
    const wrong =
      held.baseline === null ? [] : sideEffects(held.baseline, event, cohost);
    // They are gone either way. After a crash nobody has heard of the rest.
    if (request.status === 'removing' && wrong.length > 0) {
      tellStaff(
        deps,
        request,
        event,
        "Check an event's hosts and settings",
        `${wrong.join(' ')} This was found after a co-host was removed. ` +
          "Check the event's hosts, title and RSVP settings on Meetup.",
      );
    }
    return gone(event);
  }
  return keep(
    stop === 'already' || stop === 'only-host' ? 'unavailable' : stop,
  );
}
