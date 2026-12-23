import dayjs from 'dayjs';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  MessageActionRowComponentBuilder,
} from 'discord.js';
import { Logger } from 'tslog';

import { DASHBOARD_BASE } from '../reports/dashboardPaths.js';
import {
  EventRequest,
  PostgresEventRequestRepository,
} from '../repositories/postgresEventRequestRepository.js';
import { GUEST_HOST_EVENT_DESCRIPTION } from '../../templates/createEventTemplate.js';
import { LogEntry, alertText } from '../helpers/discordLogger.js';

const logger = new Logger({ name: 'requestPost' });

const REQUEST_ID = '([1-9][0-9]{0,17})';
/** A whole string that is a request id. */
export const REQUEST_ID_ONLY = new RegExp(`^${REQUEST_ID}$`);
export const APPROVE_ID = (id: string) => `request-approve:${id}`;
export const DENY_ID = (id: string) => `request-deny:${id}`;
/**
 * Approve anyway, on the private warning about a new host. It carries the
 * version the warning was made for: a request changed since is stale.
 */
export const APPROVE_ANYWAY_ID = (id: string, version: number) =>
  `request-approve-anyway:${id}:${version}`;
export const APPROVE_ANYWAY_ID_PATTERN = new RegExp(
  `^request-approve-anyway:${REQUEST_ID}:([1-9][0-9]{0,8})$`,
);
export const APPROVE_ID_PATTERN = new RegExp(`^request-approve:${REQUEST_ID}$`);
export const DENY_ID_PATTERN = new RegExp(`^request-deny:${REQUEST_ID}$`);

/** The request id a button or modal custom id names; undefined for anything else. */
export function requestIdFrom(customId: string): string | undefined {
  const match =
    APPROVE_ID_PATTERN.exec(customId) ?? DENY_ID_PATTERN.exec(customId);
  return match?.[1];
}

/**
 * The Approve and Deny buttons of a request's post, and the Dashboard link
 * button. Disabled applies to Approve and Deny only: the link stays live on
 * a decided post. A link button sends no interaction (it has a URL and no
 * custom id), so the button handlers never see it.
 */
export function requestButtons(
  id: string,
  disabled: boolean,
  origin: string,
): ActionRowBuilder<MessageActionRowComponentBuilder> {
  const approve = new ButtonBuilder()
    .setLabel('Approve')
    .setEmoji('✅')
    .setStyle(ButtonStyle.Success)
    .setCustomId(APPROVE_ID(id))
    .setDisabled(disabled);
  const deny = new ButtonBuilder()
    .setLabel('Deny')
    .setEmoji('✖️')
    .setStyle(ButtonStyle.Danger)
    .setCustomId(DENY_ID(id))
    .setDisabled(disabled);
  const dashboard = new ButtonBuilder()
    .setLabel('Dashboard')
    .setStyle(ButtonStyle.Link)
    .setURL(requestLinkUrl(origin, id));
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    approve,
    deny,
    dashboard,
  );
}

/** The host's page for a request. */
export const hostRequestUrl = (origin: string, id: string) =>
  `${origin}/host/requests/${id}`;
/**
 * The post's Dashboard button: one public address that sends staff to the
 * queue and the host to their request (src/web/publicRoutes.ts). Only an id
 * matching REQUEST_ID goes in; anything else throws.
 */
export function requestLinkUrl(origin: string, id: string): string {
  if (!REQUEST_ID_ONLY.test(id)) {
    throw new Error('requestLinkUrl: not a request id');
  }
  return `${origin}/requests/${id}`;
}
/** The leadership queue. */
export const queueUrl = (origin: string) =>
  `${origin}${DASHBOARD_BASE}/hosts/requests`;

/** The Host Tip line a regular host's description starts with; group 1 is the tip. */
export const TIP_LINE = /^💡 Host Tip: (.*) 💡\n\n/u;

const whenLabel = (startLocal: string) =>
  dayjs(startLocal).format('ddd, MMM D, YYYY [at] h:mm A');

/** The new-request alert for #meetup-bot-alerts: plain text, no mentions, markdown escaped. */
export function newRequestAlert(
  origin: string,
  request: EventRequest,
): LogEntry {
  return {
    title: 'New host event request',
    description: `Review it at ${queueUrl(origin)}`,
    fields: [
      { name: 'Host', value: alertText(request.hostName), inline: true },
      { name: 'When', value: whenLabel(request.startLocal), inline: true },
      { name: 'Title', value: alertText(request.title) },
    ],
  };
}

/** Who asked: a mention when the Discord account is known, else the stored name. */
function requester(request: EventRequest): string {
  return request.discordUserId !== null
    ? `<@${request.discordUserId}>`
    : alertText(request.hostName);
}

function durationLabel(duration: string): string {
  const m = /^PT(\d+)H(?:(\d+)M)?$/.exec(duration);
  const hours = Number(m?.[1] ?? 0);
  const minutes = Number(m?.[2] ?? 0);
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

/** The description and limits in one phrase, so a leader sees what approving publishes. */
function settingsLabel(request: EventRequest): string {
  const body = request.description.replace(TIP_LINE, '');
  const description =
    request.kind === 'copy'
      ? "description from the host's event"
      : body === GUEST_HOST_EVENT_DESCRIPTION
        ? 'standard description'
        : "host's own description";
  const guests = `${request.guestLimit} guest${request.guestLimit === 1 ? '' : 's'}`;
  return `${description} and RSVP limits (${request.rsvpLimit}, ${guests})`;
}

/**
 * The public request post: today's format (requester, Meetup id, hosted
 * count, date, title, tip) plus what the defaults are and the request
 * number. No address: the Dashboard button carries it, so the channel sees
 * no raw links. `hostedCount` undefined omits its line.
 */
export function requestPostContent(
  request: EventRequest,
  hostedCount: number | undefined,
  options: { decided?: boolean } = {},
): string {
  const [day, time] = request.startLocal.split('T');
  const tip = TIP_LINE.exec(request.description)?.[1];
  const lines = [
    `❗${requester(request)} is requesting the creation of a new Meetup event.❗`,
    `**Meetup User ID**: ${request.meetupMemberId}`,
    ...(hostedCount === undefined
      ? []
      : [`**Number of hosted events**: ${hostedCount}`]),
    `**Event Date**: ${day}`,
    `**Event Title**: ${alertText(request.title)}`,
    `**Starts**: ${dayjs(`2000-01-01T${time}`).format('h:mm A')} for ${durationLabel(request.duration)} · ${settingsLabel(request)}`,
    `**Request**: #${request.id}`,
    ``,
    ...(tip === undefined ? [] : [`💡 **Host Tip**: ${tip} 💡`]),
    `Please reach out to us if you have any questions while setting up your event.`,
    ...(options.decided ? [] : [`Organizers, please approve or deny below:`]),
  ];
  return lines.join('\n');
}

/** The most of a deny reason the post shows; the host's page has all of it. */
export const POST_REASON_MAX = 200;

function shortReason(reason: string): string {
  const chars = Array.from(alertText(reason));
  return chars.length <= POST_REASON_MAX
    ? chars.join('')
    : `${chars.slice(0, POST_REASON_MAX).join('')} … (the full reason is on the website)`;
}

/**
 * Who decided: the host themself (a promoted host's publish records their
 * own Meetup id as the actor), else a leader (a Discord id, mentioned
 * without a ping). Those are the only two actors a decision records.
 */
function decider(request: EventRequest): {
  kind: 'self' | 'leader';
  text: string;
} {
  const by = request.decidedBy ?? '';
  return by === request.meetupMemberId
    ? { kind: 'self', text: alertText(request.hostName) }
    : { kind: 'leader', text: `<@${by}>` };
}

/** A post with one of these carries its final outcome; nothing is appended after. */
const FINAL_MARKS = [
  '\n✅ Request approved by',
  '\n✅ Published by',
  '\n❌ Request denied by',
];
/** The failed line may be followed by a final outcome (Retry, Resolve, Deny), but never by itself again. */
const FAILED_MARK = '\n⚠️ Approved by';

/** The outcome line appended to the post, or undefined while the request is open. */
export function decisionLine(request: EventRequest): string | undefined {
  switch (request.status) {
    case 'published': {
      const by = decider(request);
      const link = request.eventUrl
        ? `\nLink to event: <${request.eventUrl}>`
        : '';
      return by.kind === 'self'
        ? `✅ Published by ${by.text}.${link}`
        : `✅ Request approved by ${by.text}.${link}`;
    }
    case 'denied':
      return (
        `❌ Request denied by ${decider(request).text}.` +
        `\nReason: ${shortReason(request.denyReason ?? '')}`
      );
    case 'failed':
      return `⚠️ Approved by ${decider(request).text}, but publishing failed; leadership is retrying on the website.`;
    default:
      return undefined;
  }
}

/** Where a post goes: a channel's send, or an interaction's public follow-up. */
export interface PostTarget {
  send: (payload: {
    content: string;
    components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
    allowedMentions: { parse: [] };
  }) => Promise<{ id: string; channelId: string }>;
}

export interface RequestPostDeps {
  store: () => Promise<Pick<PostgresEventRequestRepository, 'setDiscordPost'>>;
  /** PAST events hosted by the member (organizer read); may throw. */
  pastHostedCount: (meetupMemberId: string) => Promise<number>;
  /** #meetup-bot-alerts, plain; fire and forget. */
  alert: (entry: LogEntry) => Promise<unknown>;
  origin: string;
  /**
   * mirrorDecision, for a request decided between the send and the pointer
   * write (a decision made then found no post to edit). Fire and forget.
   */
  mirror?: (request: EventRequest) => Promise<unknown>;
}

/** A Community Host's published event, for #meetup-bot-alerts: plain text, markdown escaped. */
export function publishedAlert(
  created: EventRequest,
  published: EventRequest,
): LogEntry {
  return {
    title: 'Community Host published an event',
    description: published.eventUrl ?? '',
    fields: [
      { name: 'Host', value: alertText(created.hostName), inline: true },
      { name: 'When', value: whenLabel(created.startLocal), inline: true },
      { name: 'Title', value: alertText(created.title) },
    ],
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}

/**
 * Posts a request's message and records where it went. A request already
 * decided (a promoted host's own publish) posts with its outcome and no
 * live buttons. Never throws: a failure is logged and alerted, and the
 * request stands without a post.
 */
export async function postRequest(
  deps: RequestPostDeps,
  request: EventRequest,
  target: PostTarget,
  knownHostedCount?: number,
): Promise<void> {
  let hostedCount = knownHostedCount;
  if (hostedCount === undefined) {
    try {
      hostedCount = await deps.pastHostedCount(request.meetupMemberId);
    } catch (error: unknown) {
      logger.warn(`Hosted count unavailable for the post: ${errorName(error)}`);
    }
  }
  const outcome = decisionLine(request);
  const decided = outcome !== undefined;
  const content =
    requestPostContent(request, hostedCount, { decided }) +
    (decided ? `\n${outcome}` : '');
  const alert = (title: string, description: string) =>
    deps.alert({ title, description }).catch(() => undefined);
  let sent: { id: string; channelId: string };
  try {
    sent = await target.send({
      content,
      components: [requestButtons(request.id, decided, deps.origin)],
      allowedMentions: { parse: [] },
    });
  } catch (error: unknown) {
    logger.warn(`Request post failed for #${request.id}: ${errorName(error)}`);
    void alert(
      'Host request post failed',
      `Could not post request #${request.id} to Discord (${errorName(error)}). ` +
        'The request itself is saved; decide it on the website.',
    );
    return;
  }
  let recorded: EventRequest | undefined;
  try {
    recorded = await (
      await deps.store()
    ).setDiscordPost(request.id, sent.channelId, sent.id);
  } catch (error: unknown) {
    logger.warn(
      `Request post not recorded for #${request.id}: ${errorName(error)}`,
    );
    void alert(
      'Host request post not recorded',
      `Request #${request.id} was posted in Discord but the post was not recorded ` +
        `(${errorName(error)}), so its buttons will not be updated by a decision made on the website.`,
    );
    return;
  }
  // Decided on the website while the post was going out: that decision
  // found no post to edit, so it is shown now.
  // A post sent already decided (a promoted host's own publish) carries its
  // line; nothing to add.
  if (
    !decided &&
    recorded !== undefined &&
    decisionLine(recorded) !== undefined
  ) {
    deps.mirror?.(recorded).catch((error: unknown) => {
      logger.warn(`Request post mirror threw: ${errorName(error)}`);
    });
  }
}

export interface MirrorDeps {
  getClient: () => Client | undefined;
  alert: (entry: LogEntry) => Promise<unknown>;
  /** The site's origin, for the Dashboard button. */
  origin: string;
}

/**
 * Shows a decision on the request's Discord post: the outcome line is
 * appended and Approve and Deny disabled (the Dashboard link stays live). Nothing to do without a post. Any
 * failure (bot offline, message deleted, no access) is logged and alerted;
 * the decision itself is already recorded and never rolled back.
 */
export async function mirrorDecision(
  deps: MirrorDeps,
  request: EventRequest,
): Promise<void> {
  const post = request.discordPost;
  const line = decisionLine(request);
  if (post === null || line === undefined) {
    return;
  }
  const failed = (why: string) => {
    logger.warn(`Request post mirror failed for #${request.id}: ${why}`);
    deps
      .alert({
        title: 'Host request post not updated',
        description:
          `Could not update the Discord post for request #${request.id} (${why}). ` +
          'The decision is recorded; the post still shows its buttons.',
      })
      .catch(() => undefined);
  };
  const client = deps.getClient();
  if (!client) {
    failed('bot offline');
    return;
  }
  try {
    const channel = await client.channels.fetch(post.channelId);
    if (!channel?.isTextBased()) {
      failed('channel missing');
      return;
    }
    const message = await channel.messages.fetch(post.messageId);
    if (
      FINAL_MARKS.some((mark) => message.content.includes(mark)) ||
      (request.status === 'failed' && message.content.includes(FAILED_MARK))
    ) {
      return;
    }
    await message.edit({
      content: `${message.content}\n${line}`,
      components: [requestButtons(request.id, true, deps.origin)],
      allowedMentions: { parse: [] },
    });
  } catch (error: unknown) {
    failed(errorName(error));
  }
}
