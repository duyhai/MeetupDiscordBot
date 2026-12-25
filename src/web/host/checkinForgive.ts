import { FORGIVABLE, forgiveChoice } from '../../lib/checkin/forgive.js';
import type { CheckinPerson, CheckinView } from '../../lib/checkin/service.js';
import { FORGIVE_REASON_MAX } from '../../lib/noShows/reason.js';
import {
  DASHBOARD_PATHS,
  linkableMonthPath,
} from '../../lib/reports/dashboardPaths.js';
import { periodOf } from '../../lib/reports/period.js';
import { SafeHtml, checkinAnchor, html, localUrl, safeHref } from '../html.js';
import { formModal } from '../ui/modal.js';
import { checkinAction, checkinPageUrl } from './checkinKit.js';

/**
 * Forgiving a no-show on the check-in page: the
 * line in a person's row, and the window that asks why. What each state comes
 * to is src/lib/checkin/forgive.ts; what may be saved is the route's to check.
 *
 * The reason is shown to the event's hosts and to leadership, and never in
 * the row of the person who is looking: they would read why they were
 * forgiven.
 */

/** A press that was not saved, as the page that answers it shows it. */
export interface ForgiveFailed {
  memberId: string;
  forgive: boolean;
  message: string;
  /** What the host typed, given back to them. */
  reason: string;
}

export interface ForgiveContext {
  csrfToken: string;
  viewerId: string;
  via: 'host' | 'leadership';
  /** The person just forgiven. */
  forgave?: string;
  /** The person whose forgiveness was just taken back. */
  tookBack?: string;
  forgiveFailed?: ForgiveFailed;
}

interface Draw {
  view: CheckinView;
  ctx: ForgiveContext;
}

export const NOT_FORGIVEN =
  'That did not save. This no-show still counts. Please try again.';
export const STILL_FORGIVEN =
  'That did not save. This no-show is still forgiven. Please try again.';
export const OWN_NO_SHOW =
  'You cannot forgive your own no-show. A co-host or the Leadership Team can.';
export const LEADERSHIP_ANSWERED =
  'The Leadership Team answered this one while your page was open. Nothing was changed.';
export const CHANGED_MEANWHILE =
  'Someone changed this while your page was open. Nothing was changed.';
export const REASON_TOO_LONG = `That did not save. The reason can be ${FORGIVE_REASON_MAX} characters at most.`;

const STAYS = 'It stays on record and does not count.';
const HERE_BUT_MEETUP =
  'They are marked Here, but Meetup says no-show. If you forgive it, it does not count as a no-show. ' +
  'They count as attended only once Meetup is changed.';
const NOT_YET_ATTENDED =
  'Meetup still says no-show, so they do not count as attended. If they came, change it on Meetup too.';
const TELL_THEM =
  'If there is something they should know, message them on Discord.';

/** Who forgave it, for this viewer. */
function forgivenBy(d: Draw, p: CheckinPerson): string {
  const { by, byId, onlyMeetupSays } = p.noShow ?? {};
  const rest = onlyMeetupSays
    ? `, so it does not count as a no-show. ${NOT_YET_ATTENDED}`
    : `. ${STAYS}`;
  const line = (who: string) => `Forgiven by ${who}${rest}`;
  if (by === 'leadership') {
    return `${line('the Leadership Team')}${
      d.ctx.via === 'host' ? ' Only they can take it back.' : ''
    }`;
  }
  const name =
    byId === undefined
      ? undefined
      : byId === d.ctx.viewerId
        ? 'you'
        : d.view.hostNames.get(byId);
  return line(name ?? 'a host');
}

/** What is said of a no-show that nobody can press anything about here. */
function words(d: Draw, p: CheckinPerson): string {
  const host = d.ctx.via === 'host';
  const open = d.view.phase === 'open' || d.view.phase === 'after';
  switch (p.noShow?.kind) {
    case 'forgiven':
      return forgivenBy(d, p);
    case 'leadership-counted':
      return host
        ? `The Leadership Team counted this no-show, so a host cannot forgive it. ${TELL_THEM}`
        : 'The Leadership Team counted this no-show.';
    case 'taken-back':
      if (p.noShow.onlyMeetupSays) {
        return `The Leadership Team took the forgiveness back. This no-show counts${
          host ? ', and a host cannot forgive it' : ''
        }. If they came, change it on Meetup too.${
          host
            ? ' If there is something the Leadership Team should know, message them on Discord.'
            : ''
        }`;
      }
      return host
        ? `The Leadership Team took the forgiveness back. This no-show counts, and a host cannot forgive it. ${TELL_THEM}`
        : 'The Leadership Team took the forgiveness back. This no-show counts.';
    case 'counted-before':
      return `The Leadership Team counted this no-show before ${
        p.mark?.markedBy === d.ctx.viewerId
          ? 'you changed the mark'
          : 'the mark was changed'
      }. It still counts, and they are asked to look again.`;
    case 'were-there':
      return 'This was marked as a no-show. The Leadership Team found that they were there, so it does not count.';
    case 'meetup-no-show':
      return (
        'Meetup says no-show, so this counts as a no-show unless the Leadership Team decides they were there. ' +
        'If Here is right, change it on Meetup too.'
      );
    case 'meetup-there':
      // Not that Meetup says otherwise: the owner's decision.
      return 'This counts as a no-show unless the Leadership Team decides they were there.';
    default:
      return host && open && p.memberId === d.ctx.viewerId && p.noShow
        ? OWN_NO_SHOW
        : '';
  }
}

/** What the page showed, sent back so that an old page changes nothing. */
const shown = (p: CheckinPerson, forgive: 'yes' | 'no') =>
  html`<input type="hidden" name="memberId" value="${p.memberId}" /><input
      type="hidden"
      name="siteSaid"
      value="${p.noShow?.siteSaid ?? ''}"
    /><input
      type="hidden"
      name="version"
      value="${p.noShow?.version ?? 0}"
    /><input type="hidden" name="forgive" value="${forgive}" />`;

function forgiveWindow(d: Draw, p: CheckinPerson): SafeHtml {
  const failed =
    d.ctx.forgiveFailed?.memberId === p.memberId && d.ctx.forgiveFailed.forgive
      ? d.ctx.forgiveFailed
      : undefined;
  const fields = (typed: string, message: SafeHtml | '') =>
    html`${shown(p, 'yes')}
      <p>
        ${
          p.noShow?.kind === 'meetup-no-show'
            ? HERE_BUT_MEETUP
            : 'They missed it, but had a good reason. The no-show stays on record and does not count.'
        }
      </p>
      ${message}
      <label class="field"
        >What was the reason? (optional)
        <input
          type="text"
          name="reason"
          value="${typed}"
          maxlength="${FORGIVE_REASON_MAX}"
          autocomplete="off"
          data-keep-typed
      /></label>
      <p class="ci-small muted">
        Other hosts of this event and the Leadership Team can read it. Leave out
        anything private, such as health.
      </p>`;
  // The page script leaves the window alone while what it is about stands.
  return html`<div
    class="ci-why"
    data-ci-own="${`forgive-${p.memberId}-${p.noShow?.version ?? 0}-${p.noShow?.siteSaid ?? ''}`}"
  >
    ${formModal({
      trigger: { label: 'Forgive', name: `Forgive, ${p.name}` },
      title: `Forgive ${p.name}?`,
      action: checkinAction(d.view.eventId, 'forgive'),
      csrf: d.ctx.csrfToken,
      fields: fields('', ''),
      refused:
        failed &&
        fields(failed.reason, html`<p class="note attn">${failed.message}</p>`),
      submitLabel: 'Forgive',
    })}
  </div>`;
}

function meetupButton(view: CheckinView): SafeHtml | '' {
  const href = safeHref(view.eventUrl);
  return href
    ? html`<a
        class="button ghost"
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        >Open on Meetup</a
      >`
    : '';
}

/** What to do about a no-show that this host may forgive. */
function forgiveOffer(d: Draw, p: CheckinPerson): SafeHtml {
  if (p.noShow?.kind === 'meetup-no-show') {
    // Correcting Meetup comes first: only that makes them count as attended.
    return html`<div class="ci-fg ci-fix ci-full">
      <span
        >Meetup says no-show, so this counts as a no-show. If they came, change
        it on Meetup too. The Leadership Team can also clear it.</span
      >${meetupButton(d.view)}
      <div class="ci-else">Can't change it there? ${forgiveWindow(d, p)}</div>
    </div>`;
  }
  return html`<div class="ci-fg ci-full">
    <span
      >${
        p.noShow?.kind === 'meetup-there'
          ? 'This counts as a no-show. If they came, change the mark to Here. If they had a good reason, forgive it.'
          : 'Had a good reason?'
      }</span
    >${forgiveWindow(d, p)}
  </div>`;
}

/** Everything about a no-show in one person's row, under the mark. */
export function forgivePart(d: Draw, p: CheckinPerson): SafeHtml {
  const { view, ctx } = d;
  const choice =
    ctx.via === 'host' ? forgiveChoice(view, p, ctx.viewerId) : undefined;
  const failed =
    ctx.forgiveFailed?.memberId === p.memberId ? ctx.forgiveFailed : undefined;
  const said =
    ctx.forgave === p.memberId && p.noShow?.kind === 'forgiven'
      ? `${p.name} is forgiven.`
      : ctx.tookBack === p.memberId &&
          p.noShow &&
          FORGIVABLE.includes(p.noShow.kind)
        ? `Taken back. ${p.name}'s no-show counts again.`
        : '';
  const inWindow = failed?.forgive === true && choice === 'forgive';
  const reason = p.memberId === ctx.viewerId ? undefined : p.noShow?.reason;
  const line = words(d, p);
  // Leadership took it back: correcting Meetup is what a host can still do.
  const fixable =
    ctx.via === 'host' &&
    (view.phase === 'open' || view.phase === 'after') &&
    p.noShow?.kind === 'taken-back' &&
    p.noShow.onlyMeetupSays === true;
  return html`${
    said
      ? html`<div class="ci-confirm ci-full" role="status">
          <span>${said}</span>
        </div>`
      : ''
  }${
    failed && !inWindow
      ? html`<p class="note attn ci-full">
          ${failed.message}${
            failed.reason
              ? html` Your reason was not saved: ${failed.reason}`
              : ''
          }
        </p>`
      : ''
  }${
    choice === 'forgive'
      ? forgiveOffer(d, p)
      : line === ''
        ? ''
        : html`<div
            class="${fixable ? 'ci-fg ci-fix ci-full' : 'ci-fg ci-full'}"
          >
            <span
              >${line}${reason === undefined ? '' : html` <span class="ci-reason">Reason: <bdi>${reason}</bdi></span>`}</span
            >${fixable ? meetupButton(view) : ''}${
              choice === 'take-back'
                ? html`<form
                    method="post"
                    action="${checkinAction(view.eventId, 'forgive')}"
                  >
                    <input
                      type="hidden"
                      name="_csrf"
                      value="${ctx.csrfToken}"
                    />${shown(p, 'no')}<button
                      type="submit"
                      class="ghost"
                      aria-label="${`Take back, ${p.name}`}"
                    >
                      Take back
                    </button>
                  </form>`
                : ''
            }
          </div>`
  }`;
}

/**
 * What a mark that changed nothing says in place of "is marked as a no-show":
 * leadership had answered, and the mark already said so.
 */
export function unchangedWords(d: Draw, p: CheckinPerson): string | undefined {
  if (!p.noShow?.settled || p.mark?.answer !== 'no-show') {
    return undefined;
  }
  if (p.noShow.kind === 'leadership-counted') {
    return 'Nothing changed. This was already a no-show.';
  }
  const whose = p.mark.markedBy === d.ctx.viewerId ? 'Your' : 'The';
  return p.noShow.kind === 'were-there'
    ? `Nothing changed. ${whose} mark already said no-show, and the answer of the Leadership Team stands.`
    : undefined;
}

/**
 * Above a list with somebody this viewer can forgive. Not for someone marked
 * here already: "change the mark to Here" is no help, and their row says what is.
 */
export function forgiveHelp(
  d: Draw,
  list: readonly CheckinPerson[],
): SafeHtml | '' {
  return d.ctx.via === 'host' &&
    list.some(
      (p) =>
        p.noShow?.kind !== 'meetup-no-show' &&
        forgiveChoice(d.view, p, d.ctx.viewerId) === 'forgive',
    )
    ? html`<p class="ci-help">
        Forgive a no-show if they had a good reason. If they were there after
        all, change the mark to Here instead.
      </p>`
    : '';
}

/** Our records about no-shows cannot be read: said once, and marking goes on. */
export function forgivingDownLine(view: CheckinView): SafeHtml | '' {
  return view.forgiving === 'down' && view.noShows > 0
    ? html`<p class="note attn" role="status">
        No-shows cannot be forgiven right now, and one that is forgiven shows as
        a
        no-show.${
          view.phase === 'closed' ? '' : ' You can still mark everyone.'
        }
      </p>`
    : '';
}

/** At the top of a page that answers a press that was not saved. */
export function forgiveFailedLine(d: Draw): SafeHtml | '' {
  const failed = d.ctx.forgiveFailed;
  if (!failed) {
    return '';
  }
  const { view } = d;
  const listed = [...view.photoCheck, ...view.others].find(
    (p) => p.memberId === failed.memberId,
  );
  const left = view.leftList.find((p) => p.memberId === failed.memberId);
  if (!listed && !left) {
    return html`<p class="note attn" role="alert">
      ${failed.message}${
        failed.reason ? html` Your reason was not saved: ${failed.reason}` : ''
      }
    </p>`;
  }
  return html`<p class="note attn" role="alert">
    ${
      listed
        ? html`<a href="${checkinAnchor(listed.memberId)}">${listed.name}</a>`
        : html`<a href="${checkinPageUrl(view.eventId, {}, 'left')}"
            >${left?.name ?? ''}</a
          >`
    }:
    ${failed.message}
  </p>`;
}

/** Where leadership forgives: the staff page about the event's month. */
export function staffForgiveLine(view: CheckinView): SafeHtml | '' {
  const path = linkableMonthPath(
    DASHBOARD_PATHS.workspaceMonth,
    periodOf(view.startsAt),
  );
  return view.forgiving === 'on' && path !== undefined
    ? html`To forgive a no-show or take that back, use the
        <a href="${localUrl(path)}">staff no-shows page</a>.`
    : '';
}
