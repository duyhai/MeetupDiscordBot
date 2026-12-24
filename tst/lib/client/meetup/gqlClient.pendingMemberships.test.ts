import nock from 'nock';
import { Logger } from 'tslog';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Configuration from '../../../../src/configuration.js';
import { GqlMeetupClient } from '../../../../src/lib/client/meetup/gqlClient.js';
import { groupMembershipsByStatusQuery } from '../../../../src/lib/client/meetup/queries.js';

const ENDPOINT = new URL(Configuration.meetup.endpoint);

afterEach(() => {
  nock.cleanAll();
  vi.restoreAllMocks();
});

type Body = { query: string; variables: Record<string, unknown> };

/** Answers every request with `data`, recording what was asked. */
function meetupAnswers(data: unknown, status = 200): { bodies: Body[] } {
  const bodies: Body[] = [];
  nock(ENDPOINT.origin)
    .post(ENDPOINT.pathname)
    .times(5)
    .reply(status, (_uri, body: Body) => {
      bodies.push(body);
      return { data };
    });
  return { bodies };
}

const page = (ids: string[]) => ({
  groupByUrlname: {
    id: 'g',
    memberships: {
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
        startCursor: null,
        endCursor: null,
      },
      totalCount: ids.length,
      edges: ids.map((id) => ({
        node: { id, name: 'Test Person', username: null, memberPhoto: null },
      })),
    },
  },
});

describe('GqlMeetupClient.getGroupMembershipsByStatus', () => {
  it('asks for the given statuses, one page, and returns the members', async () => {
    const { bodies } = meetupAnswers(page(['1001', '1002']));
    const got = await new GqlMeetupClient('t').getGroupMembershipsByStatus(
      ['PENDING', 'UNAPPROVED'],
      { first: 100, after: 'c1' },
    );
    expect(got?.edges.map((e) => e.node.id)).toEqual(['1001', '1002']);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].query).toContain(
      'filter: { status: [PENDING, UNAPPROVED] }',
    );
    expect(bodies[0].variables).toEqual({
      urlname: Configuration.meetup.groupUrlName,
      first: 100,
      after: 'c1',
    });
  });

  it('is a query, never a mutation', () => {
    const query = groupMembershipsByStatusQuery(['PENDING']);
    expect(query.trimStart().startsWith('query')).toBe(true);
    expect(query).not.toContain('mutation');
    expect(query).toContain('filter: { status: [PENDING] }');
  });

  it('refuses a status it does not know, before any request', async () => {
    const { bodies } = meetupAnswers(page([]));
    await expect(
      new GqlMeetupClient('t').getGroupMembershipsByStatus(
        ['ACTIVE] }) { x } #' as 'PENDING'],
        { first: 100 },
      ),
    ).rejects.toThrow(RangeError);
    await expect(
      new GqlMeetupClient('t').getGroupMembershipsByStatus([], { first: 100 }),
    ).rejects.toThrow(RangeError);
    expect(bodies).toEqual([]);
  });

  it('returns null when Meetup answers a null group', async () => {
    meetupAnswers({ groupByUrlname: null });
    expect(
      await new GqlMeetupClient('t').getGroupMembershipsByStatus(['PENDING'], {
        first: 100,
      }),
    ).toBeNull();
  });

  it('returns null when the group has no memberships node', async () => {
    meetupAnswers({ groupByUrlname: { id: 'g', memberships: null } });
    expect(
      await new GqlMeetupClient('t').getGroupMembershipsByStatus(['PENDING'], {
        first: 100,
      }),
    ).toBeNull();
  });

  it('logs counts, never a member', async () => {
    const info = vi.spyOn(Logger.prototype, 'info');
    meetupAnswers(page(['1001']));
    await new GqlMeetupClient('t').getGroupMembershipsByStatus(['PENDING'], {
      first: 100,
    });
    const lines = info.mock.calls.flat().map(String).join('\n');
    expect(lines).toContain('1 members');
    expect(lines).not.toMatch(/Test Person|1001/);
  });

  it('throws on an HTTP failure, without retrying', async () => {
    const { bodies } = meetupAnswers(null, 500);
    await expect(
      new GqlMeetupClient('t').getGroupMembershipsByStatus(['PENDING'], {
        first: 100,
      }),
    ).rejects.toThrow();
    expect(bodies).toHaveLength(1);
  });
});
