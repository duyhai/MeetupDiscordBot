import { CHECKIN_ID } from '../../lib/checkin/types.js';
import { checkinPageUrl } from './checkinKit.js';

const PAGE = /^\/host\/events\/([1-9][0-9]{0,19})\/checkin(?:\?(.*))?$/;

/** Whether a return address is an event's check-in page itself. */
export const isCheckinPage = (address: string): boolean => PAGE.test(address);

/**
 * A check-in address that names a person (`?person=`, as the links in a note
 * to leadership do), at that person's row. A sign-in cannot carry the "#"
 * part of an address, so it is put back here. Any other address is given
 * back as it is.
 */
export function atPersonRow(address: string): string {
  const [, eventId, query] = PAGE.exec(address) ?? [];
  const people = new URLSearchParams(query ?? '').getAll('person');
  return eventId !== undefined &&
    people.length === 1 &&
    CHECKIN_ID.test(people[0])
    ? checkinPageUrl(eventId, { person: people[0] }, people[0]).href
    : address;
}
