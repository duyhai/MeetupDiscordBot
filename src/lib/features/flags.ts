import crypto from 'crypto';

/**
 * Every feature that can be shown to some people before others. A key is
 * also the last part of its address (/dashboard/features/:key), so it may
 * not be 'testers'. The key decides who a percentage picks: never rename one.
 */
export const FEATURES = {
  'hosting-path': {
    name: 'Hosting path',
    description: 'Members see their path to hosting, the guide and the quiz.',
  },
} as const;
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

/** Whether the viewer sees the feature. It never replaces a permission check. */
export function isInAudience(
  key: FeatureKey,
  state: FlagState,
  viewer: Viewer,
): boolean {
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
