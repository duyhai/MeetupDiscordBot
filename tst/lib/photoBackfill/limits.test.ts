import { describe, expect, it } from 'vitest';

import {
  LIMITS,
  MAX_TURN_WAIT_MS,
} from '../../../src/lib/repositories/postgresPhotoBackfillRepository.js';
import { SAVE_STEP_DEADLINE_MS } from '../../../src/web/routes/photoChecks.js';

describe('the time limits of a save or undo', () => {
  it('none starts after the page gave up on it', () => {
    expect(MAX_TURN_WAIT_MS).toBeLessThan(SAVE_STEP_DEADLINE_MS);
  });

  it('Postgres speaks first, and one that is given up on lets the next in line have its turn', () => {
    expect(LIMITS.waitMs).toBeLessThan(LIMITS.holdMs);
    expect(LIMITS.holdMs).toBeLessThan(LIMITS.workMs);
    expect(LIMITS.workMs).toBeLessThan(MAX_TURN_WAIT_MS);
  });
});
