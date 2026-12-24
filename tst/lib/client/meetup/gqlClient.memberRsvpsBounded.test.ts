import nock from 'nock';
import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../../src/configuration.js';
import { GqlMeetupClient } from '../../../../src/lib/client/meetup/gqlClient.js';
import { MemberRsvpFilter } from '../../../../src/lib/client/meetup/types.js';

const ENDPOINT = new URL(Configuration.meetup.endpoint);
const FILTER: MemberRsvpFilter = {
  rsvpStatus: ['YES', 'WAITLIST'],
  eventStatus: ['UPCOMING'],
};

afterEach(() => {
  nock.cleanAll();
  vi.restoreAllMocks();
});

/** A page of one RSVP that always claims another page, on a fresh cursor. */
function endlessRsvps(status = 200): { requests: () => number } {
  let requests = 0;
  nock(ENDPOINT.origin)
    .post(ENDPOINT.pathname)
    .times(50)
    .reply(status, () => {
      requests += 1;
      return {
        data: {
          groupByUrlname: {
            id: 'g',
            memberships: {
              edges: [
                {
                  node: {
                    id: 'm',
                    rsvps: {
                      pageInfo: {
                        hasNextPage: true,
                        endCursor: `c${requests}`,
                      },
                      edges: [
                        {
                          node: {
                            event: {
                              id: String(500 + requests),
                              dateTime: '2027-01-01T00:00:00Z',
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      };
    });
  return { requests: () => requests };
}

function everyLoggedLine(): () => string {
  const spies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(Logger.prototype, level),
  );
  return () =>
    spies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((arg) => {
        if (arg instanceof Error) {
          return `${arg.name} ${arg.message} ${JSON.stringify(arg)}`;
        }
        return String(arg);
      })
      .join('\n');
}

describe('GqlMeetupClient.getMemberRsvpEvents, bounded and quiet', () => {
  it('stops after maxPages and returns what it has', async () => {
    const meetup = endlessRsvps();
    const events = await new GqlMeetupClient('t').getMemberRsvpEvents(
      '1001',
      'g',
      FILTER,
      { maxPages: 3 },
    );
    expect(meetup.requests()).toBe(3);
    expect(events?.map((event) => event.id)).toEqual(['501', '502', '503']);
  });

  it('asks nothing once the signal is aborted', async () => {
    const meetup = endlessRsvps();
    const cancel = new AbortController();
    cancel.abort();
    await expect(
      new GqlMeetupClient('t').getMemberRsvpEvents('1001', 'g', FILTER, {
        signal: cancel.signal,
      }),
    ).rejects.toThrow('cancelled');
    expect(meetup.requests()).toBe(0);
  });

  it('stops between pages when the signal is aborted mid-walk', async () => {
    const meetup = endlessRsvps();
    const cancel = new AbortController();
    const walk = new GqlMeetupClient('t').getMemberRsvpEvents(
      '1001',
      'g',
      FILTER,
      { signal: cancel.signal, maxPages: 40 },
    );
    cancel.abort();
    await expect(walk).rejects.toThrow('cancelled');
    expect(meetup.requests()).toBeLessThanOrEqual(1);
  });

  it('quiet: never logs the member id, on success or failure', async () => {
    const lines = everyLoggedLine();
    endlessRsvps();
    await new GqlMeetupClient('t').getMemberRsvpEvents('1001', 'g', FILTER, {
      quiet: true,
      maxPages: 1,
    });
    nock.cleanAll();
    endlessRsvps(500);
    await expect(
      new GqlMeetupClient('t').getMemberRsvpEvents('1001', 'g', FILTER, {
        quiet: true,
        maxPages: 1,
      }),
    ).rejects.toThrow();
    expect(lines()).not.toContain('1001');
    expect(lines()).toContain('getMemberRsvpEvents');
  });

  it('not quiet: logs as it always did', async () => {
    const lines = everyLoggedLine();
    endlessRsvps();
    await new GqlMeetupClient('t').getMemberRsvpEvents('1001', 'g', FILTER, {
      maxPages: 1,
    });
    expect(lines()).toContain('1001');
  });
});
