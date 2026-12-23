import { Logger } from 'tslog';

import { alertText } from '../helpers/discordLogger.js';
import { neutralizeMentions } from '../helpers/neutralizeMentions.js';

const logger = new Logger({ name: 'cohostMessages' });

export type CohostNews =
  | 'volunteered'
  | 'withdrawn'
  | 'accepted'
  | 'declined'
  | 'commented'
  | 'stepped-down'
  | 'removed';

export interface CohostMessageDeps {
  /** undefined when their Meetup has no linked Discord. */
  discordIdFor: (meetupId: string) => Promise<string | undefined>;
  send: (discordId: string, text: string) => Promise<unknown>;
  /** True the first time in 10 minutes for this key. */
  firstInAWhile: (key: string) => Promise<boolean>;
}

/** What one person can do over and over: once in a while is enough. */
const HELD_BACK: ReadonlySet<CohostNews> = new Set<CohostNews>([
  'volunteered',
  'withdrawn',
  'commented',
]);

/** The event and the link, nothing more: never a note, a comment or a name. */
const TEXTS: Record<CohostNews, (event: string, link: string) => string> = {
  volunteered: (event, link) =>
    `Someone volunteered to co-host ${event}. See their request: ${link}`,
  withdrawn: (event, link) =>
    `Someone took back their request to co-host ${event}. See the request: ${link}`,
  accepted: (event, link) =>
    `You are now a co-host of ${event}. See your request: ${link}`,
  declined: (event, link) =>
    `A host answered your request to co-host ${event}. See the answer: ${link}`,
  commented: (event, link) =>
    `There is a new comment on a request to co-host ${event}. Read it here: ${link}`,
  'stepped-down': (event, link) =>
    `A co-host stepped down from ${event}. See the request: ${link}`,
  removed: (event, link) =>
    `You are no longer a co-host of ${event}. See your request: ${link}`,
};

/** Hosts type the title: one line, shown as typed, pinging nobody. */
const quoted = (title: string) =>
  `"${neutralizeMentions(alertText(title.replace(/\s+/g, ' ').trim().slice(0, 200)))}"`;

/**
 * A direct message to each of these members. Never throws and never holds
 * up the page: a closed inbox or no linked Discord is only logged, without
 * ids. HELD_BACK news: one message every 10 minutes per reader, event,
 * person acting and kind, and none when that cannot be told. Not per
 * request: volunteering again makes a new one.
 */
export async function tellCohosts(
  deps: CohostMessageDeps,
  news: CohostNews,
  event: { id: string; title: string },
  requestUrl: string,
  toMemberIds: string[],
  actorId: string,
): Promise<void> {
  const text = TEXTS[news](quoted(event.title), requestUrl);
  await Promise.all(
    [...new Set(toMemberIds)].map(async (memberId) => {
      try {
        const discordId = await deps.discordIdFor(memberId);
        if (discordId === undefined) {
          logger.info(`Co-host message (${news}) not sent: no linked Discord`);
          return;
        }
        if (
          HELD_BACK.has(news) &&
          !(await deps.firstInAWhile(
            `${news}-${event.id}-${actorId}-${discordId}`,
          ))
        ) {
          return;
        }
        await deps.send(discordId, text);
      } catch (error: unknown) {
        // Only the name: a message may carry an id.
        logger.warn(
          `Co-host message (${news}) not sent: ${error instanceof Error ? error.name : 'Error'}`,
        );
      }
    }),
  );
}
