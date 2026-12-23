import { describe, expect, it } from 'vitest';

import {
  ALERTABLE_KINDS,
  alertedKey,
  changeAlertEntry,
  explainedBySite,
  failureAlertEntry,
  summaryAlertEntry,
  unconfirmedAlertEntry,
} from '../../../src/lib/eventAudit/alerts.js';
import { EventChange } from '../../../src/lib/eventAudit/types.js';
import { alertText } from '../../../src/lib/helpers/discordLogger.js';
import { eventHistoryPath } from '../../../src/lib/reports/dashboardPaths.js';

const URL_1 = 'https://www.meetup.com/g/events/311000001/';
const HISTORY = 'https://1.5genasians.org/dashboard/events/311000001';

const change = (overrides: Partial<EventChange> = {}): EventChange => ({
  id: 7,
  runId: 3,
  eventId: '311000001',
  detectedAt: new Date('2026-11-10T18:05:00Z'),
  kind: 'deleted',
  oldValue: {
    status: 'ACTIVE',
    startAt: '2026-12-06T03:00:00.000Z',
    rsvpYes: 23,
  },
  newValue: null,
  title: '**bold** [x](http://e) @everyone',
  startAt: new Date('2026-12-06T03:00:00Z'),
  eventUrl: URL_1,
  hosts: [
    { id: '4242', name: 'Hana <@&912474048775221270>' },
    { id: '5151', name: 'Ken' },
  ],
  rsvpYes: 23,
  waitlist: 2,
  actor: null,
  alertedAt: null,
  ...overrides,
});

describe('changeAlertEntry', () => {
  it('a deletion names the event, hosts, start and last RSVPs, with the history link and no Meetup link', () => {
    const entry = changeAlertEntry(change());
    expect(entry?.title).toBe(
      `Event deleted: ${alertText('**bold** [x](http://e) @\u200beveryone')}`,
    );
    expect(entry?.title).toContain('\\*\\*bold\\*\\* \\[x]');
    expect(entry?.description).toContain(
      'Hosts: Hana <@\u200b&912474048775221270> (4242), Ken (5151)',
    );
    expect(entry?.description).toContain('Start: Dec 5, 2026 7:00 PM');
    expect(entry?.description).toContain(
      'RSVPs at the last snapshot: 23 going, 2 on the waitlist',
    );
    expect(entry?.description).toContain(
      'Likely actor: one of the hosts above; Meetup does not say who.',
    );
    expect(entry?.description).toContain(`History: ${HISTORY}`);
    expect(entry?.description).not.toContain('meetup.com/g/events');
    expect(entry?.description).not.toMatch(/<@&\d/);
    expect(entry?.title).not.toContain('@everyone');
  });

  it('a cancellation links the Meetup event', () => {
    const entry = changeAlertEntry(
      change({
        kind: 'cancelled',
        oldValue: { status: 'ACTIVE' },
        newValue: { status: 'CANCELLED' },
        title: 'Hike',
      }),
    );
    expect(entry?.title).toBe('Event cancelled: Hike');
    expect(entry?.description).toContain(`Meetup: ${URL_1}`);
    expect(entry?.description).toContain(`History: ${HISTORY}`);
  });

  it('a host change shows before and now, from the stored values only', () => {
    const entry = changeAlertEntry(
      change({
        kind: 'host_changed',
        title: 'Hike',
        oldValue: { hosts: [{ id: '4242', name: 'Hana' }] },
        newValue: {
          hosts: [
            { id: '5151', name: 'Ken' },
            { id: 'bad', name: 'Nope' },
            'junk',
          ],
        },
      }),
    );
    expect(entry?.title).toBe('Event hosts changed: Hike');
    expect(entry?.description).toContain('Hosts before: Hana (4242)');
    expect(entry?.description).toContain('Hosts now: Ken (5151)');
    expect(entry?.description).not.toContain('Nope');
  });

  it('unknown counts and no hosts are said plainly; an empty title has a stand-in', () => {
    const entry = changeAlertEntry(
      change({
        hosts: [],
        rsvpYes: null,
        waitlist: null,
        title: '',
        eventUrl: null,
      }),
    );
    expect(entry?.title).toBe('Event deleted: (untitled event)');
    expect(entry?.description).toContain('Hosts: (no hosts listed)');
    expect(entry?.description).toContain('RSVPs at the last snapshot: unknown');
  });

  it('nothing for routine changes', () => {
    expect(changeAlertEntry(change({ kind: 'rsvp_drop' }))).toBeUndefined();
    expect(changeAlertEntry(change({ kind: 'created' }))).toBeUndefined();
    expect(ALERTABLE_KINDS).toEqual(['deleted', 'cancelled', 'host_changed']);
  });
});

describe('the other entries', () => {
  it('the summary names the count and the page', () => {
    const entry = summaryAlertEntry(14);
    expect(entry.title).toBe('Event changes: 14 in one pass');
    expect(entry.description).toContain(
      'https://1.5genasians.org/dashboard/events',
    );
  });

  it('a failure shows the error class, never its text', () => {
    const entry = failureAlertEntry(new Error('token abc leaked'));
    expect(entry.title).toBe('Event snapshot failed');
    expect(entry.description).toContain('Error');
    expect(entry.description).not.toContain('abc');
    expect(entry.description).toContain('retries');
  });

  it('the unconfirmed notice names the event, hosts and the streak', () => {
    const entry = unconfirmedAlertEntry(
      {
        latest: {
          eventId: '311000001',
          title: '**Hike**',
          hosts: [{ id: '4242', name: 'Hana' }],
        },
      },
      3,
    );
    expect(entry.title).toBe(
      `Event could not be confirmed: ${alertText('**Hike**')}`,
    );
    expect(entry.description).toContain('failed 3 runs in a row');
    expect(entry.description).toContain('Hosts: Hana (4242)');
    expect(entry.description).toContain(HISTORY);
  });

  it('the rate-limit key is per event and kind', () => {
    expect(alertedKey('311000001', 'deleted')).toBe(
      'event-audit-alerted-311000001-deleted',
    );
  });
});

describe('eventHistoryPath', () => {
  it('only for an all-digit id', () => {
    expect(eventHistoryPath('311000001')).toBe('/dashboard/events/311000001');
    expect(eventHistoryPath('abc')).toBeUndefined();
    expect(eventHistoryPath('')).toBeUndefined();
  });
});

describe('explainedBySite', () => {
  const H = { id: '1', name: 'H' };
  const A = { id: '2', name: 'A' };
  const B = { id: '3', name: 'B' };
  const at = (minute: number) =>
    new Date(Date.parse('2026-11-10T18:00:00Z') + minute * 60_000);
  const hosts = (before: unknown, after: unknown) =>
    change({
      kind: 'host_changed',
      oldValue: { hosts: before },
      newValue: { hosts: after },
    });
  const site = (
    memberId: string,
    action: 'add' | 'remove',
    minute = 1,
    eventId = '311000001',
  ) => ({ eventId, memberId, action, at: at(minute) });

  it('is true when the site made the whole difference', () => {
    expect(explainedBySite(hosts([H], [H, A]), [site('2', 'add')])).toBe(true);
    expect(explainedBySite(hosts([H, A], [H]), [site('2', 'remove')])).toBe(
      true,
    );
    // Added, stepped down, and another added.
    expect(
      explainedBySite(hosts([H], [B, H]), [
        site('2', 'add', 1),
        site('2', 'remove', 2),
        site('3', 'add', 3),
      ]),
    ).toBe(true);
  });

  it('is false when anyone else changed too', () => {
    const add = [site('2', 'add')];
    expect(explainedBySite(hosts([H], [H, A, B]), add)).toBe(false);
    expect(explainedBySite(hosts([H, B], [H, A]), add)).toBe(false);
    expect(explainedBySite(hosts([H], [A]), add)).toBe(false);
  });

  it('is false when what the site did is not what is seen', () => {
    expect(explainedBySite(hosts([H], [H, A]), [])).toBe(false);
    expect(explainedBySite(hosts([H], [H, B]), [site('2', 'add')])).toBe(false);
    expect(
      explainedBySite(hosts([H], [H, A]), [site('2', 'add'), site('3', 'add')]),
    ).toBe(false);
    expect(
      explainedBySite(hosts([H], [H, A]), [
        site('2', 'add', 1),
        site('2', 'remove', 2),
      ]),
    ).toBe(false);
  });

  describe('changes made while the snapshot was read', () => {
    // The run started at minute 3 and saw the change at minute 5.
    const start = at(3);
    const two = [site('2', 'add', 1), site('3', 'add', 4)];

    it('one the snapshot was too early for does not hide the others', () => {
      expect(explainedBySite(hosts([H], [H, A]), two, start)).toBe(true);
    });

    it('one the snapshot did see counts', () => {
      expect(explainedBySite(hosts([H], [H, A, B]), two, start)).toBe(true);
      expect(explainedBySite(hosts([H], [H, B]), [two[1]], start)).toBe(true);
    });

    it('anything else is still not explained', () => {
      const C = { id: '4', name: 'C' };
      expect(explainedBySite(hosts([H], [H, C]), two, start)).toBe(false);
      expect(explainedBySite(hosts([H], [H, A, C]), two, start)).toBe(false);
      // The one from before the run has to be there.
      expect(explainedBySite(hosts([H], [H, B]), two, start)).toBe(false);
      expect(explainedBySite(hosts([H, A], [H]), two, start)).toBe(false);
    });
  });

  it('counts only this event, and only what came before the change was seen', () => {
    const seen = hosts([H], [H, A]);
    expect(explainedBySite(seen, [site('2', 'add', 1, '9')])).toBe(false);
    expect(explainedBySite(seen, [site('2', 'add', 6)])).toBe(false);
  });

  it('is false for hosts that cannot be read, and for any other kind', () => {
    const add = [site('2', 'add')];
    expect(explainedBySite(hosts(null, [A]), add)).toBe(false);
    expect(explainedBySite(change(), add)).toBe(false);
  });
});
