/** Coming back to one person's row on the check-in page after signing in. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  atPersonRow,
  isCheckinPage,
} from '../../../src/web/host/checkinReturn.js';
import { checkinBody } from '../../../src/web/host/checkinPage.js';
import {
  DAY,
  END,
  HOST_ID,
  idOf,
  markOf,
  sampleEvent,
  sampleView,
} from './checkinFakes.js';
import {
  HOST,
  closeServers,
  locationOf,
  makeHostApp,
  setCookie,
} from './hostHarness.js';

afterEach(closeServers);

const PAGE = '/host/events/900/checkin';

describe('isCheckinPage', () => {
  it('the page, with or without a query, and nothing near it', () => {
    expect(isCheckinPage(PAGE)).toBe(true);
    expect(isCheckinPage(`${PAGE}?person=1002`)).toBe(true);
    for (const path of [
      `${PAGE}/mark`,
      `${PAGE}/`,
      '/host/events/0900/checkin',
      '/host',
      '/events/900/checkin',
    ]) {
      expect(isCheckinPage(path), path).toBe(false);
    }
  });
});

describe('atPersonRow', () => {
  it('adds the row a check-in address names', () => {
    expect(atPersonRow(`${PAGE}?person=1002`)).toBe(
      `${PAGE}?person=1002#p-1002`,
    );
  });

  it('leaves every other address as it is', () => {
    for (const path of [
      PAGE,
      `${PAGE}?person=`,
      `${PAGE}?person=01`,
      `${PAGE}?person=1&person=2`,
      `${PAGE}?person=1-2`,
      '/host/calendar?person=1002',
    ]) {
      expect(atPersonRow(path), path).toBe(path);
    }
  });
});

describe('a link from a note, opened signed out', () => {
  it.each([
    ['with check-in on, at the same row', async () => true, '#p-1002'],
    ['with it off, at the address as given', async () => false, ''],
    [
      'with its switch unreadable, the same',
      async () => {
        throw new Error('down');
      },
      '',
    ],
  ])('a host ends there %s', async (_name, checkin, row) => {
    const { req } = await makeHostApp({
      resolve: vi.fn().mockResolvedValue(HOST),
      checkin,
    });
    const out = locationOf(await req.get(`${PAGE}?person=1002`));
    const next = out.searchParams.get('next') ?? '';
    const start = await req.get(
      `/host/auth/meetup/start?next=${encodeURIComponent(next)}`,
    );
    const done = await req
      .get(
        `/host/auth/meetup/complete?code=c&state=${locationOf(start).searchParams.get('state')}`,
      )
      .set(
        'Cookie',
        ['host_oauth_meetup', 'host_next']
          .map((name) => setCookie(start, name))
          .join('; '),
      );
    expect(done.headers.location).toBe(`${PAGE}?person=1002${row}`);
  });
});

describe('a closed check-in', () => {
  it('still has a row to land on, also for someone who left the list', () => {
    const body = checkinBody(
      sampleView({
        event: sampleEvent({ going: ['Ana', 'Bao'] }),
        marks: [markOf('Ana', 'not-sure'), markOf('Kai', 'not-sure')],
        now: new Date(END.getTime() + 8 * DAY),
      }),
      { csrfToken: 'c', viewerId: HOST_ID, via: 'leadership' },
    ).value;
    expect(body).toContain('This check-in is closed.');
    for (const name of ['Ana', 'Bao', 'Kai'] as const) {
      expect(body.split(`id="p-${idOf(name)}"`), name).toHaveLength(2);
    }
  });
});
