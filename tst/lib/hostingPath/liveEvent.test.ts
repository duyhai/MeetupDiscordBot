import { describe, expect, it } from 'vitest';

import type { GetEventForHostsResponse } from '../../../src/lib/client/meetup/types.js';
import {
  hostsInput,
  toLiveEvent,
} from '../../../src/lib/hostingPath/liveEvent.js';

type Node = NonNullable<GetEventForHostsResponse['event']>;
const node = (over: Partial<Node> = {}): Node => ({
  id: '311111111',
  title: 'Sample dinner',
  status: 'ACTIVE',
  dateTime: '2026-12-12T19:00:00-08:00',
  rsvpState: 'YES',
  maxTickets: 12,
  guestLimit: 1,
  rsvpSettings: {
    rsvpsClosed: false,
    rsvpOpenTime: null,
    rsvpCloseTime: '2026-12-12T18:00:00-08:00',
  },
  eventHosts: [{ member: { id: '901' } }, { member: { id: '900' } }],
  ...over,
});

describe('toLiveEvent', () => {
  it('keeps the hosts in Meetup’s order', () => {
    expect(toLiveEvent(node())).toMatchObject({
      id: '311111111',
      title: 'Sample dinner',
      status: 'ACTIVE',
      hostIds: ['901', '900'],
    });
  });

  it('an event Meetup does not have is undefined', () => {
    expect(toLiveEvent(null)).toBeUndefined();
  });

  it('a host list that may be incomplete is refused: sending it back would drop someone', () => {
    for (const eventHosts of [
      null,
      [],
      [{ member: { id: '900' } }, { member: null }],
      [{ member: { id: '900' } }, { member: { id: 'abc' } }],
    ]) {
      expect(() => toLiveEvent(node({ eventHosts }))).toThrow();
    }
  });

  it('a start or status that cannot be read is refused', () => {
    expect(() => toLiveEvent(node({ status: null }))).toThrow();
    expect(() => toLiveEvent(node({ dateTime: 'soon' }))).toThrow();
  });

  it('rsvp changes with the limits and with opening or closing, not when people sign up', () => {
    const rsvp = toLiveEvent(node())?.rsvp;
    expect(rsvp).toBeTruthy();
    for (const rsvpState of ['RSVP', 'FULL', 'WAITLIST']) {
      expect(toLiveEvent(node({ rsvpState }))?.rsvp).toBe(rsvp);
    }
    for (const over of [
      { rsvpState: 'CLOSED' },
      { rsvpState: 'NOT_OPEN_YET' },
      { maxTickets: null },
      { guestLimit: 0 },
      { rsvpSettings: null },
    ]) {
      expect(toLiveEvent(node(over))?.rsvp).not.toBe(rsvp);
    }
  });
});

describe('hostsInput', () => {
  it('is the event id and the hosts, nothing else', () => {
    expect(hostsInput('311111111', ['901', '900', '5001'])).toEqual({
      eventId: '311111111',
      eventHosts: [901, 900, 5001],
    });
  });

  it('refuses an id a number cannot hold, and an empty list', () => {
    expect(() => hostsInput('1', ['90071992547409931'])).toThrow();
    expect(() => hostsInput('1', [])).toThrow();
  });
});
