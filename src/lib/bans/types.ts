/** A stored ban photo is at most this many bytes (150 KB). */
export const BAN_PHOTO_MAX_BYTES = 153_600;
/** An uploaded ban photo is at most this many pixels on either side. */
export const BAN_PHOTO_MAX_SIDE = 512;
/** Code points. */
export const BAN_NAME_MAX = 500;
/** Code points. */
export const BAN_NOTES_MAX = 2000;
/** Code points. */
export const BAN_LIFT_REASON_MAX = 500;
/** Rows one CSV import may carry. */
export const BAN_IMPORT_MAX_ROWS = 200;
/** Bans the sweep fill looks at in one run. */
export const BAN_FILL_MAX_PER_RUN = 50;

export type BanState = 'active' | 'lifted';
/**
 * 'profile': a live Discord avatar or Meetup photo; 'identity-thumb': a
 * thumbnail the identity monitor stored (Hai, 2026-10-22).
 */
export type BanPhotoSource = 'upload' | 'profile' | 'identity-thumb';
/** What the sweep fill writes: never 'upload'. */
export type BanFillSource = Exclude<BanPhotoSource, 'upload'>;

/** One member_bans row without its photo bytes. */
export interface BanRow {
  id: number;
  /** Meetup member id, digits only. */
  memberId: string;
  memberName: string;
  /** 'YYYY-MM-DD'; null = date unknown. */
  bannedOn: string | null;
  notes: string;
  /** Discord id of the staff member who recorded it. */
  recordedBy: string;
  createdAt: Date;
  hasPhoto: boolean;
  photoSource: BanPhotoSource | null;
  photoUpdatedAt: Date | null;
  /** Discord id of the uploader; null when the sweep filled it. */
  photoUpdatedBy: string | null;
  liftedAt: Date | null;
  liftedBy: string | null;
  liftReason: string | null;
}

export interface BanInsert {
  memberId: string;
  memberName: string;
  bannedOn: string | null;
  notes: string;
  recordedBy: string;
}

export type BanRecordOutcome =
  { ok: true; ban: BanRow } | { ok: false; reason: 'already-banned' };

export type BanImportOutcome =
  | { ok: true; count: number }
  /** `index` is the 0-based input that collided. */
  | { ok: false; reason: 'already-banned'; index: number };

/** What a ban can also be known by: another Meetup id, a Discord id, another name. */
export type BanIdentityKind = 'meetup' | 'discord' | 'name';
/** Extra identities one ban may hold. */
export const BAN_IDENTITIES_MAX = 20;

export interface BanIdentity {
  id: number;
  banId: number;
  kind: BanIdentityKind;
  value: string;
  /** Discord id of the staff member who added it. */
  addedBy: string;
  createdAt: Date;
}

/** Why a ban cannot take one more identity. */
export type BanIdentityRefusal = 'not-active' | 'duplicate' | 'too-many';

export type BanIdentityOutcome =
  | { ok: true; identity: BanIdentity }
  | { ok: false; reason: BanIdentityRefusal };

/** Another ban an account is already on, as its main id or an added one. */
export interface BanHolder {
  banId: number;
  /** The ban's own Meetup member id. */
  memberId: string;
  memberName: string;
  /** False when that ban was lifted. */
  active: boolean;
}

/** Everything the ban watch matcher needs for one active ban. No photo, no notes. */
export interface BanWatchEntry {
  banId: number;
  /** The ban's own member id first, then the added ones. */
  meetupIds: string[];
  discordIds: string[];
  /** The ban's own name first (when it has one), then the added ones. */
  names: string[];
}

/** Where the ban watch saw someone. */
export const BAN_HIT_SOURCES = [
  'roster',
  'rsvp',
  'pending',
  'verify',
  'link',
  'server-join',
  /** The reused-picture check (flag `reused-picture`), never the ban watch. */
  'picture',
] as const;
export type BanHitSource = (typeof BAN_HIT_SOURCES)[number];

/**
 * What a sighting matched a ban on. A `name` is shown on the New members page
 * and is never alerted; stored hits of earlier versions can still have it.
 */
export const BAN_HIT_REASONS = [
  'meetup-id',
  'discord-id',
  'name',
  'picture',
] as const;
export type BanHitReason = (typeof BAN_HIT_REASONS)[number];

/**
 * The reasons that say who someone is. Any other is a likeness, for a person
 * to check: an alert for one never silences a later alert for an id.
 */
export const BAN_CERTAIN_REASONS = [
  'meetup-id',
  'discord-id',
] as const satisfies readonly BanHitReason[];

export function isCertainReason(reason: BanHitReason): boolean {
  return (BAN_CERTAIN_REASONS as readonly BanHitReason[]).includes(reason);
}

/**
 * One alert's identity. The same key is alerted once, and again only when an
 * id match follows an earlier version's name match, or when the person left
 * and came back (a `picture` hit: never again).
 */
export interface BanHitKey {
  banId: number;
  source: BanHitSource;
  /** `m:<meetupId>` or `d:<discordId>`, plus `:e:<eventId>` for an RSVP. */
  subjectKey: string;
}

/**
 * A hit as it is stored: its key plus what the alert needs to be written
 * again later (after a post that failed). Ids only, never a name.
 */
export interface BanHitClaim extends BanHitKey {
  reason: BanHitReason;
  /** The subject's other id (Discord for an `m:` key, Meetup for a `d:` key). */
  otherId?: string;
  /**
   * When it was seen: for the daily run when the run began, for a stored
   * hit that is offered again when it was last seen. Without it, now.
   */
  seenAt?: Date;
}

/** A sighting that was alerted, as stored: who, and whether they left since. */
export interface BanSighting extends BanHitClaim {
  left: boolean;
}

/**
 * Where someone can leave: each is watched, and re-armed, on its own.
 * `pending` is a join request that is gone, accepted or not.
 */
export type BanPlace = 'group' | 'server' | 'pending';

/** A hit key as one string, to compare and collect keys. */
export function banHitId(key: BanHitKey): string {
  return `${key.banId}|${key.source}|${key.subjectKey}`;
}

/**
 * Where a Discord account is what was seen. The same account seen in two of
 * these places is one person arriving in the server, not two sightings: a
 * verify, the link it stored and the server check all find the same one.
 */
export const BAN_DISCORD_SOURCES = [
  'verify',
  'link',
  'server-join',
] as const satisfies readonly BanHitSource[];

export function isDiscordSource(source: BanHitSource): boolean {
  return (BAN_DISCORD_SOURCES as readonly BanHitSource[]).includes(source);
}

/**
 * Which hits are one alert: banHitId, except that a ban's
 * BAN_DISCORD_SOURCES hits on the same subject share one.
 */
export function banHitPersonId(key: BanHitKey): string {
  return isDiscordSource(key.source)
    ? `${key.banId}|discord|${key.subjectKey}`
    : banHitId(key);
}

/**
 * How long a claimed hit is held before another run may post it. Longer
 * than any one post takes; short enough that an alert whose poster died is
 * retried by the next daily run.
 */
export const BAN_HIT_LEASE_MINUTES = 10;
