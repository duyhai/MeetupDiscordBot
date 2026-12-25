import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  CommandInteraction,
  MessageActionRowComponentBuilder,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { Logger } from 'tslog';

import {
  DENY_REASON_MAX,
  EventRequest,
  NewEventRequest,
  PostgresEventRequestRepository,
} from '../repositories/postgresEventRequestRepository.js';
import { LogEntry } from '../helpers/discordLogger.js';
import { linkMeetupButtonRow } from '../helpers/linkMeetupButton.js';
import { keepReplyVisible, markActivityLogged } from '../../util/discord.js';
import { HostIdentity, HostResolution, publishTier } from './eligibility.js';
import {
  DEFAULT_DURATION,
  DEFAULT_TIME,
  MAX_PENDING,
  freshSettings,
  parseRequestForm,
} from './eventRequest.js';
import { pacificDay } from './hostEvents.js';
import {
  type RequestHost,
  type ViewerMeetupIds,
  isOwnRequest,
  mayBeOwnRequest,
} from './ownRequest.js';
import {
  PUBLISH_FAILURES,
  PublishOutcome,
  startHasPassed,
} from './publishRequest.js';
import { Standing, standingLabels } from './standing.js';
import { withDeadline } from '../../util/deadline.js';
import {
  DECISION_MESSAGES,
  DecisionCode,
  DecisionInput,
  DecisionOutcome,
  LEADERSHIP_CHECK_DEADLINE_MS,
} from './requestDecision.js';
import {
  APPROVE_ANYWAY_ID,
  APPROVE_ANYWAY_ID_PATTERN,
  DENY_ID,
  RequestPostDeps,
  hostRequestUrl,
  newRequestAlert,
  postRequest,
  publishedAlert,
  queueUrl,
  requestIdFrom,
  requestLinkUrl,
} from './requestPost.js';

const logger = new Logger({ name: 'discordRequests' });

/** The modal's one field. */
export const DENY_REASON_FIELD = 'reason';

/** The request store's reads and writes the command and buttons use. */
export interface DiscordRequestStore extends Pick<
  PostgresEventRequestRepository,
  'findBySubmitToken' | 'countPending' | 'get' | 'setDiscordPost'
> {
  /** 'full': the host is at `maxPending` waiting requests (counted under a lock). */
  create: (
    input: NewEventRequest,
    options?: { maxPending?: number },
  ) => Promise<EventRequest | undefined | 'full'>;
}

export interface DiscordRequestDeps {
  now: () => Date;
  /** resolveHost: the member's Meetup id and tier, or a refusal. */
  resolve: (who: HostIdentity) => Promise<HostResolution>;
  store: () => Promise<DiscordRequestStore>;
  /** PAST events hosted by the member (organizer read); may throw. */
  pastHostedCount: (meetupMemberId: string) => Promise<number>;
  /** publishRequest for a Community Host's own request (actor: their Meetup id). */
  publish: (
    id: string,
    version: number,
    actor: string,
  ) => Promise<PublishOutcome>;
  /** decideRequest on the production decision deps. */
  decide: (input: DecisionInput) => Promise<DecisionOutcome>;
  /** A Host Tip for a regular host's event. */
  tip: () => string;
  /** #meetup-bot-alerts, plain; fire and forget. */
  alert: (entry: LogEntry) => Promise<unknown>;
  /** The site's origin, for the links in posts and replies. */
  origin: string;
  /** mirrorDecision: brings a post up to date after a stale press or a pre-pointer decision. */
  mirror: (request: EventRequest) => Promise<unknown>;
  /** Live. Rejects when Discord cannot answer. */
  isLeadership: (discordUserId: string) => Promise<boolean>;
  /** Tests only: how long that check may take (LEADERSHIP_CHECK_DEADLINE_MS). */
  leadershipDeadlineMs?: number;
  /**
   * Whether the host is a new host, for the private warning on Approve.
   * 'off': the feature is off. Rejects when it cannot be read.
   */
  newHost: (meetupMemberId: string) => Promise<'new' | 'not-new' | 'off'>;
  /**
   * Whether the host is banned or suspended, for the same private warning.
   * Rejects when it cannot be read.
   */
  standing: (request: RequestHost) => Promise<Standing>;
  /**
   * Who the presser is on Meetup, so that no leader is told this about
   * themselves. Rejects when it cannot be read.
   */
  viewerMeetupIds: (discordUserId: string) => Promise<ViewerMeetupIds>;
  /** Tests only: how long those reads may take (STANDING_DEADLINE_MS). */
  standingDeadlineMs?: number;
}

const STANDING_DEADLINE_MS = 5_000;

/** Sent with the Link Meetup Account button. */
export const UNLINKED_NUDGE =
  'Your Discord account is not linked to a Meetup account yet, so the request ' +
  'could not be made. Link it first, then run the command again.';

const ALREADY_MADE = (origin: string, request: EventRequest) =>
  `This request was already made (a repeated command): <${hostRequestUrl(origin, request.id)}>`;

const postDeps = (deps: DiscordRequestDeps): RequestPostDeps => ({
  store: deps.store,
  pastHostedCount: deps.pastHostedCount,
  alert: deps.alert,
  origin: deps.origin,
  mirror: deps.mirror,
});

/** The website's wording for a request whose start has passed; publishing would only fail. */
export const START_PASSED =
  'The start time has passed, so this can no longer be published. Deny it with a note to the host.';

/**
 * /meetup_request_event, inside discordCommandWrapper: the same row the
 * website's form makes, with the form's defaults for what the command does
 * not ask (19:00, 2 h, the standard description with a Host Tip, the
 * template's limits), tagged source 'discord'. A Community Host's request
 * is published at once, as on the website. Errors are thrown with the
 * website's fixed texts for the wrapper to show.
 */
export async function handleRequestCommand(
  deps: DiscordRequestDeps,
  interaction: CommandInteraction,
  input: { year: number; month: number; day: number; title: string },
): Promise<void> {
  // By the Discord account that asked, so both it and the linked Meetup
  // account are checked, before anyone is told to link one.
  const resolution = await deps.resolve({ discordUserId: interaction.user.id });
  if (resolution.kind === 'refused' && resolution.reason === 'not-linked') {
    await interaction.editReply({
      content: UNLINKED_NUDGE,
      components: [linkMeetupButtonRow()],
    });
    keepReplyVisible(interaction);
    return;
  }
  const tier = publishTier(resolution);
  if (resolution.kind === 'refused' || tier === 'not-a-host') {
    throw new Error('Your account cannot request events.');
  }
  const { meetupMemberId } = resolution;
  const pad = (n: number) => String(n).padStart(2, '0');
  const parsed = parseRequestForm(
    {
      title: input.title,
      day: `${input.year}-${pad(input.month)}-${pad(input.day)}`,
      time: DEFAULT_TIME,
      duration: DEFAULT_DURATION,
    },
    pacificDay(deps.now()),
  );
  if (parsed.ok === false) {
    const { errors } = parsed;
    throw new Error(errors.title ?? errors.day ?? 'The request is not valid.');
  }
  const form = parsed.value;
  const store = await deps.store();
  const already = async () =>
    store.findBySubmitToken(meetupMemberId, interaction.id);
  const sent = await already();
  if (sent !== undefined) {
    await interaction.editReply({ content: ALREADY_MADE(deps.origin, sent) });
    keepReplyVisible(interaction);
    return;
  }
  const regular = tier === 'regular';
  const capReached = () =>
    new Error(
      `You already have ${MAX_PENDING} requests waiting for approval. Wait for one to be reviewed before sending another.`,
    );
  if (regular && (await store.countPending(meetupMemberId)) >= MAX_PENDING) {
    throw capReached();
  }
  const made = await store.create(
    {
      meetupMemberId,
      discordUserId: interaction.user.id,
      hostName: Array.from(interaction.user.username || 'Host')
        .slice(0, 100)
        .join(''),
      tier,
      kind: 'fresh',
      sourceEventId: null,
      title: form.title,
      startLocal: `${form.day}T${form.time}`,
      submitToken: interaction.id,
      source: 'discord',
      ...freshSettings(tier, deps.tip(), form.duration),
    },
    // Counted again under the per-host lock: the check above can race.
    regular ? { maxPending: MAX_PENDING } : {},
  );
  if (made === 'full') {
    throw capReached();
  }
  const created = made;
  if (created === undefined) {
    // The same interaction landed twice at once; the other one made it.
    const raced = await already();
    if (raced === undefined) {
      throw new Error('The request could not be saved. Please try again.');
    }
    await interaction.editReply({ content: ALREADY_MADE(deps.origin, raced) });
    keepReplyVisible(interaction);
    return;
  }
  logger.info(`Request #${created.id} made from Discord`);

  let toPost: EventRequest = created;
  if (tier === 'promoted') {
    const outcome = await deps.publish(
      created.id,
      created.version,
      meetupMemberId,
    );
    if (outcome.code !== 'stale') {
      toPost = outcome.request;
    }
    if (outcome.code === 'published') {
      deps
        .alert(publishedAlert(created, outcome.request))
        .catch(() => undefined);
    }
  } else {
    deps.alert(newRequestAlert(deps.origin, created)).catch(() => undefined);
  }
  await postRequest(
    postDeps(deps),
    toPost,
    {
      send: async (payload) => {
        const message = await interaction.followUp(payload);
        return { id: message.id, channelId: message.channelId };
      },
    },
    // resolveHost read the count already unless the role decided.
    resolution.kind === 'host' ? resolution.hostedCount : undefined,
  );
}

/** Discord's own texts where the website's say "reload the queue". */
export const DISCORD_RESULT_MESSAGES = (
  origin: string,
): Partial<Record<DecisionCode, string>> => ({
  published: '✅ Approved and published on Meetup.',
  denied:
    '❌ Denied. The host sees your reason on their dashboard, and may also get it as a private Discord message.',
  failed: `⚠️ Approved, but publishing failed. Retry it on the website: <${queueUrl(origin)}>`,
  stale: 'Someone just acted on this request. Nothing was changed.',
  'still-publishing':
    'Meetup is slow to answer. The request stays "publishing"; this post is updated when it finishes.',
  'deny-slow':
    'The database is slow, so the deny may still save. This post is updated if it does.',
  'deny-event-exists':
    'This request’s event is on Meetup, so it was not denied. Finish it with Retry ' +
    `on the website, or delete it on Meetup first: <${queueUrl(origin)}>`,
});

function resultText(origin: string, code: DecisionCode): string {
  return DISCORD_RESULT_MESSAGES(origin)[code] ?? DECISION_MESSAGES[code];
}

/** The private warnings a leader gets on Approve, before anything is decided. */
export const NEW_HOST_WARNING =
  '**This is a new host.** Read what their co-hosts said before you approve.';
export const NEW_HOST_UNREADABLE =
  "We can't check whether this is a new host right now. Look at the request before you approve.";

const LOOK_FIRST = 'Look at the request before you approve.';
export const STANDING_WARNING = (labels: string[]) =>
  `**${labels.join('. ')}.** ${LOOK_FIRST}`;
/** Publishing refuses someone banned, so this one comes without "Approve anyway". */
export const STANDING_REFUSED = (labels: string[]) =>
  `**${labels.join('. ')}.** Their event can't be published while the ban is active, so nothing was approved.`;
/**
 * To a leader whose own request this may be: the same whatever is true. Sent
 * with the Link Meetup Account button.
 */
export const STANDING_LINK_FIRST =
  'Link your Meetup account to see whether this person is banned or suspended, ' +
  `then press Approve again. ${LOOK_FIRST}`;
export const STANDING_UNREADABLE = `We can't check whether this person is banned or suspended right now. ${LOOK_FIRST}`;

const readFailed = (what: string, error: unknown) =>
  logger.warn(
    `${what} read failed: ${error instanceof Error ? error.name : 'Error'}`,
  );

/** Whether the presser's own request it is. Rejects when that is not known. */
async function whoseRequest(
  deps: Pick<DiscordRequestDeps, 'viewerMeetupIds'>,
  request: RequestHost,
  discordUserId: string,
): Promise<'own' | 'maybe-own' | 'other'> {
  if (request.discordUserId === discordUserId) {
    return 'own';
  }
  const viewer = await deps.viewerMeetupIds(discordUserId);
  if (isOwnRequest(request, { discordUserId, meetupIds: viewer.all })) {
    return 'own';
  }
  return mayBeOwnRequest(request, { meetupId: viewer.linked })
    ? 'maybe-own'
    : 'other';
}

interface Warning {
  text: string;
  /** Approving would be refused, so it is not offered. */
  refused?: boolean;
  /** It asks them to link their Meetup account: the button comes with it. */
  link?: boolean;
}

/** What to say about a ban or suspension; undefined when there is neither. */
async function standingWarning(
  deps: DiscordRequestDeps,
  request: EventRequest,
  discordUserId: string,
): Promise<Warning | undefined> {
  try {
    return await withDeadline(
      deps.standingDeadlineMs ?? STANDING_DEADLINE_MS,
      async () => {
        // Not to a leader about themselves.
        const whose = await whoseRequest(deps, request, discordUserId);
        if (whose !== 'other') {
          return whose === 'own'
            ? undefined
            : { text: STANDING_LINK_FIRST, link: true };
        }
        const standing = await deps.standing(request);
        const labels = standingLabels(standing);
        if (standing.banned) {
          return { text: STANDING_REFUSED(labels), refused: true };
        }
        return labels.length === 0
          ? undefined
          : { text: STANDING_WARNING(labels) };
      },
    );
  } catch (error: unknown) {
    readFailed('Ban and suspension', error);
    // Never "fine": say it could not be checked.
    return { text: STANDING_UNREADABLE };
  }
}

/** What to say about a new host. Community Hosts are never one. */
async function newHostWarning(
  deps: DiscordRequestDeps,
  request: EventRequest,
): Promise<string | undefined> {
  if (request.tier !== 'regular') {
    return undefined;
  }
  try {
    return (await deps.newHost(request.meetupMemberId)) === 'new'
      ? NEW_HOST_WARNING
      : undefined;
  } catch (error: unknown) {
    readFailed('New host', error);
    // Never "not a new host": say it could not be checked.
    return NEW_HOST_UNREADABLE;
  }
}

/**
 * The warning to show instead of approving, or undefined to go on. Only for
 * a waiting request, and only to Leadership: for anyone else nothing about
 * the person is even read, and the shared service refuses them. After
 * "Approve anyway" (`warned`) only a ban still stops them.
 * 'leadership-unavailable': the check failed or took too long. The press
 * stops there: the service's own check could succeed a moment later, and a
 * leader would approve with no warning.
 */
async function warningBefore(
  deps: DiscordRequestDeps,
  request: EventRequest,
  discordUserId: string,
  warned: boolean,
): Promise<Warning | 'leadership-unavailable' | undefined> {
  if (request.status !== 'pending') {
    return undefined;
  }
  let leader: boolean;
  try {
    leader = await withDeadline(
      deps.leadershipDeadlineMs ?? LEADERSHIP_CHECK_DEADLINE_MS,
      () => deps.isLeadership(discordUserId),
    );
  } catch (error: unknown) {
    logger.warn(
      `Leadership check failed: ${error instanceof Error ? error.name : 'Error'}`,
    );
    return 'leadership-unavailable';
  }
  if (!leader) {
    return undefined;
  }
  const [standing, newHost] = await Promise.all([
    standingWarning(deps, request, discordUserId),
    warned ? undefined : newHostWarning(deps, request),
  ]);
  if (standing?.refused) {
    return standing;
  }
  const texts = [standing?.text, newHost].filter((text) => text !== undefined);
  return warned || texts.length === 0
    ? undefined
    : { text: texts.join('\n'), link: standing?.link };
}

async function decideFromDiscord(
  deps: DiscordRequestDeps,
  interaction: ButtonInteraction | ModalSubmitInteraction,
  action: 'approve' | 'deny',
  options: {
    reason?: string;
    /** Approve anyway: the request and the version its warning was made for. */
    warned?: { id: string; version: number };
  } = {},
): Promise<void> {
  const { reason, warned } = options;
  const id = warned?.id ?? requestIdFrom(interaction.customId);
  if (id === undefined) {
    throw new Error('This button does not belong to a request.');
  }
  const current = await (await deps.store()).get(id);
  if (current === undefined) {
    throw new Error('That request no longer exists.');
  }
  // As the website hides Approve for one: publishing would only fail.
  if (
    action === 'approve' &&
    current.status === 'pending' &&
    startHasPassed(current.startLocal, deps.now())
  ) {
    await interaction.followUp({ content: START_PASSED, ephemeral: true });
    return;
  }
  if (action === 'approve') {
    const checked = await warningBefore(
      deps,
      current,
      interaction.user.id,
      warned !== undefined,
    );
    if (checked === 'leadership-unavailable') {
      await interaction.followUp({
        content: resultText(deps.origin, 'leadership-unavailable'),
        ephemeral: true,
      });
      return;
    }
    if (checked !== undefined) {
      await interaction.followUp({
        content: checked.text,
        ephemeral: true,
        allowedMentions: { parse: [] },
        components: [
          new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
            new ButtonBuilder()
              .setLabel('Open the request')
              .setStyle(ButtonStyle.Link)
              .setURL(requestLinkUrl(deps.origin, id)),
            ...(checked.refused
              ? []
              : [
                  new ButtonBuilder()
                    .setLabel('Approve anyway')
                    .setStyle(ButtonStyle.Success)
                    .setCustomId(APPROVE_ANYWAY_ID(id, current.version)),
                ]),
          ),
          ...(checked.link ? [linkMeetupButtonRow()] : []),
        ],
      });
      // Nothing was decided, so there is nothing for the activity log.
      markActivityLogged(interaction);
      return;
    }
  }
  // The version read here is what the compare-and-set checks: a second
  // press after a decision (or the website deciding first) is stale.
  const outcome = await deps.decide({
    id,
    version: warned?.version ?? current.version,
    actor: interaction.user.id,
    action,
    ...(reason === undefined ? {} : { reason }),
  });
  await interaction.followUp({
    content: resultText(deps.origin, outcome.code),
    ephemeral: true,
  });
  if (outcome.code === 'stale') {
    // Someone else decided it (perhaps before the post was recorded): make
    // sure the post shows that decision. Idempotent and cheap; the leader
    // already has their answer, so a store blip here is only logged.
    try {
      const now = await (await deps.store()).get(id);
      if (now !== undefined) {
        deps.mirror(now).catch(() => undefined);
      }
    } catch (error: unknown) {
      logger.warn(
        `Could not re-read request #${id} after a stale press: ${error instanceof Error ? error.name : 'Error'}`,
      );
    }
  }
  // The service wrote the audit line; the wrapper's generic one is skipped.
  markActivityLogged(interaction);
}

/** The Approve button, inside discordCommandWrapper. */
export function handleApprovePress(
  deps: DiscordRequestDeps,
  interaction: ButtonInteraction,
): Promise<void> {
  return decideFromDiscord(deps, interaction, 'approve');
}

/**
 * Approve anyway, on the private warning: approves at the version the
 * warning was made for, with no second warning unless they are banned by now.
 * Inside discordCommandWrapper.
 */
export function handleApproveAnywayPress(
  deps: DiscordRequestDeps,
  interaction: ButtonInteraction,
): Promise<void> {
  const match = APPROVE_ANYWAY_ID_PATTERN.exec(interaction.customId);
  if (match === null) {
    return Promise.reject(
      new Error('This button does not belong to a request.'),
    );
  }
  return decideFromDiscord(deps, interaction, 'approve', {
    warned: { id: match[1], version: Number(match[2]) },
  });
}

/** To someone who is not told why: not in Leadership, or it may be about them. */
export const POSTED_REQUEST_REFUSED =
  "This request can't be approved. Nothing was created on Meetup.";

/**
 * Approve on a post from before the shared queue, which publishes by itself:
 * undefined when its host may host now, else what to answer instead. The
 * check publishing makes (publishTier); the reason only where the warning
 * above would give it.
 */
export async function postedRequestRefusal(
  deps: Pick<
    DiscordRequestDeps,
    'resolve' | 'isLeadership' | 'viewerMeetupIds'
  >,
  request: RequestHost,
  discordUserId: string,
): Promise<string | undefined> {
  let resolution: HostResolution;
  try {
    resolution = await deps.resolve({
      meetupMemberId: request.meetupMemberId,
      alsoDiscordId: request.discordUserId ?? undefined,
    });
  } catch (error: unknown) {
    readFailed('Host', error);
    return PUBLISH_FAILURES.tierUnknown;
  }
  if (publishTier(resolution) !== 'not-a-host') {
    return undefined;
  }
  try {
    if (
      resolution.kind === 'refused' &&
      resolution.reason === 'banned' &&
      (await withDeadline(LEADERSHIP_CHECK_DEADLINE_MS, () =>
        deps.isLeadership(discordUserId),
      )) &&
      (await whoseRequest(deps, request, discordUserId)) === 'other'
    ) {
      return STANDING_REFUSED(['Banned']);
    }
  } catch (error: unknown) {
    readFailed('Leadership or own request', error);
  }
  return POSTED_REQUEST_REFUSED;
}

/**
 * The Deny button: the reason modal, shown at once (a modal must be the
 * interaction's first response). Permission is checked on submit.
 */
export async function showDenyModal(
  interaction: ButtonInteraction,
): Promise<void> {
  const id = requestIdFrom(interaction.customId);
  if (id === undefined) {
    throw new Error('This button does not belong to a request.');
  }
  await interaction.showModal(
    new ModalBuilder()
      .setTitle('Deny this request')
      .setCustomId(DENY_ID(id))
      .addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId(DENY_REASON_FIELD)
            .setLabel('Reason (the host sees it)')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setMaxLength(DENY_REASON_MAX),
        ),
      ),
  );
}

/** The reason modal's submit, inside discordCommandWrapper. */
export function handleDenySubmit(
  deps: DiscordRequestDeps,
  interaction: ModalSubmitInteraction,
): Promise<void> {
  return decideFromDiscord(deps, interaction, 'deny', {
    reason: interaction.fields.getTextInputValue(DENY_REASON_FIELD),
  });
}
