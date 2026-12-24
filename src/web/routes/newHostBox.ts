import dayjs from 'dayjs';

import type { EventRequest } from '../../lib/repositories/postgresEventRequestRepository.js';
import { feedbackGoneBefore } from '../../lib/hostingPath/feedbackKept.js';
import { ASK_WITHIN_DAYS } from '../../lib/hostingPath/feedbackTick.js';
import type { HostRecord, NewHosts } from '../../lib/hostingPath/newHost.js';
import {
  DASHBOARD_PATHS,
  dashboardPath,
} from '../../lib/reports/dashboardPaths.js';
import {
  ASK_AGAIN_MAX,
  ASK_AGAIN_UNTIL_DAYS,
  FEEDBACK_KEPT_MONTHS,
  FeedbackAsk,
} from '../../lib/repositories/postgresFeedbackRepository.js';
import { tz } from '../../util/timezone.js';
import { comfortBadge } from '../comfort.js';
import { askedAgo } from '../host/cohostKit.js';
import { SafeHtml, html, localUrl, memberText } from '../html.js';
import { memberLink } from '../links.js';
import { pacificDate } from '../pageKit.js';

/**
 * A request that can carry the New host mark: a guest host's (regular
 * tier), still open. The queue and staff Home both ask this.
 */
export const canBeMarked = (
  r: Pick<EventRequest, 'tier' | 'status'>,
): boolean =>
  r.tier === 'regular' && r.status !== 'published' && r.status !== 'denied';

/**
 * The viewer's own request: by the Discord account on it, by their Meetup
 * id, or by a Meetup id they sent another request as (`sentAs`: they have
 * used a second Discord account). Nothing about the viewer is read, in the
 * queue or on Home.
 */
export const isOwnRequest = (
  r: Pick<EventRequest, 'discordUserId' | 'meetupMemberId'>,
  viewer: {
    discordUserId: string;
    meetupId: string | undefined;
    sentAs?: string[];
  },
): boolean =>
  r.discordUserId === viewer.discordUserId ||
  (viewer.sentAs?.includes(r.meetupMemberId) ?? false) ||
  (viewer.meetupId !== undefined && r.meetupMemberId === viewer.meetupId);

/**
 * Whether a request may be the viewer's own without us knowing: they have
 * no linked Meetup account, and no Discord account was saved on it. What
 * was said about its host is then neither read nor shown.
 */
export const mayBeOwnRequest = (
  r: Pick<EventRequest, 'discordUserId'>,
  viewer: { meetupId: string | undefined },
): boolean => viewer.meetupId === undefined && r.discordUserId === null;

/**
 * How a leader with no linked Meetup account links one. Without it they
 * cannot be told apart from the person an answer is about. Only the way in
 * Discord: the host site refuses an unlinked person who never hosted.
 */
export const HOW_TO_LINK = html`Press Verify (Link Meetup Account) in our
Discord server, then reload this page.`;

/** In place of the answers on such a request, whether or not there are any. */
export const LINK_TO_READ = html`<p class="note">
  Link your Meetup account to see what co-hosts said here. ${HOW_TO_LINK}
</p>`;

export const NEW_HOST_BADGE = html`<span class="badge info">New host</span>`;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What was asked about this person, for the box. 'unavailable': the store
 * could not be read, which is never shown as "No answer yet" or "Not asked".
 */
export interface FeedbackOnCard {
  asks: FeedbackAsk[] | 'unavailable';
  csrf: string;
  now: Date;
  /** Where an Ask button comes back to; left out, the requests queue. */
  returnTo?: 'new-hosts';
}

interface BoxEvent {
  eventId: string;
  title: string;
  dateTime: string;
  /** The other hosts. */
  others: string[];
  /** From the hosting record, so its hosts are known and can be asked. */
  known: boolean;
}

const shortDay = (date: Date) => tz(dayjs(date)).format('MMM D');

function sinceAsked(ask: FeedbackAsk, now: Date): string {
  if (ask.closesAt <= now) {
    return `closed ${shortDay(ask.closesAt)}`;
  }
  if (ask.toldAt === null) {
    return 'not messaged yet';
  }
  const reminded = ask.remindedAt === null ? '' : ', reminded once';
  let again = '';
  if (ask.askedAgain === 1) {
    again = ', asked again once';
  } else if (ask.askedAgain > 1) {
    again = ', asked again twice';
  }
  return `${askedAgo(ask.toldAt, now)}${reminded}${again}`;
}

/**
 * The events a new host co-hosted, newest first, and with whom; with
 * `feedback`, also what each co-host answered when asked how it went, and
 * who has not. `asOf` is when the record was last pulled: the card's hosted
 * count is live, this is not, and the date says so. Without a record
 * (`record` undefined: it could not be read) only what was asked is listed.
 *
 * Leadership only: the caller checks, and passes nothing for anyone else.
 */
export function newHostBox(
  memberId: string,
  record: HostRecord | undefined,
  names: NewHosts['names'],
  asOf: Date | undefined,
  feedback?: FeedbackOnCard,
  /** bare: only the events, for a page that has its own heading and notes. */
  options: { bare?: boolean } = {},
): SafeHtml {
  const asks = Array.isArray(feedback?.asks) ? feedback.asks : [];
  const readable = feedback !== undefined && feedback.asks !== 'unavailable';
  const who = (id: string) =>
    memberLink({ id, name: names.get(id) ?? 'a member' });
  const list = (ids: string[]) =>
    ids.map((id, i) => html`${i === 0 ? '' : ', '}${who(id)}`);

  const fromRecord: BoxEvent[] = (record?.hosted ?? [])
    .map(({ eventId, title, dateTime, hostIds }) => ({
      eventId,
      title,
      dateTime,
      others: [...new Set(hostIds)].filter((id) => id !== memberId),
      known: true,
    }))
    // Past the new host stage only what was asked about is listed: nobody
    // is chased over an old event.
    .filter(
      (event) =>
        record?.newHost === true ||
        asks.some((ask) => ask.eventId === event.eventId),
    );
  const listed = new Set(fromRecord.map((event) => event.eventId));
  const askedOnly = new Map<string, BoxEvent>();
  asks
    .filter((ask) => !listed.has(ask.eventId))
    .forEach((ask) => {
      const event = askedOnly.get(ask.eventId) ?? {
        eventId: ask.eventId,
        title: ask.eventTitle,
        dateTime: ask.eventAt.toISOString(),
        others: [],
        known: false,
      };
      event.others.push(ask.askedId);
      askedOnly.set(ask.eventId, event);
    });
  const events = [...fromRecord, ...askedOnly.values()].sort((a, b) =>
    b.dateTime.localeCompare(a.dateTime),
  );

  const askButton = (event: BoxEvent, askedId: string, label: string) => {
    if (feedback === undefined || !event.known) {
      return '';
    }
    return html`<form
      method="post"
      action="${localUrl(dashboardPath(DASHBOARD_PATHS.feedbackAsk))}"
    >
      <input type="hidden" name="_csrf" value="${feedback.csrf}" />
      <input type="hidden" name="event" value="${event.eventId}" />
      <input type="hidden" name="about" value="${memberId}" />
      <input type="hidden" name="asked" value="${askedId}" />
      ${
        feedback.returnTo === undefined
          ? ''
          : html`<input
              type="hidden"
              name="from"
              value="${feedback.returnTo}"
            />`
      }
      <button type="submit" class="ghost">${label}</button>
    </form>`;
  };

  /** Too long ago to say who was asked: those rows are deleted. */
  const isGone = (event: BoxEvent) =>
    feedback !== undefined &&
    new Date(event.dateTime) < feedbackGoneBefore(feedback.now);
  const wasAsked = (event: BoxEvent, askedId: string) =>
    asks.some((a) => a.eventId === event.eventId && a.askedId === askedId);

  const answerRow = (event: BoxEvent, askedId: string): SafeHtml | '' => {
    if (feedback === undefined || !readable) {
      return '';
    }
    const ask = asks.find(
      (a) => a.eventId === event.eventId && a.askedId === askedId,
    );
    if (ask === undefined) {
      // Only while they are a new host: after that nobody new is asked.
      if (record?.newHost !== true || isGone(event)) {
        return '';
      }
      // The same limit as the automatic ask (ASK_WITHIN_DAYS).
      const recent =
        feedback.now.getTime() - new Date(event.dateTime).getTime() <
        ASK_WITHIN_DAYS * DAY_MS;
      return html`<div class="fb-answer">
        <span class="badge neutral">Not asked</span>
        <span class="muted">${who(askedId)}</span>
        ${recent ? askButton(event, askedId, 'Ask for feedback') : ''}
      </div>`;
    }
    if (ask.answer === null) {
      return html`<div class="fb-answer">
        <span class="badge neutral">No answer yet</span>
        <span class="muted"
          >${who(askedId)} · ${sinceAsked(ask, feedback.now)}</span
        >
        ${
          ask.askedAgain < ASK_AGAIN_MAX &&
          feedback.now.getTime() - ask.eventAt.getTime() <
            ASK_AGAIN_UNTIL_DAYS * DAY_MS
            ? askButton(event, askedId, 'Ask again')
            : ''
        }
      </div>`;
    }
    return html`<div class="fb-answer">
        ${comfortBadge(ask.answer)}
        <span class="muted"
          >${who(askedId)}${
            ask.answeredAt === null ? '' : ` · ${shortDay(ask.answeredAt)}`
          }</span
        >
      </div>
      ${
        ask.privateNote === null
          ? ''
          : html`<p class="fb-said">${memberText(ask.privateNote)}</p>`
      }
      ${
        ask.sharedNote === null
          ? ''
          : html`<p>
              <strong>Note to them:</strong>
              <span class="fb-said">${memberText(ask.sharedNote)}</span>
            </p>`
      }`;
  };

  let body: SafeHtml;
  if (events.length > 0) {
    body = html`${events.map(
      (event) =>
        html`<div class="fb-event">
          <div class="fb-head">
            <strong>${memberText(event.title)}</strong>
            <span class="muted"
              ><span class="nowrap">${pacificDate(event.dateTime)}</span>${
                event.others.length === 0
                  ? ''
                  : html` · with ${list(event.others)}`
              }</span
            >
          </div>
          ${event.others.map((id) => answerRow(event, id))}
          ${
            readable &&
            record?.newHost === true &&
            isGone(event) &&
            event.others.some((id) => !wasAsked(event, id))
              ? html`<p class="muted">
                  Feedback is deleted after ${FEEDBACK_KEPT_MONTHS} months.
                </p>`
              : ''
          }
        </div>`,
    )}`;
  } else if (record?.newHost === true) {
    body = html`<p>No events hosted with us yet.</p>`;
  } else {
    body = html``;
  }
  if (options.bare) {
    return html`<div class="new-host fb-box">${body}</div>`;
  }
  return html`<div class="new-host fb-box">
    <p>
      <strong
        >${
          feedback === undefined
            ? 'Events they co-hosted'
            : 'What their co-hosts said'
        }</strong
      >
    </p>
    <p class="muted">
      Only leadership sees this.
      ${
        asOf === undefined || record === undefined
          ? ''
          : html`<span class="nowrap">As of ${pacificDate(asOf)}.</span>`
      }
    </p>
    ${
      feedback?.asks === 'unavailable'
        ? html`<p class="note">Feedback can't be read right now.</p>`
        : ''
    }
    ${body}
  </div>`;
}
