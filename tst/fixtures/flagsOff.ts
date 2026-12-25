import type { StoredFlag } from '../../src/lib/repositories/postgresFeatureFlagRepository.js';

/**
 * For `vi.mock` of postgresFeatureFlagRepository.js, where the code under
 * test asks a switch by itself: nothing was ever stored, so every feature is
 * Off, as right after a deploy.
 */
export const flagsOff = () => ({
  PostgresFeatureFlagRepository: {
    instance: async () => ({
      get: async (key: StoredFlag['key']): Promise<StoredFlag> => ({
        key,
        stage: 'off',
        percent: 0,
        version: 0,
        changedBy: null,
        changedAt: null,
      }),
      firstOnAt: async (): Promise<Date | null> => null,
    }),
  },
});
