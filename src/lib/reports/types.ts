import type {
  ForgivenNoShow,
  MeetupSaid,
  NoShowSource,
  SiteSays,
} from '../noShows/merge.js';

/**
 * Payload types for stored report snapshots. Everything here is JSON-safe and
 * carries only what the dashboard shows: members are `{ id, name, memberUrl }`
 * and events never include descriptions or fees.
 */
export type ReportType = 'hall_of_fame' | 'no_show';
export const REPORT_TYPES: readonly ReportType[] = ['hall_of_fame', 'no_show'];
export const PAYLOAD_VERSION = 1;

/** A member as stored: never gender, never anything else. */
export interface MemberRef {
  id: string;
  name: string;
  memberUrl: string;
}

/** An event as stored: never description or fee. */
export interface EventRef {
  id: string;
  title: string;
  eventUrl: string;
  dateTime: string;
}

export interface HallOfFameEvent extends EventRef {
  maxTickets: number;
  /**
   * The RSVP count when the report was built: YES, plus ATTENDED if a host
   * ever marks it. Hosts here mark no-shows only, so this is not a count of
   * who attended; never label it "attended".
   */
  attendance: number;
  eventHosts: { member: MemberRef }[];
}

export interface HallOfFameSummary {
  events: number;
  hosts: number;
  newHosts: number;
}

export interface HallOfFamePayload {
  version: 1;
  reportType: 'hall_of_fame';
  /** 'YYYY-MM'; 'YYYY' only for a whole-year command run (never stored). */
  period: string;
  /** ISO instant the report counts up to. */
  asOf: string;
  summary: HallOfFameSummary;
  totalEvents: number;
  /** Ranked as collectHostStats sorts: most events first, ties in first-seen order. */
  hosts: { host: MemberRef; isNew: boolean; events: HallOfFameEvent[] }[];
}

/**
 * What the month's no-show marking looks like. ATTENDED plays no part: hosts
 * here mark no-shows only, so Meetup returns no ATTENDED RSVPs.
 */
export interface AttendanceEvidence {
  /** Non-cancelled events that started before asOf and have a YES RSVP. */
  pastEventsWithRsvps: number;
  /** Of those, how many have at least one NO_SHOW RSVP. */
  eventsWithNoShow: number;
  /** NO_SHOW RSVPs on those events. */
  noShows: number;
}

export interface NoShowSummary {
  /** NO_SHOW RSVPs on the month's events before asOf. */
  noShows: number;
  /** Distinct members with one. */
  members: number;
  warnings: number;
  suspensionCandidates: number;
  /** Every cleared member: both groups below. */
  cleared: number;
  /**
   * Of those, the ones whose no-shows are only more than 12 months old (no
   * suspension after them). Absent from snapshots built before it was stored.
   */
  clearedTooOld?: number;
  departed: number;
}

/** A counted no-show. */
export interface CountedEventRef extends EventRef {
  /** Where it was marked. Only in reports that merged our own marks. */
  source?: NoShowSource;
}

export interface NoShowCasePayload {
  member: MemberRef;
  classification: 'warning' | 'suspension';
  /** Countable no-shows, oldest first. */
  counted: CountedEventRef[];
  since: { day: string; reason: 'twelve-months' | 'last-suspension' };
  /** Suspensions on record (as of the build's suspension cutoff). */
  priorSuspensions: number;
  /** 30 x 2^prior: the suspension this member gets next (for a warning: if they no-show again). */
  recommendedDays: number;
  /** Has hosted at least one PAST group event before asOf (fee waiver). */
  hostedPastEvent: boolean;
}

/** A member whose month no-shows no longer count (see ClearedMember). */
export interface NoShowClearedPayload {
  member: MemberRef;
  /** Their most recent suspension; absent when the no-shows are more than 12 months old. */
  lastSuspendedDay?: string;
  /** The month's no-shows, oldest first. Absent from snapshots built before it was stored. */
  events?: CountedEventRef[];
}

/** Our site and Meetup say different things about one person at one event. */
export interface NoShowDifferencePayload {
  event: EventRef;
  member: MemberRef;
  meetupSays: MeetupSaid;
  siteSays: SiteSays;
  /** Leadership's answer when the report was built; absent until then (merge.ts says what counts). */
  decision?: 'count' | 'were-there';
  /** A mark changed after that answer: it stands, and leadership is asked again. */
  again?: true;
}

export interface NoShowForgivenPayload {
  event: EventRef;
  member: MemberRef;
  /** A host or leadership on our site, or an excused absence on Meetup. */
  by: ForgivenNoShow['by'];
  /** What each side said, for seeing what taking it back would come to. */
  meetupSays: MeetupSaid;
  siteSays: SiteSays;
}

/** What a report had read from our side, to tell later whether it changed. */
export interface NoShowSiteRead {
  /** The month's events. */
  eventIds: string[];
  /** One value for all their marks: another one means that a mark changed. */
  marks: string;
  /** How many of leadership's decisions there had been, about any event. */
  allDecisions: number;
  /** How many times a no-show had been forgiven or that taken back, at any event. */
  allForgiveness: number;
}

export interface NoShowPayload {
  version: 1;
  reportType: 'no_show';
  period: string;
  asOf: string;
  summary: NoShowSummary;
  attendance: AttendanceEvidence;
  cases: NoShowCasePayload[];
  cleared: NoShowClearedPayload[];
  departed: MemberRef[];
  /**
   * The next three only in reports that merged our own marks (the switch
   * `no-shows-both-sources`). The month's differences, then older ones about
   * anyone with a case, at events that could still count for them.
   */
  differences?: NoShowDifferencePayload[];
  /** No-shows that were forgiven or excused, chosen like `differences`. */
  forgiven?: NoShowForgivenPayload[];
  siteRead?: NoShowSiteRead;
}

/**
 * Removes U+0000 only: Postgres JSONB cannot store it, so one member or
 * event with it in their text would make the whole month's save fail.
 * Every other character (RTL marks, emoji, other controls) is kept.
 */
function stripNul(value: string): string {
  // A non-string (malformed Meetup data) is copied as before.
  if (typeof value !== 'string') {
    return value;
  }
  return value.replaceAll('\u0000', '');
}

/** Copies the three stored fields only, so gender and bios never leak in. */
export function toMemberRef(member: {
  id: string;
  name: string;
  memberUrl: string;
}): MemberRef {
  return {
    id: stripNul(member.id),
    name: stripNul(member.name),
    memberUrl: stripNul(member.memberUrl),
  };
}

/** Copies the four stored fields only, so descriptions and fees never leak in. */
export function toEventRef(event: {
  id: string;
  title: string;
  eventUrl: string;
  dateTime: string;
}): EventRef {
  return {
    id: stripNul(event.id),
    title: stripNul(event.title),
    eventUrl: stripNul(event.eventUrl),
    dateTime: stripNul(event.dateTime),
  };
}
