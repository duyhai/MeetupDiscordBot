import { Logger } from 'tslog';

import { alertText } from '../helpers/discordLogger.js';
import { neutralizeMentions } from '../helpers/neutralizeMentions.js';

const logger = new Logger({ name: 'cohostMessages' });

export type CohostNews =
  | 'volunteered'
  | 'withdrawn'
  | 'accepted'
  | 'finished'
  | 'declined'
  | 'commented'
  | 'stepped-down'
  | 'removed'
  | 'feedback-asked'
  | 'feedback-reminder'
  | 'note-left'
  | 'request-reminder';

/** News about a co-host request. The other kinds have their own senders. */
export type RequestNews = Exclude<
  CohostNews,
  'feedback-asked' | 'feedback-reminder' | 'note-left' | 'request-reminder'
>;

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
  finished: (event, link) =>
    `Meetup now lists the new co-host of ${event}, so their request is done. See the request: ${link}`,
  declined: (event, link) =>
    `A host answered your request to co-host ${event}. See the answer: ${link}`,
  commented: (event, link) =>
    `There is a new comment on a request to co-host ${event}. Read it here: ${link}`,
  'stepped-down': (event, link) =>
    `A co-host stepped down from ${event}. See the request: ${link}`,
  removed: (event, link) =>
    `You are no longer a co-host of ${event}. See your request: ${link}`,
  'feedback-asked': (event, link) =>
    `How did co-hosting go at ${event}? It is one question, and only leadership sees your answer: ${link}`,
  'feedback-reminder': (event, link) =>
    `Leadership would still like to know how co-hosting went at ${event}. It takes under a minute: ${link}`,
  'note-left': (event, link) =>
    `A host you worked with left you a note about ${event}. Read it here: ${link}`,
  'request-reminder': (event, link) =>
    `Someone is still waiting to hear if they can co-host ${event}. Requests close 1 day before the event. Answer here: ${link}`,
};

const characters = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** At most `max` long, and never cut inside an emoji. */
function cutAt(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  let end = 0;
  for (const { index, segment } of characters.segment(text)) {
    if (index + segment.length > max) {
      break;
    }
    end = index + segment.length;
  }
  return text.slice(0, end);
}

/** Hosts type the title: one line, cut at `max`, shown as typed, pinging nobody. */
export const safeTitle = (title: string, max: number) =>
  neutralizeMentions(alertText(cutAt(title.replace(/\s+/g, ' ').trim(), max)));
/** As the direct messages show a title. */
export const shownTitle = (title: string) => safeTitle(title, 200);
const quoted = (title: string) => `"${shownTitle(title)}"`;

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

/**
 * One message to one host about one event they are asked about: the event
 * and a link, never who it is about. With several asks (two new hosts at
 * one event) the link is Home, where each has its row. That row is the ask
 * itself, so a host with no linked Discord, or a closed inbox, misses only
 * this pointer; it is logged as for every other message here.
 */
export async function tellAboutFeedback(
  deps: CohostMessageDeps,
  news: 'feedback-asked' | 'feedback-reminder',
  asks: { id: string; eventId: string; eventTitle: string; askedId: string }[],
  links: { ask: (askId: string) => string; home: string },
): Promise<void> {
  if (asks.length === 0) {
    return;
  }
  const [first] = asks;
  await tellCohosts(
    deps,
    news,
    { id: first.eventId, title: first.eventTitle },
    asks.length === 1 ? links.ask(first.id) : links.home,
    [first.askedId],
    '',
  );
}
