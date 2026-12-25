/**
 * The ways in to the check-in page: the strip and the Finish card on Home,
 * the button on an event's card, a first-time host's own event, and the
 * button and words on My hosting. Which events they are for is decided in
 * src/lib/checkin/entry.ts; with nothing to show, everything here is ''.
 */
import type {
  CheckinAhead,
  CheckinOnHistory,
  CheckinOnHome,
  CheckinToFinish,
  CheckinWho,
} from '../../lib/checkin/entry.js';
import {
  dayWord,
  pacificDate,
  shortDate,
  shortTime,
} from '../../lib/checkin/when.js';
import { attendanceUrl, HostEvent } from '../../lib/hosts/hostEvents.js';
import { EVENT_TYPE_LABELS } from '../../lib/hosts/eventTypes.js';
import { SafeHtml, html, memberText, safeHref } from '../html.js';
import { eventLink } from '../links.js';
import { checkinPageUrl } from './checkinKit.js';
import { eventCover, meetupButton } from './eventParts.js';
import { whenLabel } from './hostPageKit.js';
import type { HostSession } from './hostSession.js';

/** The same question the check-in routes ask of the switch. */
export const checkinWho = (session: HostSession): CheckinWho => ({
  meetupMemberId: session.userId,
  leadership: session.staffRoles?.includes('leadership') === true,
});

const ONLY_MEETUP_COUNTS =
  'Please mark no-shows on Meetup too. For now, only those count in the staff numbers.';

/** "today at 7 PM", or "started yesterday at 11 PM" once the day has turned. */
function startWords({ startsAt }: CheckinAhead, now: Date): string {
  const turned = pacificDate(startsAt) < pacificDate(now);
  return `${turned ? 'started ' : ''}${dayWord(startsAt, now)} at ${shortTime(startsAt)}`;
}

/** One strip per event of the day: open ones first, then by start. */
export function checkinStrips(
  home: CheckinOnHome | undefined,
  now: Date,
): SafeHtml | '' {
  const day = [...(home?.ahead.values() ?? [])].filter((a) => a.onTheDay);
  const strips = [
    ...day.filter((a) => a.phase === 'open'),
    ...day.filter((a) => a.phase === 'before'),
  ];
  return strips.length === 0
    ? ''
    : html`${strips.map((ahead) => {
        const title = memberText(ahead.event.title);
        const open = ahead.phase === 'open';
        return html`<section class="note info ci-strip">
          <div>
            <strong
              >${open ? 'Check-in is open' : `Check-in opens at ${shortTime(ahead.opensAt)}`}</strong
            >
            <span>${title}, ${startWords(ahead, now)}</span>
          </div>
          ${
            open
              ? html`<a class="button" href="${checkinPageUrl(ahead.event.id)}"
                  >Open check-in<span class="sr-only"> for ${title}</span></a
                >`
              : ''
          }
        </section>`;
      })}`;
}

/** Our button: solid while there is something to do there. */
function checkinButton(event: HostEvent, solid: boolean): SafeHtml {
  const href = checkinPageUrl(event.id);
  const label = html`Check-in<span class="sr-only">
      for ${memberText(event.title)}</span
    >`;
  return solid
    ? html`<a class="button" href="${href}">${label}</a>`
    : html`<a class="button ghost" href="${href}">${label}</a>`;
}

/** The button on an event's own card, and the line under its actions. */
export function checkinOnCard(ahead: CheckinAhead | undefined): {
  button: SafeHtml | '';
  line: SafeHtml | '';
} {
  if (ahead === undefined) {
    return { button: '', line: '' };
  }
  const open = ahead.phase === 'open';
  return {
    button: checkinButton(ahead.event, open),
    line: html`<p class="ci-when">
      ${
        open
          ? 'Check-in is open now.'
          : `Check-in opens ${shortDate(ahead.opensAt)} at ${shortTime(ahead.opensAt)}.`
      }
    </p>`,
  };
}

function leftWords(left: number): string {
  if (left === 0) {
    return 'Everyone has a mark. Open check-in and press Finish.';
  }
  return left === 1
    ? '1 person still needs a mark.'
    : `${left} people still need a mark.`;
}

/** An event's card, as "Your upcoming events" draws them. */
function eventCard(
  event: HostEvent,
  badge: SafeHtml,
  button: SafeHtml | '',
  line: SafeHtml | '',
): SafeHtml {
  return html`<li class="ev">
    ${eventCover(event)}
    <div class="ev-main">
      <p class="ev-when">${whenLabel(event.dateTime)}</p>
      <h3>${eventLink(event)}</h3>
      <p class="ev-tags">
        ${badge}
        <span class="muted">${EVENT_TYPE_LABELS[event.type]}</span>
      </p>
      <div class="actions row">${button}${meetupButton(event)}</div>
      ${line}
    </div>
  </li>`;
}

/** Asks for both marks while only Meetup's count, with the way there. */
function meetupToo(event: HostEvent): SafeHtml {
  const url = attendanceUrl(event.eventUrl);
  const href = url ? safeHref(url) : undefined;
  return html`<p class="ci-when">
    ${ONLY_MEETUP_COUNTS}
    ${
      href
        ? html`<a href="${href}" rel="noopener noreferrer" target="_blank"
            >Attendance on Meetup</a
          >`
        : ''
    }
  </p>`;
}

/** Ended events with check-in not finished, before the upcoming ones. */
export function finishCard(home: CheckinOnHome | undefined): SafeHtml | '' {
  const waiting: CheckinToFinish[] = home?.toFinish ?? [];
  return waiting.length === 0
    ? ''
    : html`<div class="card">
        <h2>Finish check-in</h2>
        <ul class="evlist">
          ${waiting.map((one) =>
            eventCard(
              one.event,
              html`<span class="badge neutral">Ended</span>`,
              checkinButton(one.event, true),
              html`<p class="ci-when">
                  <strong>${leftWords(one.left)}</strong>
                  You can change marks until ${shortDate(one.closesAt)}.
                </p>
                ${one.countsHere ? '' : meetupToo(one.event)}`,
            ),
          )}
        </ul>
      </div>`;
}

/** A first-time host has no list of events: theirs get a card of their own. */
export function ownEventsCard(home: CheckinOnHome | undefined): SafeHtml | '' {
  const ahead = [...(home?.ahead.values() ?? [])];
  return ahead.length === 0
    ? ''
    : html`<div class="card">
        <h2>${ahead.length === 1 ? 'Your event' : 'Your events'}</h2>
        <ul class="evlist">
          ${ahead.map((one) => {
            const { button, line } = checkinOnCard(one);
            return eventCard(
              one.event,
              html`<span class="badge ok">Published</span>`,
              button,
              line,
            );
          })}
        </ul>
      </div>`;
}

/** Our button on a past event's row, and the line under the row's buttons. */
export function checkinOnRow(
  history: CheckinOnHistory | undefined,
  event: HostEvent,
): { button: SafeHtml | ''; line: SafeHtml | '' } {
  if (!history?.open.has(event.id)) {
    return { button: '', line: '' };
  }
  return {
    button: checkinButton(event, true),
    line: history.countsHere(event)
      ? ''
      : html`<p class="ci-when">Mark no-shows on Meetup too.</p>`,
  };
}

/** What My hosting says the buttons do. */
export function attendanceWords(
  history: CheckinOnHistory | undefined,
  past: readonly HostEvent[],
): SafeHtml {
  if (history === undefined) {
    return html`"Take attendance" opens the event's attendee list on Meetup,
    where hosts mark who came and who did not show.`;
  }
  const both = past.some(
    (e) => history.open.has(e.id) && !history.countsHere(e),
  );
  return html`"Check-in" opens our own check-in page. You can change marks there
  for 7 days after an event. "Attendance on Meetup" opens the event's attendee
  list on Meetup.${both ? ` ${ONLY_MEETUP_COUNTS}` : ''}`;
}
