export type MemberGender = 'FEMALE' | 'MALE' | 'NONE' | 'NOT_CHECKED' | 'OTHER';

export interface BaseUserInfo {
  gender: MemberGender;
  id: string;
  memberUrl: string;
  name: string;
}

export interface PaginationInput {
  after?: string;
  before?: string;
  first: number;
  last?: number;
  reverse?: boolean;
}

interface PageInfo {
  endCursor: string;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string;
}

export interface PaginatedData<TData> {
  edges: {
    node: TData;
  }[];
  pageInfo: PageInfo;
  totalCount: number;
}

export interface GetUserInfoResponse {
  self: BaseUserInfo;
}

export interface GetUserMembershipInfoResponse {
  groupByUrlname: {
    id: string;
    isMember: boolean;
    membershipMetadata: {
      joinTime: string;
      rsvpStats: MembershipRsvpStats;
      status: MembershipStatus;
    };
    name: string;
  };
}

export type GetUserMembershipInfoInput = {
  urlname: string;
};

export interface MembershipRsvpStats {
  noShowCount: number;
}

export const MEMBERSHIP_STATUSES = [
  'ABANDONED',
  'ACTIVE',
  // Active member that is not part of the Group's leadership team
  'BLOCKED',
  'BOOTED',
  'BOUNCED',
  'DEAD',
  'GROUP_BLOCKED',
  'GROUP_BLOCKED_ORG',
  'INCOMPLETE',
  'LEADER',
  // Leaders are Organizers, Co-Organizers, Assistant Organizers, OR Event Organizers
  'PENDING',
  // Pending organizer join approval
  'PENDING_PAYMENT',
  // Pending membership dues payment
  'REMOVED',
  'UNAPPROVED',
] as const;
type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export type EventStatus =
  | 'ACTIVE'
  | 'AUTOSCHED'
  | 'AUTOSCHED_CANCELLED'
  | 'AUTOSCHED_DRAFT'
  | 'AUTOSCHED_FINISHED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'CANCELLED_PERM'
  | 'DRAFT'
  | 'PAST'
  | 'PENDING'
  | 'PROPOSED'
  | 'TEMPLATE';

export interface Event {
  dateTime: string;
  /** ISO 8601; absent in a page cached before the query asked for it. */
  duration?: string | null;
  eventHosts: {
    member: BaseUserInfo;
  }[];
  eventUrl: string;
  id: string;
  maxTickets: number;
  status: EventStatus;
  title: string;
  venue?: { city?: string | null } | null;
}

export interface GroupEventFilter {
  // Show only events starting after the specified date.
  afterDateTime?: string;

  // Show only events starting before the specified date.
  beforeDateTime?: string;

  // Show only events hosted by the specified member.
  hostId?: string;

  // Show only events in the specified statuses.
  status?: EventStatus[];

  // Show only events with title matching the specified string (case-insensitive).
  title?: string;
}

export interface RsvpFilter {
  rsvpStatus: RsvpStatus[];
}

type RsvpStatus =
  | 'YES'
  | 'NO'
  | 'WAITLIST'
  | 'MAYBE'
  | 'ATTENDED'
  | 'NO_SHOW'
  | 'HAVENT'
  | 'EXCUSED_ABSENCE'
  | 'YES_PENDING_PAYMENT';

export interface Rsvp {
  member: BaseUserInfo;
  status: RsvpStatus;
}

export interface GetEventRsvpsResponse {
  event: {
    id: string;
    rsvps: PaginatedData<Rsvp>;
  };
}

export type GetEventRsvpsInput = {
  after?: string;
  eventId: string;
  filter?: RsvpFilter;
  first: number;
};

export interface GetGroupEventsResponse {
  groupByUrlname: {
    events: PaginatedData<Event>;
    id: string;
  };
}

export type GetGroupEventsInput = {
  after?: string;
  filter?: GroupEventFilter;
  first: number;
  urlname: string;
};

/** A hosted event with its yes+attended RSVP count (getHostedEvents). No hosts. */
export type HostedEventNode = Pick<
  Event,
  'dateTime' | 'eventUrl' | 'id' | 'status' | 'title'
> & {
  attendance?: { totalCount?: number | null } | null;
};

/** The count, or 0 when Meetup sent none or something that is not a number. */
export function hostedAttendance(node: HostedEventNode): number {
  const count = node.attendance?.totalCount;
  return typeof count === 'number' && Number.isFinite(count) && count >= 0
    ? count
    : 0;
}

export interface GetHostedEventsResponse {
  groupByUrlname: {
    events: PaginatedData<HostedEventNode>;
    id: string;
  };
}

export type GetHostedEventsInput = {
  after?: string;
  filter: GroupEventFilter;
  first: number;
  urlname: string;
};

export interface GetGroupEventsCountResponse {
  groupByUrlname: {
    events: { totalCount: number };
    id: string;
  };
}

export type GetGroupEventsCountInput = {
  filter?: GroupEventFilter;
  urlname: string;
};

export interface GetGroupMembersByIdsResponse {
  groupByUrlname: {
    id: string;
    memberships: {
      edges: { node: BaseUserInfo }[];
    };
  };
}

/** The event fields a member's RSVP list carries. */
export type EventSummary = Pick<
  Event,
  'dateTime' | 'eventUrl' | 'id' | 'title'
> & {
  /** Only fetched when payment info is asked for. */
  description?: string | null;
  /**
   * The fee Meetup lists for the event; null when it is free. Only fetched
   * when payment info is asked for. It says the event costs money, not that
   * a given member has paid.
   */
  feeSettings?: { amount: number | string; currency: string } | null;
};

export interface GetSelfPastRsvpEventsResponse {
  self: {
    id: string;
    rsvps: PaginatedData<{ event: EventSummary }>;
  };
}

export type GetSelfPastRsvpEventsInput = {
  after?: string;
  first: number;
  groupId: string;
};

export interface MemberRsvpFilter {
  eventStatus: ('PAST' | 'UPCOMING')[];
  rsvpStatus: RsvpStatus[];
}

export interface GetMemberRsvpsResponse {
  groupByUrlname: {
    id: string;
    memberships: {
      edges: {
        node: {
          id: string;
          rsvps: PaginatedData<{ event: EventSummary }>;
        };
      }[];
    };
  };
}

export type GetMemberRsvpsInput = {
  after?: string;
  filter: MemberRsvpFilter & { groupId: string };
  first: number;
  memberIds: number[];
  urlname: string;
  withPaymentInfo?: boolean;
};

export interface GetGroupMembershipsByIdsResponse {
  groupByUrlname: {
    id: string;
    memberships: {
      pageInfo?: { hasNextPage: boolean };
      edges: {
        metadata: { status: string; joinTime: string } | null;
        node: { id: string };
      }[];
    };
  };
}

export type GetGroupMembersByIdsInput = {
  first: number;
  memberIds: number[];
  urlname: string;
};

export interface CreateEventInput {
  communicationSettings: {
    chat: boolean;
    comments: boolean;
  };
  description: string;
  duration: string;
  eventHosts: number[];
  featuredPhotoId?: number;
  fundraising: {
    enabled: boolean;
  };
  groupUrlname: string;
  howToFindUs?: string;
  isCopy: boolean;
  publishStatus: string;
  question: string;
  rsvpSettings: {
    guestLimit: number;
    rsvpCloseDuration: string;
    rsvpLimit: number;
    rsvpOpenDuration: string;
  };
  selfRsvp: boolean;
  startDateTime: string;
  title: string;
  topics: number[];
  venueId?: string;
}

/** A validation error Meetup returns inside a mutation's payload (not a GraphQL error). */
export interface PayloadError {
  code: string;
  field?: string | null;
  message: string;
}

export interface CreateEventResponse {
  createEvent: {
    event: { eventUrl: string; id: string } | null;
    errors?: PayloadError[] | null;
  };
}

export type EditEventInput = Partial<CreateEventInput> & { eventId: string };

export interface EditEventResponse {
  editEvent: {
    event: { eventUrl: string; id: string } | null;
    errors?: PayloadError[] | null;
  };
}

export interface MeetupGroupMember {
  id: string;
  /** standardUrl feeds the ban photo fill (D12); highResUrl is never asked for. */
  memberPhoto: {
    id: string;
    thumbUrl: string;
    standardUrl?: string | null;
  } | null;
  name: string | null;
  username: string | null;
  /**
   * Their membership status, on the roster (getGroupMemberships) only. Free
   * text from Meetup and may be missing: read it with standingOf.
   */
  status?: string | null;
}

export interface GetGroupMembershipsResponse {
  // Nullable for real, not defensively: Meetup returns `groupByUrlname: null`
  // -- with no GraphQL error -- when the token cannot read the group, which
  // is precisely what an expired or under-scoped organizer grant looks like.
  // Typing it non-null let `result.groupByUrlname.memberships` compile into a
  // TypeError at the top of the roster walk.
  groupByUrlname: {
    id: string;
    memberships: Omit<PaginatedData<MeetupGroupMember>, 'edges'> & {
      edges: {
        metadata?: { status?: string | null } | null;
        node: MeetupGroupMember;
      }[];
    };
  } | null;
}

export type GetGroupMembershipsInput = {
  after?: string;
  first?: number;
  urlname: string;
};

export interface GetEventForCopyResponse {
  event: {
    id: string;
    eventUrl: string | null;
    title: string | null;
    description: string | null;
    group: { urlname: string } | null;
    dateTime: string;
    duration: string | null;
    maxTickets: number | null;
    guestLimit: number | null;
    howToFindUs: string | null;
    featuredEventPhoto: { id: string } | null;
    venue: { id: string } | null;
    eventHosts: { member: { id: string } | null }[] | null;
  } | null;
}

export interface GetEventResponse {
  event: { description: string; id: string; title: string };
}

export interface CloseEventRsvpsInput {
  eventId: string;
}

export interface CloseEventRsvpsResponse {
  closeEventRsvps: {
    event: { id: string } | null;
    errors?: PayloadError[] | null;
  };
}

export interface PublishEventDraftInput {
  eventId: string;
}

export interface PublishEventDraftResponse {
  publishEventDraft: { event: { id: string } };
}

export interface AnnounceEventInput {
  eventId: string;
}

export interface GetEventForAnnounceResponse {
  event: {
    id: string;
    title: string | null;
    eventUrl: string | null;
    dateTime: string;
    createdTime: string | null;
    rsvpState: string | null;
    rsvpSettings: { rsvpsClosed: boolean | null } | null;
    status: EventStatus | null;
    eventHosts: { member: { id: string; name: string | null } | null }[] | null;
  } | null;
}

/** As Meetup sends it: nothing here is trusted until meetupFeeRsvps reads it. */
export interface GetEventForFeesResponse {
  event: {
    id?: unknown;
    title?: unknown;
    eventUrl?: unknown;
    dateTime?: unknown;
    duration?: unknown;
    status?: unknown;
    group?: { id?: unknown } | null;
    eventHosts?:
      ({ member?: { id?: unknown; name?: unknown } | null } | null)[] | null;
  } | null;
}

/** getEventForFees plus the event's venue's name; every field is validated by its reader. */
export interface GetEventForCheckinResponse {
  event:
    | (NonNullable<GetEventForFeesResponse['event']> & {
        venue?: { name?: unknown } | null;
      })
    | null;
}

export interface GetEventForHostsResponse {
  event: {
    id: string;
    title: string | null;
    status: string | null;
    dateTime: string;
    rsvpState: string | null;
    maxTickets: number | null;
    guestLimit: number | null;
    rsvpSettings: {
      rsvpsClosed: boolean | null;
      rsvpOpenTime: string | null;
      rsvpCloseTime: string | null;
    } | null;
    eventHosts: ({ member: { id: string } | null } | null)[] | null;
  } | null;
}

export interface DeleteEventInput {
  eventId: string;
  /** false cancels (the event stays on the calendar as cancelled); true deletes. */
  removeFromCalendar: boolean;
}

export interface DeleteEventResponse {
  deleteEvent: {
    success: boolean | null;
    errors?: PayloadError[] | null;
  };
}

export interface AnnounceEventResponse {
  announceEvent: {
    event: { id: string } | null;
    errors?: PayloadError[] | null;
  };
}

/**
 * An event as the audit queries return it (src/lib/eventAudit/meetup.ts
 * validates every field). `yes` and `waitlist` are the RSVP connection
 * counts by status (aliases in the query).
 */
export interface AuditEventNode {
  id: unknown;
  title?: unknown;
  status?: unknown;
  dateTime?: unknown;
  createdTime?: unknown;
  duration?: unknown;
  eventUrl?: unknown;
  yes?: { totalCount?: unknown } | null;
  waitlist?: { totalCount?: unknown } | null;
  rsvpSettings?: { rsvpsClosed?: unknown } | null;
  venue?: { id?: unknown } | null;
  featuredEventPhoto?: { id?: unknown } | null;
  eventHosts?:
    ({ member?: { id?: unknown; name?: unknown } | null } | null)[] | null;
}

export interface GetGroupEventsForAuditResponse {
  groupByUrlname: {
    id: string;
    events: PaginatedData<AuditEventNode>;
  } | null;
}

/** As Meetup sends it: nothing here is trusted until eventAudit/meetup.ts reads it. */
export interface GetEventRsvpsForDropOutsResponse {
  event: {
    id?: unknown;
    status?: unknown;
    dateTime?: unknown;
    rsvps: PaginatedData<{
      status?: unknown;
      member?: { id?: unknown } | null;
    } | null>;
  } | null;
}

export interface GetEventForAuditResponse {
  event: AuditEventNode | null;
}

/** A snapshot listing node, unvalidated (src/lib/snapshot/meetup.ts checks it). */
export interface SnapshotEventNode {
  id: unknown;
  title?: unknown;
  status?: unknown;
  dateTime?: unknown;
  eventUrl?: unknown;
  eventHosts?:
    ({ member?: { id?: unknown; name?: unknown } | null } | null)[] | null;
  attendance?: { totalCount?: unknown } | null;
  waitlist?: { totalCount?: unknown } | null;
  eventType?: unknown;
  venue?: { lat?: unknown; lon?: unknown; city?: unknown } | null;
}

/** As Meetup sends it: nothing here is trusted until meetupFeeRsvps reads it. */
export interface FeeRsvpNode {
  status?: unknown;
  guestsCount?: unknown;
  member?: { id?: unknown; name?: unknown } | null;
}

export interface GetEventRsvpsForFeesResponse {
  event: {
    id: string;
    rsvps: PaginatedData<FeeRsvpNode | null>;
  } | null;
}

export interface SnapshotRsvpNode {
  status?: unknown;
  member?: { id?: unknown } | null;
}

export interface GetGroupEventsForSnapshotResponse {
  groupByUrlname: {
    id: string;
    events: PaginatedData<SnapshotEventNode>;
  } | null;
}

export interface GetEventRsvpsForSnapshotResponse {
  event: {
    id: string;
    rsvps: PaginatedData<SnapshotRsvpNode>;
  } | null;
}
