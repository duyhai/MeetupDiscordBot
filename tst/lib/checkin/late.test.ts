import { describe, expect, it } from 'vitest';

import {
  canRemoveLate,
  isLateCorrection,
  lateAnswers,
  lateMark,
} from '../../../src/lib/checkin/late.js';
import type { CheckinMark } from '../../../src/lib/checkin/types.js';
import {
  ALL_MARKS,
  DAY,
  END,
  HOST_ID,
  HOUR,
  MID_MARKS,
  PEOPLE,
  START,
  idOf,
  sampleEvent,
  sampleView,
} from '../../web/host/checkinFakes.js';

// Who and what leadership may still correct. Invented people only.

const LEADER = '8001';
const BAO = idOf('Bao');
const CLOSED = new Date(END.getTime() + 8 * DAY);
const withoutBao = sampleEvent({ going: PEOPLE.filter((n) => n !== 'Bao') });

describe('what only leadership may correct', () => {
  it('nothing about someone on the list while hosts can still mark them', () => {
    for (const now of [START, new Date(END.getTime() + HOUR)]) {
      const view = sampleView({ marks: ALL_MARKS, now });
      expect(lateMark(view, BAO)).toBeUndefined();
      expect(lateAnswers(view, BAO, LEADER)).toEqual([]);
      expect(canRemoveLate(view, BAO, LEADER)).toBe(false);
    }
  });

  it('after closing: every mark that is there, to Here or No-show, and none is taken away', () => {
    const view = sampleView({ marks: MID_MARKS, now: CLOSED });
    expect(lateMark(view, BAO)?.name).toBe('Sample Bao');
    for (const name of ['Bao', 'Ana', 'Kai', 'Linh'] as const) {
      // Never a photo answer, also where the photo question was asked.
      expect(lateAnswers(view, idOf(name), LEADER)).toEqual([
        'here',
        'no-show',
      ]);
      expect(canRemoveLate(view, idOf(name), LEADER)).toBe(false);
    }
  });

  it('after closing: nobody gets a first mark', () => {
    const view = sampleView({ marks: MID_MARKS, now: CLOSED });
    expect(lateAnswers(view, idOf('Jun'), LEADER)).toEqual([]);
    expect(lateAnswers(view, '1999', LEADER)).toEqual([]);
  });

  it.each([
    ['during the event', START],
    ['after it', new Date(END.getTime() + HOUR)],
    ['after closing', CLOSED],
  ])('someone who left the list, %s: changed or taken away', (_when, now) => {
    const view = sampleView({ event: withoutBao, marks: ALL_MARKS, now });
    expect(lateAnswers(view, BAO, LEADER)).toEqual(['here', 'no-show']);
    expect(canRemoveLate(view, BAO, LEADER)).toBe(true);
  });

  it('nothing before check-in opens', () => {
    const view = sampleView({
      event: withoutBao,
      marks: ALL_MARKS,
      now: new Date(START.getTime() - 2 * HOUR),
    });
    expect(lateMark(view, BAO)).toBeUndefined();
  });

  it('never their own mark', () => {
    const closed = sampleView({ marks: ALL_MARKS, now: CLOSED });
    expect(lateAnswers(closed, BAO, BAO)).toEqual([]);
    const left = sampleView({ event: withoutBao, marks: ALL_MARKS });
    expect(lateAnswers(left, BAO, BAO)).toEqual([]);
    expect(canRemoveLate(left, BAO, BAO)).toBe(false);
  });

  it('a late correction is a mark made once check-in had closed', () => {
    const view = sampleView({ now: CLOSED });
    const at = (markedAt: Date): CheckinMark => ({
      eventId: '900',
      memberId: BAO,
      answer: 'here',
      markedBy: HOST_ID,
      markedAt,
    });
    expect(isLateCorrection(view, at(view.closesAt))).toBe(true);
    expect(
      isLateCorrection(view, at(new Date(view.closesAt.getTime() - 1))),
    ).toBe(false);
    expect(isLateCorrection(view, null)).toBe(false);
  });
});
