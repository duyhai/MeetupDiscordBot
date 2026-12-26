import crypto from 'crypto';

export interface FeatureInfo {
  name: string;
  description: string;
  /**
   * false until its code is in: the Features page then says so and takes no
   * stage but Off, so a deploy never shows a half-finished feature because
   * its flag was already on. The PR that builds the feature sets it to true.
   */
  built: boolean;
}

/**
 * Every feature that can be shown to some people before others. A key is
 * also the last part of its address (/dashboard/features/:key), so it may
 * not be 'testers'. The key decides who a percentage picks: never rename one.
 */
export const FEATURES = {
  'hosting-path': {
    name: 'Become a host',
    description:
      'Members see the steps to become a host, the guide and the quiz.',
    built: true,
  },
  'drop-out-tracking': {
    name: 'Drop-out tracking',
    description:
      'The bot notes who leaves an event in its last 2 days. Any stage but Off means every event; no page shows it yet.',
    built: true,
  },
  'cohost-daily-post': {
    name: 'Daily co-host post',
    description:
      'One post a day in #cohost-finder. Not about who sees it: only Everyone starts it, and Become a host must be at Everyone too.',
    built: true,
  },
  'event-fees': {
    name: 'Event fees',
    description:
      'Hosts set a fee for an event; people going see how to pay the host.',
    built: true,
  },
  'check-in': {
    name: 'Host check-in',
    description:
      'Hosts check people in at an event, confirm first-timers match their photo and mark no-shows on the site.',
    built: true,
  },
  'photo-checks': {
    name: 'Photo checks',
    description:
      'Leadership marks the people they already know, so hosts are not asked to compare their photo at check-in. ' +
      'Any stage but Off opens the page, to leadership only. Works while host check-in is Off.',
    built: true,
  },
  'no-shows-both-sources': {
    name: 'No-shows from both places',
    description:
      'The staff no-show numbers count marks from Meetup and from host check-in, and hosts can forgive a no-show at their own event. ' +
      'Attendance numbers leave those no-shows out too. ' +
      'Only the last stage counts, for everyone at once, and only while host check-in is not Off.',
    built: true,
  },
  'ban-watch': {
    name: 'Ban watch',
    description:
      'Leadership is alerted when a Meetup or Discord account on the ban list shows up. ' +
      'A name alone never alerts; the New members page shows close names.',
    built: true,
  },
  'reused-picture': {
    name: 'Reused picture check',
    description:
      "Leadership is asked to compare when a group member's profile picture looks like the photo on a ban record.",
    built: true,
  },
  'alert-photos': {
    name: 'Photos in the alerts',
    description:
      'Ban alerts and the daily identity post show the photos to compare. ' +
      'Any stage but Off means every alert. Posted photos stay in Discord until someone deletes the message.',
    built: true,
  },
} as const satisfies Record<string, FeatureInfo>;
export type FeatureKey = keyof typeof FEATURES;

/** In order: each stage includes everyone in the ones before it. */
export const FLAG_STAGES = [
  'off',
  'leadership',
  'beta',
  'percent',
  'on',
] as const;
export type FlagStage = (typeof FLAG_STAGES)[number];

export interface FlagState {
  stage: FlagStage;
  /** 0-100, used only at 'percent'. */
  percent: number;
}

export interface Viewer {
  meetupMemberId: string;
  leadership: boolean;
  betaTester: boolean;
}

/**
 * 0-99, always the same for one member and feature, so a higher percentage
 * only adds people and a lower one removes the most recently added.
 */
export function bucketOf(key: FeatureKey, meetupMemberId: string): number {
  return (
    crypto
      .createHash('sha256')
      .update(`${key}:${meetupMemberId}`)
      .digest()
      .readUInt32BE(0) % 100
  );
}

/** false until the feature's code is in (FeatureInfo.built). */
export function isBuilt(key: FeatureKey): boolean {
  return (FEATURES[key] as FeatureInfo).built === true;
}

/**
 * For what everyone sees at once, like a post in a public channel: only the
 * last stage, never a percentage, not even 100.
 */
export const isForEveryone = (key: FeatureKey, state: FlagState): boolean =>
  isBuilt(key) && state.stage === 'on';

/**
 * Whether the viewer sees the feature. It never replaces a permission check.
 * A feature that is not built is seen by nobody, whatever stage is stored
 * for it: `built: false` is dark by itself, and does not rely on the
 * Features page having refused the stage.
 */
export function isInAudience(
  key: FeatureKey,
  state: FlagState,
  viewer: Viewer,
): boolean {
  if (!isBuilt(key)) {
    return false;
  }
  switch (state.stage) {
    case 'on':
      return true;
    case 'percent':
      return (
        viewer.leadership ||
        viewer.betaTester ||
        bucketOf(key, viewer.meetupMemberId) < state.percent
      );
    case 'beta':
      return viewer.leadership || viewer.betaTester;
    case 'leadership':
      return viewer.leadership;
    default:
      return false;
  }
}
