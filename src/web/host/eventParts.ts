/**
 * Parts of an event's row that more than one page of the host site shows:
 * its picture, and its links to Meetup.
 */
import { HostEvent, attendanceUrl } from '../../lib/hosts/hostEvents.js';
import { SafeHtml, html, meetupPhotoSrc, safeHref } from '../html.js';
import { EXTERNAL_ICON } from '../ui/icons.js';

/** The event on Meetup: the leaves-this-site icon and the words. */
export function meetupButton(event: HostEvent): SafeHtml {
  const href = safeHref(event.eventUrl);
  return href
    ? html`<a
        class="button ghost"
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        >${EXTERNAL_ICON}<span>View on Meetup</span></a
      >`
    : html``;
}

/**
 * The event's attendee list on Meetup, by the leaves-this-site icon. Beside
 * our own Check-in button (`besideOurs`) its words say it is Meetup's.
 */
export function attendanceButton(
  event: HostEvent,
  besideOurs = false,
): SafeHtml {
  const url = attendanceUrl(event.eventUrl);
  const href = url ? safeHref(url) : undefined;
  if (href && besideOurs) {
    return html`<a
      class="button ghost"
      href="${href}"
      rel="noopener noreferrer"
      target="_blank"
      >${EXTERNAL_ICON}<span>Attendance on Meetup</span></a
    >`;
  }
  return href
    ? html`<a
        class="button ghost"
        href="${href}"
        rel="noopener noreferrer"
        target="_blank"
        title="Take attendance on Meetup"
        >${EXTERNAL_ICON}<span>Take attendance</span
        ><span class="sr-only"> on Meetup</span></a
      >`
    : html``;
}

/** The event's 80px thumbnail, for the middle of a box with no large photo; '' without one. */
export function smallPhoto(e: HostEvent): SafeHtml | '' {
  const thumb = meetupPhotoSrc(e.photoUrl);
  return thumb
    ? html`<img
        class="tile-thumb"
        src="${thumb}"
        alt=""
        width="80"
        height="80"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
      />`
    : '';
}

/**
 * The event's Meetup photo on Home, where a tile's photo rules (below) hold
 * too: the box has its shape before, without and after the photo, and the
 * placeholder pattern is behind it. The alt is empty (the name is next to
 * it). An event with no photo says so in the box: its host can add one.
 */
export function eventCover(e: HostEvent): SafeHtml {
  const src = meetupPhotoSrc(e.tilePhotoUrl);
  return src
    ? html`<img
        class="tile-photo ev-cover"
        src="${src}"
        alt=""
        width="600"
        height="338"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
      />`
    : html`<span class="tile-photo ev-cover tile-photo-none"
        >${smallPhoto(e) || 'No picture on Meetup yet'}</span
      >`;
}
