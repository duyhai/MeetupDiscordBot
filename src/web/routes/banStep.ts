import { BAN_NAME_MAX } from '../../lib/bans/types.js';
import type {
  BanEvent,
  BanEventFee,
  BanEvents,
} from '../../lib/bans/events.js';
import { dollars } from '../../lib/fees/feeRules.js';
import { type SafeHtml, type SafeUrl, html, memberText } from '../html.js';
import { eventLink, memberLink } from '../links.js';
import { pacificDate, pacificDateTime } from '../pageKit.js';

/**
 * What the Banned page says about the events of someone who is being banned:
 * the step between "Add ban" and saving, the same facts in the check for
 * another account, and the next steps once it is saved. It is a warning:
 * "Ban now" always works.
 */

/** A form of typed text waiting for an answer, and what `confirm` must say. */
export interface BanStep {
  events: BanEvents;
  confirm: string;
}

/** "a", "a and b", "a, b and c". */
function listed(items: SafeHtml[]): SafeHtml {
  // prettier-ignore
  return html`${items.map((item, i) => {
    if (i === 0) return item;
    return html`${i === items.length - 1 ? ' and ' : ', '}${item}`;
  })}`;
}

/** Who paid; without a stored name, their number with a link to look at. */
const payers = (paid: BanEventFee['paid']): SafeHtml => {
  return listed(
    paid.map(({ id, name }) => {
      return name === ''
        ? html`Meetup member ${memberLink({ id, name: id })}`
        : memberText(name);
    }),
  );
};

const hostNames = (names: string[]): SafeHtml => {
  return listed(
    names.map((name) => {
      return name === '' ? html`a host we have no name for` : memberText(name);
    }),
  );
};

/** "1 person says they paid", "1 more says they paid", "2 more say they paid". */
function saysPaidLine(count: number, more: boolean): string {
  const who = more ? 'more' : count === 1 ? 'person' : 'people';
  return `${count} ${who} ${count === 1 ? 'says' : 'say'} they paid`;
}

function feeLines(event: BanEvent, feesKnown: boolean): SafeHtml | '' {
  const { fee } = event;
  if (!feesKnown) {
    return html`<br />We couldn't check whether it has a fee.`;
  }
  if (fee === undefined) {
    return '';
  }
  if (!fee.own) {
    return html`<br />The fee is ${dollars(fee.amountCents)}, paid to another
      host.`;
  }
  const { paid, saysPaid } = fee;
  const people = paid.length === 1 ? '1 person' : `${paid.length} people`;
  return html`<br />The fee is
    ${dollars(fee.amountCents)}.${
      paid.length === 0
        ? ''
        : html`<br /><strong
              >${people} already paid ${dollars(fee.paidCents)}:</strong
            >
            ${payers(paid)}.`
    }${
      saysPaid === 0
        ? ''
        : html`<br />${saysPaidLine(saysPaid, paid.length > 0)}.`
    }`;
}

const onNow = (event: BanEvent): SafeHtml | '' => {
  return event.onNow ? html` <strong>(on now)</strong>` : '';
};

function eventFacts(event: BanEvent, feesKnown: boolean): SafeHtml {
  const { otherHosts } = event;
  return html`<p>
    ${eventLink(event)}, ${pacificDateTime(event.startsAt)}${onNow(event)}<br />${
      otherHosts.length === 0
        ? 'They host it alone.'
        : html`Also hosting: ${hostNames(otherHosts)}.`
    }${feeLines(event, feesKnown)}
  </p>`;
}

const hasPayers = ({ fee }: BanEvent) =>
  fee?.own === true && fee.paid.length + fee.saysPaid > 0;

function copyNote(copiedAt: Date | undefined): SafeHtml | '' {
  return copiedAt === undefined
    ? ''
    : html`<p>
        Meetup did not answer. This is our copy from
        ${pacificDateTime(copiedAt)}, so a newer event or change may be missing.
      </p>`;
}

/** Their events with the fees and who paid; or that they could not be checked. */
function eventsFacts(found: BanEvents): SafeHtml {
  if (!found.known) {
    return html`<p>
      <strong>We couldn't check their events.</strong> They may host one that is
      coming up. Look on Meetup if you can.
    </p>`;
  }
  const { events } = found;
  const started = events.filter((e) => e.onNow).length;
  const when =
    started === 0
      ? 'coming up'
      : started === events.length
        ? 'on now'
        : 'on now or coming up';
  return html`<p>
      <strong
        >They have
        ${events.length === 1 ? 'an event' : `${events.length} events`}
        ${when}.</strong
      >
    </p>
    ${events.map((e) => eventFacts(e, found.feesKnown))}${copyNote(found.copiedAt)}`;
}

/** What a ban leaves for people to do, as list items. */
function ifBannedNow(found: BanEvents): SafeHtml {
  if (!found.known) {
    return html`<li>
      This does not change Meetup. Find a new host for their events there, or
      cancel them.
    </li>`;
  }
  const { events } = found;
  const alone = events.filter((e) => e.otherHosts.length === 0).length;
  const one = events.length === 1;
  const them =
    one && events[0].otherHosts.length === 1 && events[0].otherHosts[0] !== ''
      ? memberText(events[0].otherHosts[0])
      : html`the other hosts`;
  let todo: SafeHtml;
  if (alone === events.length) {
    todo = html`Find a new host there, or cancel the
    ${one ? 'event' : 'events'}.`;
  } else if (alone === 0) {
    todo = html`Remove them as a host there, and tell ${them}.`;
  } else {
    todo = html`Where they host alone, find a new host or cancel the event.
    Where others host too, remove them as a host and tell the others.`;
  }
  return html`<li>This does not change Meetup. ${todo}</li>
    ${
      events.some(hasPayers)
        ? html`<li>
            Expect messages from people who paid. The host has the money, not
            our site.
          </li>`
        : ''
    }`;
}

/** The day the last of them ends; one that ends at midnight ends the day before. */
const lastDay = (found: BanEvents): string | undefined => {
  return found.known && found.events.length > 0
    ? pacificDate(
        new Date(
          Math.max(...found.events.map((e) => Date.parse(e.endsAt))) - 1,
        ),
      )
    : undefined;
};

const noteOf = (found: BanEvents, body: SafeHtml): SafeHtml => {
  // Money that changed hands stands out; an event alone is only a note.
  return !found.known || found.events.some(hasPayers)
    ? html`<div class="note attn">${body}</div>`
    : html`<div class="note">${body}</div>`;
};

/** Their name as the look-up found it, as long as a ban may hold; or ''. */
export const foundName = (events: BanEvents): string => {
  return events.known
    ? [...(events.name ?? '').trim()].slice(0, BAN_NAME_MAX).join('')
    : '';
};

/** "Ban Sample Wren now, or after the event?" */
export function banStepTitle(events: BanEvents, typedName: string): SafeHtml {
  const name = typedName.trim() || foundName(events);
  const who = name === '' ? html`this person` : memberText(name);
  if (!events.known) {
    return html`Ban ${who} now?`;
  }
  return html`Ban ${who} now, or after the
  ${events.events.length === 1 ? 'event' : 'events'}?`;
}

/**
 * The step's body: one form that carries exactly what was typed (`fields`,
 * hidden), with "Ban now" and, last, "Back to the form". "Don't ban yet" is
 * a link: it sends nothing.
 */
export function banStepBody(options: {
  step: BanStep;
  action: SafeUrl;
  fields: SafeHtml;
  notYet: SafeUrl;
}): SafeHtml {
  const { step, action, fields, notYet } = options;
  const { events } = step;
  const day = lastDay(events);
  // One line each, so a button's text is exactly its label.
  // prettier-ignore
  return html`${noteOf(events, html`<p>Nothing is saved yet.</p>${eventsFacts(events)}`)}
    <form method="post" action="${action}">
      ${fields}
      <div class="ban-pick">
        <p>If someone could be unsafe, ban now.</p>
        <ul>${ifBannedNow(events)}</ul>
        <button type="submit" name="confirm" value="${step.confirm}">Ban now</button>
      </div>
      <div class="ban-pick">
        <p>${
          day === undefined
            ? 'If it can wait, look at their events on Meetup first.'
            : `If it can wait, add the ban yourself after ${day}.`
        } Nothing is saved, and the site will not remind you.</p>
        <a class="button ghost" href="${notYet}">Don't ban yet</a>
      </div>
      <div class="ui-dialog-actions">
        <button type="submit" class="ghost" name="step" value="back">Back to the form</button>
      </div>
    </form>`;
}

/** The same facts in the check before another account is added to a ban. */
export function identityEventsText(events: BanEvents): SafeHtml {
  const day = lastDay(events);
  return html`${eventsFacts(events)}
    <p>If you add this account now:</p>
    <ul>
      ${ifBannedNow(events)}
    </ul>
    <p>
      If someone could be unsafe, add it now.
      ${
        day === undefined
          ? 'If it can wait, look at their events on Meetup first.'
          : `If it can wait, add it after ${day}.`
      }
    </p>`;
}

function leftToDo(event: BanEvent): SafeHtml {
  const { otherHosts, fee } = event;
  const saysPaid = fee?.saysPaid ?? 0;
  return html`<li>
    ${eventLink(event)}, ${pacificDateTime(event.startsAt)}${onNow(event)}:
    ${
      otherHosts.length === 0
        ? 'find a new host, or cancel it on Meetup.'
        : html`remove them as a host on Meetup, and tell
          ${hostNames(otherHosts)}.`
    }${
      hasPayers(event)
        ? html` Tell the people who paid what happens
          next${(fee?.paid.length ?? 0) > 0 ? html`: ${payers(fee?.paid ?? [])}` : ''}.${
            saysPaid > 0
              ? ` ${saysPaidLine(saysPaid, (fee?.paid.length ?? 0) > 0)}.`
              : ''
          }`
        : ''
    }
  </li>`;
}

/** Under "Ban recorded.": what is left for people to do. */
export function banNextSteps(found: BanEvents): SafeHtml {
  return html`<div class="note ban-next">
    <p><strong>What to do next</strong></p>
    <ul>
      ${
        found.known
          ? found.events.map(leftToDo)
          : html`<li>
              We couldn't check their events. Look on Meetup: find a new host
              for each, or cancel it, and tell anyone who paid.
            </li>`
      }
      <li>
        If they have a leader role on Meetup, remove it. Otherwise the group's
        organizers list may still show them.
      </li>
      ${
        found.known && !found.feesKnown
          ? html`<li>
              We couldn't check for fees. If people paid for an event, tell them
              what happens next.
            </li>`
          : ''
      }
    </ul>
    ${copyNote(found.known ? found.copiedAt : undefined)}
  </div>`;
}
