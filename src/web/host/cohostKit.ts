import { Response } from 'express';
import { Logger } from 'tslog';

import type { ChangeHostsDeps } from '../../lib/hostingPath/changeHosts.js';
import type { CohostNews } from '../../lib/hostingPath/cohostMessages.js';
import {
  COHOST_TEXT_MAX,
  VolunteerFacts,
} from '../../lib/hostingPath/cohostRules.js';
import { HostEvent, pacificDay } from '../../lib/hosts/hostEvents.js';
import type { PostgresCohostRepository } from '../../lib/repositories/postgresCohostRepository.js';
import { html, pageLink } from '../html.js';
import { dateLabel, hostPage, timeLabel } from './hostPageKit.js';
import { HOST_BASE } from './hostSession.js';
import { COHOST_PAGE } from './pathPage.js';

const logger = new Logger({ name: 'hostDashboard' });

/** Said at every box for a note. Whoever writes one has to know this first. */
export const NOTE_READERS =
  "The event's hosts and the 1.5 Leadership Team can read this.";

/** "asked today", "asked yesterday", "asked 3 days ago", in Pacific calendar days. */
export function askedAgo(then: Date, now: Date): string {
  const [from, to] = [then, now].map((time) => Date.parse(pacificDay(time)));
  const days = Math.max(0, Math.round((to - from) / 86_400_000));
  if (days === 0) {
    return 'asked today';
  }
  return days === 1 ? 'asked yesterday' : `asked ${days} days ago`;
}

/** Every read rejects when it cannot answer, except `facts` (undefined per fact). */
export interface CohostPageDeps {
  store: () => Promise<
    Pick<
      PostgresCohostRepository,
      | 'openings'
      | 'setOpening'
      | 'forEvents'
      | 'forMember'
      | 'volunteer'
      | 'get'
      | 'close'
      | 'comments'
      | 'answer'
      | 'addComment'
      | 'claim'
      | 'finish'
      | 'recordHostChange'
      | 'takeBackHostChange'
      | 'hostChangesAfter'
      | 'saveBaseline'
      | 'acceptAsIs'
    >
  >;
  /** Changing an event's hosts on Meetup. Its `read` is always fresh. */
  hosts: Omit<ChangeHostsDeps, 'store' | 'now' | 'mayCohost'>;
  /** Discord messages (tellCohosts); announceNews calls it. */
  tell: (
    news: CohostNews,
    event: { id: string; title: string },
    requestId: string,
    toMemberIds: string[],
    actorId: string,
  ) => Promise<void>;
  /** The group's upcoming events, at most 5 minutes old. */
  upcoming: () => Promise<HostEvent[]>;
  facts: (memberId: string, isHost: boolean) => Promise<VolunteerFacts>;
  /**
   * Whether the host pages open for this member (isSiteHost), as
   * loadRequest asks of the session.
   */
  isSiteHost: (memberId: string) => Promise<boolean>;
  /** Counted events each hosted. */
  hostedCounts: (memberIds: string[]) => Promise<Map<string, number>>;
  attended: (memberId: string) => Promise<number>;
  /** Holds the Leadership role in Discord right now. */
  isLeadership: (discordUserId: string) => Promise<boolean>;
  now: () => Date;
  /** Tests only. */
  deadlineMs?: number;
}

export const COHOST_PATHS = {
  volunteer: `${COHOST_PAGE}/volunteer`,
  request: `${COHOST_PAGE}/request`,
  withdraw: `${COHOST_PAGE}/withdraw`,
  comment: `${COHOST_PAGE}/comment`,
  stepDown: `${COHOST_PAGE}/step-down`,
  accept: `${HOST_BASE}/cohost/accept`,
  retry: `${HOST_BASE}/cohost/retry`,
  remove: `${HOST_BASE}/cohost/remove`,
  confirm: `${HOST_BASE}/cohost/confirm`,
  decline: `${HOST_BASE}/cohost/decline`,
} as const;

export const requestLink = (id: string, result?: string) =>
  pageLink(COHOST_PATHS.request, { id, result });

/** One form field as a string; a missing or repeated field is ''. */
export function field(body: unknown, name: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
}

/** Plain text as sent: no control characters but line breaks, no space around it. */
export const plainText = (value: string) =>
  value
    .replace(/\r\n?/g, '\n')

    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .trim();

/** In code points, as the store counts. */
export const tooLong = (text: string) =>
  Array.from(text).length > COHOST_TEXT_MAX;
export const TOO_LONG = html`<span class="field-error"
  >Please use up to ${COHOST_TEXT_MAX} characters.</span
>`;

export const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

export const isHostOf = (event: HostEvent, memberId: string) =>
  event.hosts.some((h) => h.id === memberId);

/** Like unavailable(), for our own store. */
export function storeUnavailable(res: Response, error: unknown) {
  logger.warn(
    `Co-host store failed: ${error instanceof Error ? error.name : 'Error'}`,
  );
  hostPage(res, {
    title: 'Unavailable',
    status: 503,
    body: html`<div class="card">
      <h1>Unavailable</h1>
      <p>
        Co-hosting can't be read or saved right now. Please try again in a few
        minutes.
      </p>
    </div>`,
  });
}

export const whenAndWhere = (event: HostEvent) =>
  html`${dateLabel(event.dateTime)},
  ${timeLabel(event.dateTime)}${event.city ? html`, ${event.city}` : ''}`;
