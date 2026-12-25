import dayjs from 'dayjs';
import { ClientError, GraphQLClient } from 'graphql-request';
import { Logger } from 'tslog';
import Configuration from '../../../configuration.js';
import {
  FetchInit,
  FetchUrl,
  boundedFetch,
} from '../../../util/boundedFetch.js';
import { cachedClientRequest } from '../cacheClientHelper.js';
import {
  announceEvent,
  closeEventRsvps,
  createEvent,
  deleteEvent,
  editEvent,
  publishEventDraft,
} from './mutations.js';
import { throwOnPayloadErrors } from './payloadErrors.js';
import {
  getEvent,
  getEventForAnnounce,
  getEventForAudit,
  getEventForCheckin,
  getEventForFees,
  getEventForCopy,
  getEventForHosts,
  getEventRsvps,
  getEventRsvpsForCheckin,
  getEventRsvpsForFees,
  getEventRsvpsForSnapshot,
  getGroupEvents,
  getGroupEventsCount,
  getGroupEventsForAudit,
  getGroupEventsForSnapshot,
  getGroupMembersByIds,
  getGroupMembershipsByIds,
  getHostedEvents,
  getGroupMemberships,
  groupMembershipsByStatusQuery,
  PendingMembershipStatus,
  getMemberRsvps,
  getSelfPastRsvpCount,
  getSelfId,
  getSelfPastRsvpEvents,
  getUserInfo,
  getUserMembershipInfo,
  getEventRsvpsForDropOuts,
} from './queries.js';
import {
  AnnounceEventInput,
  AnnounceEventResponse,
  AuditEventNode,
  BaseUserInfo,
  CloseEventRsvpsInput,
  CloseEventRsvpsResponse,
  CreateEventInput,
  CreateEventResponse,
  DeleteEventInput,
  DeleteEventResponse,
  EditEventInput,
  EditEventResponse,
  EventSummary,
  FeeRsvpNode,
  GetEventRsvpsForFeesResponse,
  SnapshotEventNode,
  SnapshotRsvpNode,
  GetEventForAnnounceResponse,
  GetEventForAuditResponse,
  GetEventForCopyResponse,
  GetEventForCheckinResponse,
  GetEventForFeesResponse,
  GetEventForHostsResponse,
  GetEventResponse,
  GetEventRsvpsInput,
  GetEventRsvpsForSnapshotResponse,
  GetEventRsvpsResponse,
  GetGroupEventsCountInput,
  GetGroupEventsCountResponse,
  GetGroupEventsForAuditResponse,
  GetGroupEventsForSnapshotResponse,
  GetGroupEventsInput,
  GetGroupEventsResponse,
  GetHostedEventsInput,
  GetHostedEventsResponse,
  GetGroupMembersByIdsInput,
  GetGroupMembershipsByIdsResponse,
  GetGroupMembershipsInput,
  GetGroupMembershipsResponse,
  GetGroupMembersByIdsResponse,
  GetMemberRsvpsInput,
  GetMemberRsvpsResponse,
  GetSelfPastRsvpEventsInput,
  GetSelfPastRsvpEventsResponse,
  GetUserInfoResponse,
  GetUserMembershipInfoInput,
  GetUserMembershipInfoResponse,
  GroupEventFilter,
  MemberRsvpFilter,
  MeetupGroupMember,
  PaginatedData,
  PaginationInput,
  PublishEventDraftInput,
  PublishEventDraftResponse,
  RsvpFilter,
  GetEventRsvpsForDropOutsResponse,
} from './types.js';

const logger = new Logger({ name: 'GqlMeetupClient' });

// Matches the page size getPaginatedData already uses successfully against
// Meetup's API.
const MEMBER_LOOKUP_PAGE_SIZE = 100;
const MEMBER_RSVP_PAGE_SIZE = 100;

/**
 * Applied client-wide rather than to the roster query alone.
 *
 * Undici sets no total-request deadline, so a stalled connection to Meetup
 * never rejects. That is survivable on an interactive command -- the
 * interaction times out and a human retries -- but the roster walk runs
 * inside the daily digest after the day-claim is taken, where a hang means no
 * digest, no error and no retry until someone notices.
 *
 * Deliberately generous. This is a guard against hanging forever, not a
 * latency budget: the point is that every request terminates, and 30s is far
 * beyond anything a healthy Meetup query takes, so no existing caller's
 * behaviour changes. Tightening it toward real latencies would start failing
 * slow-but-working queries, which is a different and worse bug.
 */
const GQL_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The group came back null. Named and self-describing because this is the
 * one error on the roster path an organizer can actually act on, and it
 * reaches them through the digest's degraded-sweep alert.
 */
export class MeetupGroupUnreadableError extends Error {
  /** Composed here rather than lifted from a response body; see below. */
  readonly organizerSafeMessage = true;

  constructor(urlname: string) {
    super(
      `Meetup returned no group for "${urlname}": the organizer token cannot ` +
        'read this group -- check that the grant is still valid and was made ' +
        'by an organizer of it.',
    );
    this.name = 'MeetupGroupUnreadableError';
  }
}

/**
 * A ClientError's message is JSON of its whole response and request: for
 * the snapshot listing, partial data (venue coordinates, host names) would
 * reach any log that prints it. This keeps the status, headers and the
 * GraphQL error messages, and drops the data, the raw body and the query.
 * Anything else is returned as is.
 */
export function withoutResponseData(
  error: unknown,
  operation: string,
): unknown {
  if (!(error instanceof ClientError)) {
    return error;
  }
  const { status, headers, errors } = error.response;
  return new ClientError(
    {
      status,
      headers,
      errors: errors?.map((e) => ({ message: String(e.message) })),
    } as ClientError['response'],
    { query: operation },
  );
}

export class GqlMeetupClient {
  private client: GraphQLClient;

  private readonly bypassCache: boolean;

  /**
   * `timeoutMs` overrides the per-request deadline (default 30 s). The
   * organizer account check passes a short one: it runs inside the
   * credential lock, whose idle-in-transaction timeout is 45 s.
   * `bypassCache` makes the cached read methods skip the request cache
   * entirely (see `cached`).
   */
  constructor(
    accessToken: string,
    options: { timeoutMs?: number; bypassCache?: boolean } = {},
  ) {
    this.bypassCache = options.bypassCache ?? false;
    const timeoutMs = options.timeoutMs ?? GQL_REQUEST_TIMEOUT_MS;
    this.client = new GraphQLClient(Configuration.meetup.endpoint, {
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
      fetch: (url: FetchUrl, init?: FetchInit) =>
        boundedFetch(url, init, timeoutMs),
    });
  }

  /**
   * cachedClientRequest keys ignore the token. A client that must not share
   * answers with other tokens (the organizer report job) bypasses the cache
   * both ways: it neither reads another token's answer nor leaves its own.
   */
  private cached<TInput, TResponse>(
    name: string,
    input: TInput,
    fn: (input: TInput) => Promise<TResponse>,
  ): Promise<TResponse> {
    return this.bypassCache ? fn(input) : cachedClientRequest(name, input, fn);
  }

  public async customRequest(query: string, args: string): Promise<string> {
    logger.info(
      `Calling customRequest with input: ${JSON.stringify({ query, args })}`,
    );
    try {
      const result = JSON.stringify(
        await this.client.rawRequest(query, JSON.parse(args)),
      );
      logger.info(`customRequest result: ${result}`);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  public async getUserInfo() {
    logger.info(`Calling getUserInfo with input: ${JSON.stringify({})}`);
    try {
      const result =
        await this.client.request<GetUserInfoResponse>(getUserInfo);
      logger.info(`getUserInfo result: ${JSON.stringify(result)}`);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * The token holder's Meetup member id, all digits. Unlike getUserInfo it
   * selects only the id, logs no result, and logs a failure by error name
   * only: a ClientError's message embeds Meetup's response body.
   */
  public async getSelfId(): Promise<string> {
    let result: { self: { id?: unknown } | null } | undefined;
    try {
      result = await this.client.request<{ self: { id?: unknown } | null }>(
        getSelfId,
      );
    } catch (error: unknown) {
      // ClientError's own name is plain "Error"; its status is a number.
      const what =
        error instanceof ClientError
          ? `ClientError HTTP ${String(error.response?.status)}`
          : error instanceof Error
            ? error.name
            : 'unknown error';
      logger.error(`getSelfId failed: ${what}`);
      throw error;
    }
    const id = result?.self?.id;
    if (typeof id !== 'string' || !/^[0-9]{1,20}$/.test(id)) {
      throw new Error('Meetup returned no usable member id');
    }
    return id;
  }

  public async getUserMembershipInfo() {
    logger.info(
      `Calling getUserMembershipInfo with input: ${JSON.stringify({})}`,
    );
    try {
      const result = await this.client.request<
        GetUserMembershipInfoResponse,
        GetUserMembershipInfoInput
      >(getUserMembershipInfo, {
        urlname: Configuration.meetup.groupUrlName,
      });
      logger.info(`getUserMembershipInfo result: ${JSON.stringify(result)}`);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  public async getSelfPastRsvpCount(groupId: string) {
    logger.info(`Calling getSelfPastRsvpCount for group ${groupId}`);
    try {
      const result = await this.client.request<
        { self: { id: string; rsvps: { totalCount: number } } },
        { groupId: string }
      >(getSelfPastRsvpCount, { groupId });
      return result.self.rsvps.totalCount;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * Who the token belongs to, and every past event in the group they RSVP'd
   * yes to or attended, all pages. Not cached: it is user-specific.
   */
  public async getSelfPastRsvpEvents(
    groupId: string,
  ): Promise<{ events: EventSummary[]; meetupId: string }> {
    logger.info(`Calling getSelfPastRsvpEvents for group ${groupId}`);
    const events: EventSummary[] = [];
    let after: string | undefined;
    for (;;) {
      let result: GetSelfPastRsvpEventsResponse;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await this.client.request<
          GetSelfPastRsvpEventsResponse,
          GetSelfPastRsvpEventsInput
        >(getSelfPastRsvpEvents, {
          groupId,
          first: MEMBER_RSVP_PAGE_SIZE,
          after,
        });
      } catch (error) {
        logger.error(error);
        throw error;
      }
      const { id, rsvps } = result.self;
      events.push(...rsvps.edges.map(({ node }) => node.event));
      if (!rsvps.pageInfo.hasNextPage) {
        return { meetupId: id, events };
      }
      after = rsvps.pageInfo.endCursor;
    }
  }

  public async getGroupEvents(
    input: PaginationInput,
    filter?: GroupEventFilter,
  ) {
    logger.info(
      `Calling getGroupEvents with input: ${JSON.stringify({ input, filter })}`,
    );

    let requestFilter = filter;
    let originalBeforeDateTime: number | undefined;
    let originalAfterDateTime: number | undefined;

    if (filter) {
      if (filter.afterDateTime) {
        originalAfterDateTime = dayjs(filter.afterDateTime).valueOf();
      }
      if (filter.beforeDateTime) {
        originalBeforeDateTime = dayjs(filter.beforeDateTime).valueOf();
        // Workaround: Expand query by 1 month to catch events ending later but starting within range
        const beforeDate = dayjs(filter.beforeDateTime);
        requestFilter = {
          ...filter,
          beforeDateTime: beforeDate.add(1, 'month').toISOString(),
        };
      }
    }

    // Can be cached because it doesn't retrieve user specific data
    return this.cached(
      'getGroupEvents',
      {
        urlname: Configuration.meetup.groupUrlName,
        ...input,
        filter: requestFilter,
      },
      async (callbackInput: GetGroupEventsInput) => {
        try {
          const result = await this.client.request<
            GetGroupEventsResponse,
            GetGroupEventsInput
          >(getGroupEvents, callbackInput);

          // Workaround: Filter in code by startDate, because Meetup filters by endDate
          if (
            result.groupByUrlname?.events?.edges &&
            (originalBeforeDateTime !== undefined ||
              originalAfterDateTime !== undefined)
          ) {
            result.groupByUrlname.events.edges =
              result.groupByUrlname.events.edges.filter((edge) => {
                const eventTime = dayjs(edge.node.dateTime).valueOf();
                if (
                  originalAfterDateTime !== undefined &&
                  eventTime < originalAfterDateTime
                ) {
                  return false;
                }
                if (
                  originalBeforeDateTime !== undefined &&
                  eventTime > originalBeforeDateTime
                ) {
                  return false;
                }
                return true;
              });
          }

          // Counts only: the result carries host names and profile URLs.
          const events = result.groupByUrlname?.events;
          logger.info(
            `getGroupEvents page: ${events?.edges?.length ?? 0} events, hasNextPage=${events?.pageInfo?.hasNextPage}`,
          );
          return result;
        } catch (error) {
          logger.error(error);
          throw error;
        }
      },
    );
  }

  /**
   * The member's past hosted events with each one's yes+attended count
   * (Wrapped). One page; callers page with getPaginatedData. Cached under its
   * own name: the pages carry no user-specific data.
   */
  public async getHostedEvents(
    hostId: string,
    input: PaginationInput,
  ): Promise<GetHostedEventsResponse> {
    logger.info(
      `Calling getHostedEvents with input: ${JSON.stringify({ hostId, input })}`,
    );
    return this.cached(
      'getHostedEvents',
      {
        urlname: Configuration.meetup.groupUrlName,
        ...input,
        filter: { status: ['PAST'], hostId },
      },
      async (callbackInput: GetHostedEventsInput) => {
        try {
          const result = await this.client.request<
            GetHostedEventsResponse,
            GetHostedEventsInput
          >(getHostedEvents, callbackInput);
          // Counts only, like every page log.
          const events = result.groupByUrlname?.events;
          logger.info(
            `getHostedEvents page: ${events?.edges?.length ?? 0} events, hasNextPage=${events?.pageInfo?.hasNextPage}`,
          );
          return result;
        } catch (error) {
          logger.error(error);
          throw error;
        }
      },
    );
  }

  /**
   * Like getGroupEvents, but sends the given filter unmodified (no
   * +1-month beforeDateTime expansion) and returns only totalCount. Use
   * this whenever a caller needs a count for an exact window -- the
   * expansion in getGroupEvents exists to catch multi-day events straddling
   * the boundary and would otherwise inflate the count.
   *
   * No production caller since 2026-11-10: every hosted-event count goes
   * through countHostedEvents (a listing filtered by the shared rule),
   * because this total counts cancelled events and Open Houses too. Kept
   * on purpose for an exact-window count that needs no filtering.
   */
  public async getGroupEventsCount(filter?: GroupEventFilter): Promise<number> {
    logger.info(
      `Calling getGroupEventsCount with input: ${JSON.stringify({ filter })}`,
    );
    // Can be cached because it doesn't retrieve user specific data
    return this.cached(
      'getGroupEventsCount',
      {
        urlname: Configuration.meetup.groupUrlName,
        filter,
      },
      async (callbackInput: GetGroupEventsCountInput) => {
        try {
          const result = await this.client.request<
            GetGroupEventsCountResponse,
            GetGroupEventsCountInput
          >(getGroupEventsCount, callbackInput);
          logger.info(`getGroupEventsCount result: ${JSON.stringify(result)}`);
          return result.groupByUrlname.events.totalCount;
        } catch (error) {
          logger.error(error);
          throw error;
        }
      },
    );
  }

  /**
   * Looks up current group members by their Meetup IDs. Only people who are
   * still members of the group resolve; anyone who left is simply absent
   * from the result, so callers must treat misses as "name unknown".
   */
  public async getGroupMembersByIds(
    memberIds: string[],
  ): Promise<BaseUserInfo[]> {
    // Paged rather than one request of `first: memberIds.length`: this
    // lookup decides which suspension rows get recorded, and a response
    // truncated at Meetup's page cap would make every member past it look
    // unknown and have their suspension silently skipped.
    const members: BaseUserInfo[] = [];
    for (
      let start = 0;
      start < memberIds.length;
      start += MEMBER_LOOKUP_PAGE_SIZE
    ) {
      members.push(
        // eslint-disable-next-line no-await-in-loop
        ...(await this.getGroupMembersPage(
          memberIds.slice(start, start + MEMBER_LOOKUP_PAGE_SIZE),
        )),
      );
    }
    return members;
  }

  /**
   * These members' group status and join time, by member id; a member not
   * in the group is absent. Paged like getGroupMembersByIds; not cached (a
   * promotion to organizer should show within the hour).
   */
  public async getGroupMembershipsByIds(
    memberIds: string[],
    { strict = false }: { strict?: boolean } = {},
  ): Promise<Map<string, { status: string; joinTime: string }>> {
    const out = new Map<string, { status: string; joinTime: string }>();
    for (
      let start = 0;
      start < memberIds.length;
      start += MEMBER_LOOKUP_PAGE_SIZE
    ) {
      const page = memberIds.slice(start, start + MEMBER_LOOKUP_PAGE_SIZE);
      logger.info(
        `Calling getGroupMembershipsByIds for ${page.length} members`,
      );
      // eslint-disable-next-line no-await-in-loop
      const result = await this.client.request<
        GetGroupMembershipsByIdsResponse,
        GetGroupMembersByIdsInput
      >(getGroupMembershipsByIds, {
        urlname: Configuration.meetup.groupUrlName,
        memberIds: page.map(Number),
        first: page.length,
      });
      const edges = result.groupByUrlname?.memberships?.edges;
      if (!Array.isArray(edges)) {
        // Not "nobody is a member": the read is unusable, and the
        // candidates page must say so rather than list no one.
        throw new Error('getGroupMembershipsByIds returned no memberships');
      }
      const ids = edges.map((edge) => edge?.node?.id);
      if (
        strict &&
        (result.groupByUrlname.memberships.pageInfo?.hasNextPage !== false ||
          new Set(ids).size < ids.length)
      ) {
        throw new Error('getGroupMembershipsByIds: not the whole answer');
      }
      for (const edge of edges) {
        if (
          strict &&
          (!edge?.metadata?.status ||
            edge.node?.id === undefined ||
            !page.includes(String(edge.node.id)))
        ) {
          // For callers who take "not in the answer" as "has left".
          throw new Error('getGroupMembershipsByIds returned an unusable row');
        }
        if (edge.metadata && edge.node?.id !== undefined) {
          out.set(String(edge.node.id), {
            status: String(edge.metadata.status),
            joinTime: String(edge.metadata.joinTime),
          });
        }
      }
    }
    return out;
  }

  private async getGroupMembersPage(
    memberIds: string[],
  ): Promise<BaseUserInfo[]> {
    logger.info(
      `Calling getGroupMembersByIds with input: ${JSON.stringify({
        memberIds,
      })}`,
    );
    // Can be cached because it doesn't retrieve user specific data
    return this.cached(
      'getGroupMembersByIds',
      {
        urlname: Configuration.meetup.groupUrlName,
        memberIds: memberIds.map(Number),
        first: memberIds.length,
      },
      async (callbackInput: GetGroupMembersByIdsInput) => {
        try {
          const result = await this.client.request<
            GetGroupMembersByIdsResponse,
            GetGroupMembersByIdsInput
          >(getGroupMembersByIds, callbackInput);
          // Counts only: the result carries member names.
          logger.info(
            `getGroupMembersByIds: ${result.groupByUrlname?.memberships?.edges?.length ?? 0} members`,
          );
          return result.groupByUrlname.memberships.edges.map(
            ({ node }) => node,
          );
        } catch (error) {
          logger.error(error);
          throw error;
        }
      },
    );
  }

  /**
   * The events one member RSVP'd to in this group with the given statuses,
   * all pages. Returns undefined when the member isn't in the group any
   * more, so callers can tell "no RSVPs" from "can't see their history".
   *
   * Not cached: no-shows are marked after events and upcoming RSVPs change,
   * so a 12-hour-old answer would mislead the no-show report.
   *
   * `withPaymentInfo` adds each event's fee and description.
   */
  public async getMemberRsvpEvents(
    memberId: string,
    groupId: string,
    filter: MemberRsvpFilter,
    {
      withPaymentInfo = false,
      quiet = false,
      maxPages = Infinity,
      signal,
    }: {
      withPaymentInfo?: boolean;
      /**
       * Logs neither the member id nor the request error (which carries
       * it): only that the call ran, and an error's class.
       */
      quiet?: boolean;
      /** Stops after this many pages and returns what it has. */
      maxPages?: number;
      /** Asks for no further page once aborted, and throws. */
      signal?: AbortSignal;
    } = {},
  ): Promise<EventSummary[] | undefined> {
    logger.info(
      quiet
        ? 'Calling getMemberRsvpEvents'
        : `Calling getMemberRsvpEvents with input: ${JSON.stringify({
            memberId,
            filter,
          })}`,
    );
    const events: EventSummary[] = [];
    let after: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      if (signal?.aborted) {
        throw new Error('getMemberRsvpEvents cancelled');
      }
      let result: GetMemberRsvpsResponse;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await this.client.request<
          GetMemberRsvpsResponse,
          GetMemberRsvpsInput
        >(getMemberRsvps, {
          urlname: Configuration.meetup.groupUrlName,
          memberIds: [Number(memberId)],
          first: MEMBER_RSVP_PAGE_SIZE,
          after,
          filter: { groupId, ...filter },
          // Left out of the request when off, so the other callers send the
          // variables they always did.
          withPaymentInfo: withPaymentInfo || undefined,
        });
      } catch (error) {
        if (quiet) {
          logger.error(
            `getMemberRsvpEvents failed: ${error instanceof Error ? error.name : 'Error'}`,
          );
        } else {
          logger.error(error);
        }
        throw error;
      }
      const membership = result.groupByUrlname.memberships.edges[0];
      if (!membership) {
        return undefined;
      }
      const { rsvps } = membership.node;
      events.push(...rsvps.edges.map(({ node }) => node.event));
      if (!rsvps.pageInfo.hasNextPage) {
        return events;
      }
      after = rsvps.pageInfo.endCursor;
    }
    return events;
  }

  // Deliberately NOT wrapped in cachedClientRequest, unlike getGroupEvents
  // above: the identity sweep diffs today's roster against yesterday's
  // stored snapshot, so this call must always hit the live API. A cached
  // roster would make the sweep compare today's baseline against yesterday's
  // data, which defeats the point of the diff.
  public async getGroupMemberships(input: PaginationInput) {
    logger.info(
      `Calling getGroupMemberships with input: ${JSON.stringify(input)}`,
    );
    try {
      const result = await this.client.request<
        GetGroupMembershipsResponse,
        GetGroupMembershipsInput
      >(getGroupMemberships, {
        urlname: Configuration.meetup.groupUrlName,
        ...input,
      });
      // Meetup answers an unreadable group with a null node and no GraphQL
      // error, so this is the shape an expired or under-scoped organizer
      // grant actually arrives in. Without the check it becomes "cannot read
      // properties of null" from inside the pagination loop, which says
      // nothing about the credential that is the real cause.
      if (!result.groupByUrlname) {
        throw new MeetupGroupUnreadableError(Configuration.meetup.groupUrlName);
      }
      // Counts only, not the full page: this method returns ~60 full roster
      // pages of member names and photo URLs daily, and this repo has a
      // production log-flooding history (a previous feature emitted ~900
      // lines per run before an incident surfaced it).
      const { edges, pageInfo } = result.groupByUrlname.memberships;
      logger.info(
        `getGroupMemberships page: ${edges.length} members, hasNextPage=${pageInfo.hasNextPage}`,
      );
      // The status is on the edge, and pagination keeps only the node.
      return {
        ...result,
        groupByUrlname: {
          ...result.groupByUrlname,
          memberships: {
            ...result.groupByUrlname.memberships,
            edges: edges.map(({ metadata, node }) => ({
              node: node && { ...node, status: metadata?.status ?? null },
            })),
          },
        },
      };
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * One page of the people who asked to join the group and are not in yet,
   * for the daily ban watch. Read-only and never cached. Null when Meetup
   * answers a null group or no memberships: whether it shows pending
   * requests to this credential at all is not known, so an unreadable
   * answer is an ordinary outcome here, not an error. Logs counts only.
   */
  public async getGroupMembershipsByStatus(
    statuses: readonly PendingMembershipStatus[],
    input: PaginationInput,
  ): Promise<PaginatedData<MeetupGroupMember> | null> {
    const query = groupMembershipsByStatusQuery(statuses);
    logger.info(
      `Calling getGroupMembershipsByStatus (${statuses.join(',')}) with input: ${JSON.stringify(input)}`,
    );
    const result = await this.client.request<
      GetGroupMembershipsResponse,
      GetGroupMembershipsInput
    >(query, {
      urlname: Configuration.meetup.groupUrlName,
      ...input,
    });
    const memberships = result.groupByUrlname?.memberships;
    if (!memberships || !Array.isArray(memberships.edges)) {
      logger.info('getGroupMembershipsByStatus: no memberships in the answer');
      return null;
    }
    logger.info(
      `getGroupMembershipsByStatus page: ${memberships.edges.length} members, hasNextPage=${memberships.pageInfo.hasNextPage}`,
    );
    return memberships;
  }

  public async getEventRsvps(
    eventId: string,
    input: PaginationInput,
    filter?: RsvpFilter,
  ) {
    logger.info(
      `Calling getEventRsvps with input: ${JSON.stringify({
        eventId,
        input,
        filter,
      })}`,
    );
    // Can be cached because it doesn't retrieve user specific data
    return this.cached(
      'getEventRsvps',
      {
        eventId,
        ...input,
        filter,
      },
      async (callbackInput: GetEventRsvpsInput) => {
        try {
          const result = await this.client.request<
            GetEventRsvpsResponse,
            GetEventRsvpsInput
          >(getEventRsvps, callbackInput);
          // logger.info(`getEventRsvps result: ${JSON.stringify(result)}`);
          return result;
        } catch (error) {
          logger.error(error);
          throw error;
        }
      },
    );
  }

  public async getEvent(eventId: string) {
    logger.info(`Calling getEvent with input: ${JSON.stringify({ eventId })}`);
    try {
      const result = await this.client.request<GetEventResponse>(getEvent, {
        eventId,
      });
      logger.info(`getEvent result: ${JSON.stringify(result)}`);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * The event audit's listing: the filter exactly as given (no month
   * padding), never cached, one page. Logs counts only, never nodes (they
   * carry host names). A null group is MeetupGroupUnreadableError.
   */
  public async getGroupEventsForAudit(
    input: PaginationInput,
    filter: GroupEventFilter | undefined,
  ): Promise<PaginatedData<AuditEventNode>> {
    logger.info(
      `Calling getGroupEventsForAudit with input: ${JSON.stringify({ input, filter })}`,
    );
    try {
      const result = await this.client.request<
        GetGroupEventsForAuditResponse,
        GetGroupEventsInput
      >(getGroupEventsForAudit, {
        urlname: Configuration.meetup.groupUrlName,
        ...input,
        filter,
      });
      if (!result.groupByUrlname) {
        throw new MeetupGroupUnreadableError(Configuration.meetup.groupUrlName);
      }
      const { edges, pageInfo } = result.groupByUrlname.events;
      logger.info(
        `getGroupEventsForAudit page: ${edges.length} events, hasNextPage=${pageInfo.hasNextPage}`,
      );
      return result.groupByUrlname.events;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * The group snapshot's listing: the filter exactly as given, never cached,
   * one page. Logs counts only. A null group is MeetupGroupUnreadableError.
   */
  public async getGroupEventsForSnapshot(
    input: PaginationInput,
    filter: GroupEventFilter,
  ): Promise<PaginatedData<SnapshotEventNode>> {
    logger.info(
      `Calling getGroupEventsForSnapshot with input: ${JSON.stringify({ input, filter })}`,
    );
    let result: GetGroupEventsForSnapshotResponse;
    try {
      result = await this.client.request<
        GetGroupEventsForSnapshotResponse,
        GetGroupEventsInput
      >(getGroupEventsForSnapshot, {
        urlname: Configuration.meetup.groupUrlName,
        ...input,
        filter,
      });
    } catch (error: unknown) {
      throw withoutResponseData(error, 'getGroupEventsForSnapshot');
    }
    if (!result.groupByUrlname) {
      throw new MeetupGroupUnreadableError(Configuration.meetup.groupUrlName);
    }
    const { edges, pageInfo } = result.groupByUrlname.events;
    logger.info(
      `getGroupEventsForSnapshot page: ${edges.length} events, hasNextPage=${pageInfo.hasNextPage}`,
    );
    return result.groupByUrlname.events;
  }

  /**
   * One page of an event's going and waitlisted RSVPs with guest counts,
   * for event fees. Never cached here (the fee reader keeps it 60 seconds)
   * and never logged: it carries names. null when Meetup has no such event.
   */
  public async getEventRsvpsForFees(
    eventId: string,
    input: PaginationInput,
  ): Promise<PaginatedData<FeeRsvpNode | null> | null> {
    logger.info(`Calling getEventRsvpsForFees for ${eventId}`);
    const result = await this.client.request<GetEventRsvpsForFeesResponse>(
      getEventRsvpsForFees,
      { eventId, ...input },
    );
    return result.event?.rsvps ?? null;
  }

  /**
   * One page of an event's yes, waitlisted and attended RSVPs (ids and
   * statuses only), never cached; null when Meetup has no such event.
   */
  public async getEventRsvpsForSnapshot(
    eventId: string,
    input: PaginationInput,
  ): Promise<PaginatedData<SnapshotRsvpNode> | null> {
    logger.info(
      `Calling getEventRsvpsForSnapshot for ${eventId} with input: ${JSON.stringify(input)}`,
    );
    const result = await this.client.request<GetEventRsvpsForSnapshotResponse>(
      getEventRsvpsForSnapshot,
      { eventId, ...input },
    );
    return result.event?.rsvps ?? null;
  }

  /**
   * One event for the audit, or null when Meetup has no such event: a clean
   * 200 whose `event` is null and no GraphQL errors (checked live with a
   * non-existent id). A null event WITH errors alongside is a resolver
   * failure (rate limit, permission, internal) and throws like any other
   * error, so the caller tries again next run instead of recording a
   * deletion. Not logged in full: it carries host names.
   */
  public async getEventForAudit(
    eventId: string,
  ): Promise<AuditEventNode | null> {
    logger.info(`Calling getEventForAudit for ${eventId}`);
    try {
      const result = await this.client.request<GetEventForAuditResponse>(
        getEventForAudit,
        { eventId },
      );
      return result.event;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * One page of who holds or waits for a spot at an event (ids and statuses
   * only), with the event's status and start; never cached, never logged.
   * null when Meetup has no such event.
   */
  public async getEventRsvpsForDropOuts(
    eventId: string,
    input: PaginationInput,
  ): Promise<GetEventRsvpsForDropOutsResponse['event']> {
    logger.info(`Calling getEventRsvpsForDropOuts for ${eventId}`);
    try {
      const result =
        await this.client.request<GetEventRsvpsForDropOutsResponse>(
          getEventRsvpsForDropOuts,
          { eventId, ...input },
        );
      return result.event;
    } catch (error: unknown) {
      throw withoutResponseData(error, 'getEventRsvpsForDropOuts');
    }
  }

  /** The announce pre-checks' view of an event; null when Meetup has no such event. Not cached: rsvpState changes. */
  public async getEventForAnnounce(
    eventId: string,
  ): Promise<GetEventForAnnounceResponse['event']> {
    logger.info(`Calling getEventForAnnounce for event ${eventId}`);
    const result = await this.client.request<GetEventForAnnounceResponse>(
      getEventForAnnounce,
      { eventId },
    );
    return result.event;
  }

  /**
   * The event a host checks people in at (title, start, length, hosts,
   * group); null when Meetup has none. Never cached.
   */
  public async getEventForCheckin(
    eventId: string,
  ): Promise<GetEventForCheckinResponse['event']> {
    logger.info(`Calling getEventForCheckin for event ${eventId}`);
    const result = await this.client.request<GetEventForCheckinResponse>(
      getEventForCheckin,
      { eventId },
    );
    return result.event;
  }

  /**
   * One page of an event's yes, attended and no-show RSVPs (names and guest
   * counts), never cached; null when Meetup has no such event.
   */
  public async getEventRsvpsForCheckin(
    eventId: string,
    input: PaginationInput,
  ): Promise<PaginatedData<FeeRsvpNode | null> | null> {
    logger.info(`Calling getEventRsvpsForCheckin for ${eventId}`);
    const result = await this.client.request<GetEventRsvpsForFeesResponse>(
      getEventRsvpsForCheckin,
      { eventId, ...input },
    );
    return result.event?.rsvps ?? null;
  }

  /** An event as fee pages need it; null when Meetup has no such event. Not cached here: the fee RSVP reader keeps it. */
  public async getEventForFees(
    eventId: string,
  ): Promise<GetEventForFeesResponse['event']> {
    logger.info(`Calling getEventForFees for event ${eventId}`);
    const result = await this.client.request<GetEventForFeesResponse>(
      getEventForFees,
      { eventId },
    );
    return result.event;
  }

  /** The event before or after a change to its hosts; null when Meetup has none. Never cached. */
  public async getEventForHosts(
    eventId: string,
  ): Promise<GetEventForHostsResponse['event']> {
    logger.info(`Calling getEventForHosts for event ${eventId}`);
    const result = await this.client.request<GetEventForHostsResponse>(
      getEventForHosts,
      { eventId },
    );
    return result.event;
  }

  /**
   * Cancels an event (removeFromCalendar: false) or deletes it. Throws on
   * a payload error or when Meetup does not say success.
   */
  public async deleteEvent(input: DeleteEventInput) {
    logger.info(`Calling deleteEvent with input: ${JSON.stringify({ input })}`);
    try {
      const result = await this.client.request<DeleteEventResponse>(
        deleteEvent,
        { input },
      );
      logger.info(`deleteEvent result: ${JSON.stringify(result)}`);
      throwOnPayloadErrors('deleteEvent', result.deleteEvent?.errors);
      if (result.deleteEvent?.success !== true) {
        throw new Error('deleteEvent did not confirm');
      }
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /** The source of a copy; undefined when Meetup has no such event. Not logged: it carries the description. */
  public async getEventForCopy(
    eventId: string,
  ): Promise<GetEventForCopyResponse['event']> {
    const result = await this.client.request<GetEventForCopyResponse>(
      getEventForCopy,
      { eventId },
    );
    return result.event;
  }

  public async createEvent(input: CreateEventInput) {
    logger.info(`Calling createEvent with input: ${JSON.stringify({ input })}`);
    try {
      const result = await this.client.request<CreateEventResponse>(
        createEvent,
        { input },
      );
      logger.info(`createEvent result: ${JSON.stringify(result)}`);
      // An event that exists is returned even with errors alongside it, so
      // the caller records it rather than creating a second one.
      if (!result.createEvent?.event) {
        throwOnPayloadErrors('createEvent', result.createEvent?.errors);
      }
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  public async editEvent(input: EditEventInput) {
    logger.info(`Calling editEvent with input: ${JSON.stringify({ input })}`);
    try {
      const result = await this.client.request<EditEventResponse>(editEvent, {
        input,
      });
      logger.info(`editEvent result: ${JSON.stringify(result)}`);
      throwOnPayloadErrors('editEvent', result.editEvent?.errors);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  public async closeEventRsvps(input: CloseEventRsvpsInput) {
    logger.info(
      `Calling closeEventRsvps with input: ${JSON.stringify({ input })}`,
    );
    try {
      const result = await this.client.request<CloseEventRsvpsResponse>(
        closeEventRsvps,
        { input },
      );
      logger.info(`closeEventRsvps result: ${JSON.stringify(result)}`);
      throwOnPayloadErrors('closeEventRsvps', result.closeEventRsvps?.errors);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  public async publishEventDraft(input: PublishEventDraftInput) {
    logger.info(
      `Calling publishEventDraft with input: ${JSON.stringify({ input })}`,
    );
    try {
      const result = await this.client.request<PublishEventDraftResponse>(
        publishEventDraft,
        { input },
      );
      logger.info(`publishEventDraft result: ${JSON.stringify(result)}`);
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }

  /**
   * `requireConfirmation` (the host dashboard): the reply must carry this
   * event's id, or it throws. The Discord command keeps "no payload errors
   * is success" until a live reply confirms the shape (the result line
   * below logs it).
   */
  public async announceEvent(
    input: AnnounceEventInput,
    options: { requireConfirmation?: boolean } = {},
  ) {
    logger.info(
      `Calling announceEvent with input: ${JSON.stringify({ input })}`,
    );
    try {
      const result = await this.client.request<AnnounceEventResponse>(
        announceEvent,
        { input },
      );
      logger.info(`announceEvent result: ${JSON.stringify(result)}`);
      // A rejected announcement (already announced, not allowed) is not sent.
      throwOnPayloadErrors('announceEvent', result.announceEvent?.errors);
      // No errors and no event back is no confirmation either.
      if (
        options.requireConfirmation &&
        String(result.announceEvent?.event?.id ?? '') !== input.eventId
      ) {
        throw new Error('announceEvent did not confirm the event');
      }
      return result;
    } catch (error) {
      logger.error(error);
      throw error;
    }
  }
}
