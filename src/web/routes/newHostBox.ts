import type { HostRecord, NewHosts } from '../../lib/hostingPath/newHost.js';
import { SafeHtml, html, memberText } from '../html.js';
import { memberLink } from '../links.js';
import { pacificDate } from '../pageKit.js';

export const NEW_HOST_BADGE = html`<span class="badge info">New host</span>`;

/**
 * The events a new host co-hosted, newest first, and with whom. `asOf` is
 * when the record was last pulled: the card's hosted count is live, this
 * is not, and the date says so.
 */
export function newHostBox(
  memberId: string,
  { hosted }: HostRecord,
  names: NewHosts['names'],
  asOf: Date,
): SafeHtml {
  const others = (hostIds: string[]) =>
    hostIds
      .filter((id) => id !== memberId)
      .map(
        (id, i) =>
          html`${i === 0 ? '' : ', '}${memberLink({
            id,
            name: names.get(id) ?? 'a member',
          })}`,
      );
  return html`<div class="new-host">
    <p><strong>Events they co-hosted</strong></p>
    <p class="muted">
      Only leadership sees this.
      <span class="nowrap">As of ${pacificDate(asOf)}.</span>
    </p>
    ${
      hosted.length === 0
        ? html`<p>No events hosted with us yet.</p>`
        : html`<ul>
            ${hosted.map(
              ({ title, dateTime, hostIds }) =>
                html`<li>
                  <strong>${memberText(title)}</strong>
                  <span class="new-host-with"
                    ><span class="nowrap">${pacificDate(dateTime)}</span> · with
                    ${others(hostIds)}</span
                  >
                </li>`,
            )}
          </ul>`
    }
  </div>`;
}
