import { gql } from 'graphql-request';

const UserFragment = gql`
  fragment UserDetails on Member {
    id
    name
    gender
    memberUrl
  }
`;

export const getUserInfo = gql`
  query {
    self {
      ...UserDetails
    }
  }
  ${UserFragment}
`;

/** The token holder's member id and nothing else: no name or profile. */
export const getSelfId = gql`
  query {
    self {
      id
    }
  }
`;

export const getUserMembershipInfo = gql`
  query ($urlname: String!) {
    groupByUrlname(urlname: $urlname) {
      id
      name
      isMember
      membershipMetadata {
        status
        joinTime
        rsvpStats {
          noShowCount
        }
      }
    }
  }
`;

// Attendance history in one request. Verified against the live API: with
// this filter self.rsvps returns 327 for a member whose unfiltered total is
// 413, and a different groupId returns 1 -- so eventStatus/groupId genuinely
// discriminate. rsvpStatus [YES, ATTENDED] matches the per-event filter the
// group scan used, so the counts keep their existing meaning.
export const getSelfPastRsvpCount = gql`
  query ($groupId: ID!) {
    self {
      id
      rsvps(
        first: 1
        filter: {
          groupId: $groupId
          eventStatus: PAST
          rsvpStatus: [YES, ATTENDED]
        }
      ) {
        totalCount
      }
    }
  }
`;

// The same attendance history, as events. A member can always read their own
// RSVPs, whatever their role in the group.
export const getSelfPastRsvpEvents = gql`
  query ($groupId: ID!, $first: Int!, $after: String) {
    self {
      id
      rsvps(
        first: $first
        after: $after
        filter: {
          groupId: $groupId
          eventStatus: PAST
          rsvpStatus: [YES, ATTENDED]
        }
      ) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            event {
              id
              title
              dateTime
              eventUrl
            }
          }
        }
      }
    }
  }
`;

export const getEventRsvps = gql`
  query ($eventId: ID!, $first: Int!, $after: String, $filter: RsvpFilter) {
    event(id: $eventId) {
      id
      rsvps(first: $first, after: $after, filter: $filter) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        yesCount
        totalCount
        edges {
          node {
            status
            member {
              ...UserDetails
            }
          }
        }
      }
    }
  }
  ${UserFragment}
`;

/**
 * A page of the group's events. featuredEventPhoto.thumbUrl (an 80x80
 * secure.meetupstatic.com URL; seen live on gql2 on 2026-11-17, and the
 * field validated on gql-ext, which this query runs on, on 2026-11-18) is
 * the calendar's list thumbnail; featuredEventPhoto.standardUrl is its
 * tile photo (validated on gql-ext on 2026-11-18: PhotoInfo.standardUrl
 * and highResUrl are defined there, source and type are not; the
 * standard rendition, .../600_<id>.jpeg on secure.meetupstatic.com, is up
 * to 600px wide in the photo's own aspect ratio, 30 to 60 kB; highResUrl
 * is up to the full upload, so it is not used). Both ride on this read,
 * never a request per event. So does the venue's city (Venue.city, validated
 * on gql-ext on 2026-12-22), for the co-host list, and the duration, as the
 * event audit's listing already reads it, for when an event ends.
 */
export const getGroupEvents = gql`
  query (
    $urlname: String!
    $first: Int!
    $after: String
    $filter: GroupEventFilter
  ) {
    groupByUrlname(urlname: $urlname) {
      id
      events(first: $first, after: $after, filter: $filter) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            id
            title
            dateTime
            duration
            eventUrl
            eventHosts {
              member {
                ...UserDetails
              }
            }
            maxTickets
            status
            featuredEventPhoto {
              thumbUrl
              standardUrl
            }
            venue {
              city
            }
          }
        }
      }
    }
  }
  ${UserFragment}
`;

/**
 * A member's past hosted events (Wrapped): the event itself plus how many
 * RSVPs are yes or marked attended. Its own query, so the request cache never
 * serves a getGroupEvents page (which lacks the count) as "0". No hosts: a
 * co-host's name has no business in the request cache or an error log.
 */
export const getHostedEvents = gql`
  query (
    $urlname: String!
    $first: Int!
    $after: String
    $filter: GroupEventFilter
  ) {
    groupByUrlname(urlname: $urlname) {
      id
      events(first: $first, after: $after, filter: $filter) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            id
            title
            dateTime
            eventUrl
            status
            attendance: rsvps(filter: { rsvpStatus: [YES, ATTENDED] }) {
              totalCount
            }
          }
        }
      }
    }
  }
`;

// Sends the filter exactly as given, with no +1-month expansion, so
// totalCount reflects the caller's actual window. Used where only a count is
// needed (e.g. new-host detection), unlike getGroupEvents which pads
// beforeDateTime to catch multi-day events straddling the boundary.
export const getGroupEventsCount = gql`
  query ($urlname: String!, $filter: GroupEventFilter) {
    groupByUrlname(urlname: $urlname) {
      id
      events(first: 1, filter: $filter) {
        totalCount
      }
    }
  }
`;

export const getGroupMembersByIds = gql`
  query ($urlname: String!, $memberIds: [Int!], $first: Int!) {
    groupByUrlname(urlname: $urlname) {
      id
      memberships(first: $first, filter: { memberIds: $memberIds }) {
        edges {
          node {
            ...UserDetails
          }
        }
      }
    }
  }
  ${UserFragment}
`;

/**
 * These members' standing in the group: status (LEADER is an organizer)
 * and when they joined. No names: ids only, for the promotion candidates.
 */
export const getGroupMembershipsByIds = gql`
  query ($urlname: String!, $memberIds: [Int!], $first: Int!) {
    groupByUrlname(urlname: $urlname) {
      id
      memberships(first: $first, filter: { memberIds: $memberIds }) {
        pageInfo {
          hasNextPage
        }
        edges {
          metadata {
            status
            joinTime
          }
          node {
            id
          }
        }
      }
    }
  }
`;

// One member's RSVPs in this group, reached through the group's member list
// (there is no root query by member ID). Meetup honours groupId and the
// statuses, but not reliably startDate/endDate, so callers filter by date.
// The fee and description are opt-in: only the no-show report's upcoming-RSVP
// lookup reads them, and descriptions would bloat the long past-RSVP lists.
export const getMemberRsvps = gql`
  query (
    $urlname: String!
    $memberIds: [Int!]
    $first: Int!
    $after: String
    $filter: RsvpFilter
    $withPaymentInfo: Boolean = false
  ) {
    groupByUrlname(urlname: $urlname) {
      id
      memberships(first: 1, filter: { memberIds: $memberIds }) {
        edges {
          node {
            id
            rsvps(first: $first, after: $after, filter: $filter) {
              pageInfo {
                hasNextPage
                hasPreviousPage
                startCursor
                endCursor
              }
              totalCount
              edges {
                node {
                  event {
                    id
                    title
                    dateTime
                    eventUrl
                    description @include(if: $withPaymentInfo)
                    feeSettings @include(if: $withPaymentInfo) {
                      amount
                      currency
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * The whole roster. No status filter: Meetup's answer also holds people who
 * are not in the group, so each comes with their status.
 */
export const getGroupMemberships = gql`
  query ($urlname: String!, $first: Int, $after: String) {
    groupByUrlname(urlname: $urlname) {
      id
      memberships(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          metadata {
            status
          }
          node {
            id
            name
            username
            memberPhoto {
              id
              thumbUrl
              standardUrl
            }
          }
        }
      }
    }
  }
`;

/** The membership statuses of someone who asked to join and is not in yet. */
export const PENDING_MEMBERSHIP_STATUSES = ['PENDING', 'UNAPPROVED'] as const;
export type PendingMembershipStatus =
  (typeof PENDING_MEMBERSHIP_STATUSES)[number];

/**
 * The group's memberships in the given statuses: people who asked to join.
 * Read-only. The statuses are written into the query as enum literals (from
 * the fixed list above, never free text), so the query does not depend on
 * how the schema declares the filter's list type. No photo URL but the
 * thumb: nothing here is downloaded.
 */
export function groupMembershipsByStatusQuery(
  statuses: readonly PendingMembershipStatus[],
): string {
  if (
    statuses.length === 0 ||
    !statuses.every((status) => PENDING_MEMBERSHIP_STATUSES.includes(status))
  ) {
    throw new RangeError('unknown membership status');
  }
  return gql`
  query ($urlname: String!, $first: Int, $after: String) {
    groupByUrlname(urlname: $urlname) {
      id
      memberships(first: $first, after: $after, filter: { status: [${statuses.join(', ')}] }) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            id
            name
            username
            memberPhoto {
              id
              thumbUrl
            }
          }
        }
      }
    }
  }
`;
}

/**
 * What copying an event needs: its content, settings and hosts (the copy
 * is refused unless the signed-in host is one of them). No RSVPs, no names.
 */
export const getEventForCopy = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      eventUrl
      title
      description
      dateTime
      duration
      group {
        urlname
      }
      maxTickets
      guestLimit
      howToFindUs
      featuredEventPhoto {
        id
      }
      venue {
        id
      }
      eventHosts {
        member {
          id
        }
      }
    }
  }
`;

/**
 * What the announce pre-checks need: when the event starts and was
 * created, whether RSVPs are open (rsvpState as the organizer login sees
 * it), and the hosts for the alerts. No description, no RSVPs.
 */
export const getEventForAnnounce = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      title
      eventUrl
      dateTime
      createdTime
      rsvpState
      rsvpSettings {
        rsvpsClosed
      }
      status
      eventHosts {
        member {
          id
          name
        }
      }
    }
  }
`;

/**
 * What fee pages need to know an event by: that it is this group's, that
 * it is published and not cancelled, when it starts and how long it runs,
 * and who hosts it.
 * Checked against gql-ext without a token on 2026-12-23 (group { id } and
 * status validate). See src/lib/hosts/meetupFeeRsvps.ts.
 */
export const getEventForFees = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      title
      eventUrl
      dateTime
      duration
      status
      group {
        id
      }
      eventHosts {
        member {
          id
          name
        }
      }
    }
  }
`;

/**
 * What changing an event's hosts needs, before and after: every host, and
 * the title and RSVP settings that must not change with them.
 */
export const getEventForHosts = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      title
      status
      dateTime
      rsvpState
      maxTickets
      guestLimit
      rsvpSettings {
        rsvpsClosed
        rsvpOpenTime
        rsvpCloseTime
      }
      eventHosts {
        member {
          id
        }
      }
    }
  }
`;

export const getEvent = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      title
      description
    }
  }
`;

/**
 * The event audit's node (src/lib/eventAudit): what a snapshot keeps. Every
 * field was checked live against gql-ext with the organizer token
 * (2026-11-10): `going` / `waiting` do not exist on Event, so the counts
 * come from the RSVP connection with a status filter. No description, no
 * member photos.
 */
const AUDIT_NODE = `
            id
            title
            status
            dateTime
            createdTime
            duration
            eventUrl
            venue {
              id
            }
            featuredEventPhoto {
              id
            }
            eventHosts {
              member {
                id
                name
              }
            }
            rsvpSettings {
              rsvpsClosed
            }
            yes: rsvps(filter: { rsvpStatus: [YES] }) {
              totalCount
            }
            waitlist: rsvps(filter: { rsvpStatus: [WAITLIST] }) {
              totalCount
            }`;

export const getGroupEventsForAudit = gql`
  query (
    $urlname: String!
    $first: Int!
    $after: String
    $filter: GroupEventFilter
  ) {
    groupByUrlname(urlname: $urlname) {
      id
      events(first: $first, after: $after, filter: $filter) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {${AUDIT_NODE}
          }
        }
      }
    }
  }
`;

export const getEventForAudit = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {${AUDIT_NODE}
    }
  }
`;

/**
 * One page of everyone who holds or waits for a spot at an event, for
 * drop-out tracking (src/lib/eventAudit/dropOuts.ts): status and member id
 * only. The attendance statuses are in the filter so that a host marking
 * attendance does not look like people leaving. The event's own status and
 * start come in the same answer. Validated token-free on gql-ext 2026-12-23.
 */
export const getEventRsvpsForDropOuts = gql`
  query ($eventId: ID!, $first: Int!, $after: String) {
    event(id: $eventId) {
      id
      status
      dateTime
      rsvps(
        first: $first
        after: $after
        filter: {
          rsvpStatus: [
            YES
            WAITLIST
            YES_PENDING_PAYMENT
            ATTENDED
            NO_SHOW
            EXCUSED_ABSENCE
          ]
        }
      ) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            status
            member {
              id
            }
          }
        }
      }
    }
  }
`;

/**
 * The group snapshot's listing (src/lib/snapshot): the filter exactly as
 * given, never cached. Member ids only, except each host's name, which
 * every public event page shows: kept apart in meetup_host_names for the
 * host leaderboard, never beside RSVPs. The venue's coordinates are rounded
 * to a ~1 km grid at ingest (snapshot/meetup.ts) and never stored exactly.
 */
export const getGroupEventsForSnapshot = gql`
  query (
    $urlname: String!
    $first: Int!
    $after: String
    $filter: GroupEventFilter
  ) {
    groupByUrlname(urlname: $urlname) {
      id
      events(first: $first, after: $after, filter: $filter) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            id
            title
            status
            dateTime
            eventUrl
            eventHosts {
              member {
                id
                name
              }
            }
            attendance: rsvps(filter: { rsvpStatus: [YES, ATTENDED] }) {
              totalCount
            }
            waitlist: rsvps(filter: { rsvpStatus: [WAITLIST] }) {
              totalCount
            }
            eventType
            venue {
              lat
              lon
              city
            }
          }
        }
      }
    }
  }
`;

/**
 * One page of an event's going and waitlisted RSVPs, with each one's guest
 * count, for event fees. Asks for the three attendance marks as well, which
 * take the place of YES once a host marks someone on Meetup. Its own query,
 * so that nothing else depends on Rsvp.guestsCount: the field passes schema
 * validation on gql-ext (checked token-free on 2026-12-23), but whether it
 * carries real numbers for the organizer credential is not known. See
 * src/lib/hosts/meetupFeeRsvps.ts.
 */
export const getEventRsvpsForFees = gql`
  query ($eventId: ID!, $first: Int!, $after: String) {
    event(id: $eventId) {
      id
      rsvps(
        first: $first
        after: $after
        filter: {
          rsvpStatus: [YES, WAITLIST, ATTENDED, NO_SHOW, EXCUSED_ABSENCE]
        }
      ) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            status
            guestsCount
            member {
              id
              name
            }
          }
        }
      }
    }
  }
`;

/**
 * The event a host checks people in at: getEventForFees plus its venue.
 * Its length (Event.duration) is an ISO 8601 duration, as getEventForCopy
 * reads it. No RSVPs, no description, no photos.
 */
export const getEventForCheckin = gql`
  query ($eventId: ID!) {
    event(id: $eventId) {
      id
      title
      eventUrl
      dateTime
      duration
      venue {
        name
      }
      status
      group {
        id
      }
      eventHosts {
        member {
          id
          name
        }
      }
    }
  }
`;

/**
 * One page of the people a host checks in: everyone who said yes, whatever
 * Meetup's attendance screen has since made of them (ATTENDED, NO_SHOW), so
 * nobody falls off the list after the event. Names and guest counts only:
 * no photos, no waitlist. Read only.
 */
export const getEventRsvpsForCheckin = gql`
  query ($eventId: ID!, $first: Int!, $after: String) {
    event(id: $eventId) {
      id
      rsvps(
        first: $first
        after: $after
        filter: { rsvpStatus: [YES, ATTENDED, NO_SHOW] }
      ) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            status
            guestsCount
            member {
              id
              name
            }
          }
        }
      }
    }
  }
`;

/** One page of an event's yes, waitlisted and attended RSVPs: status and member id only. */
export const getEventRsvpsForSnapshot = gql`
  query ($eventId: ID!, $first: Int!, $after: String) {
    event(id: $eventId) {
      id
      rsvps(
        first: $first
        after: $after
        filter: { rsvpStatus: [YES, WAITLIST, ATTENDED] }
      ) {
        pageInfo {
          hasNextPage
          hasPreviousPage
          startCursor
          endCursor
        }
        totalCount
        edges {
          node {
            status
            member {
              id
            }
          }
        }
      }
    }
  }
`;
