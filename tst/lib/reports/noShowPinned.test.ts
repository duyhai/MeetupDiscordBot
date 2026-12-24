import { describe, expect, it } from 'vitest';

import { buildMonthReports } from '../../../src/lib/reports/monthReports.js';
import { fakeSuspensionRepository } from '../../fixtures/meetup/fakeSuspensions.js';
import {
  PINNED_SUSPENSIONS,
  SEPTEMBER_2026,
  SEPTEMBER_ASOF,
  SEPTEMBER_CUTOFF,
  pinnedWorld,
} from '../../fixtures/meetup/noShowWorld.js';

// Written before the bot read our own check-in marks: a month built from
// Meetup alone must stay exactly this, character for character, and must
// ask Meetup exactly these questions. Never update these two files to make
// a change pass (tst/integration/checkinIsolation.test.ts checks the stored
// row the same way, with check-in marks present).
describe('the report from Meetup alone', () => {
  it('is the pinned report, byte for byte', async () => {
    const world = pinnedWorld();
    const { noShow, hallOfFame } = await buildMonthReports(
      world.client(),
      SEPTEMBER_2026,
      {
        asOf: SEPTEMBER_ASOF,
        suspensionCutoff: SEPTEMBER_CUTOFF,
        groupId: 'g',
        suspensions: fakeSuspensionRepository(PINNED_SUSPENSIONS),
      },
    );
    expect(noShow.summary).toEqual({
      noShows: 7,
      members: 6,
      warnings: 2,
      suspensionCandidates: 2,
      cleared: 1,
      clearedTooOld: 0,
      departed: 1,
    });
    await expect(
      `${JSON.stringify(noShow)}\n${JSON.stringify(hallOfFame)}\n`,
    ).toMatchFileSnapshot('./__goldens__/noShowMonth-2026-09.golden.txt');
    await expect(`${world.calls.join('\n')}\n`).toMatchFileSnapshot(
      './__goldens__/noShowMonth-2026-09-calls.golden.txt',
    );
  });
});
