import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  orNothing,
  PictureTime,
  withinPictureTime,
} from '../../../src/lib/alertPhotos/time.js';

const never = () => new Promise<never>(() => undefined);

describe('withinPictureTime', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('gives what was made', async () => {
    expect(await withinPictureTime(3000, async () => 'made')).toBe('made');
  });

  it('gives nothing when the work fails', async () => {
    const work = async () => {
      throw new Error('broken');
    };
    expect(await withinPictureTime(3000, work)).toBeUndefined();
  });

  it('starts nothing with under a second left', async () => {
    const work = vi.fn(async () => 'made');
    expect(await withinPictureTime(999, work)).toBeUndefined();
    expect(await withinPictureTime(-5, work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
  });

  it('gives up on work that hangs when its time is over, not later', async () => {
    let done = false;
    const made = withinPictureTime(3000, never).then((value) => {
      done = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(await made).toBeUndefined();
  });

  it('work left behind stops at its next step', async () => {
    let time: PictureTime | undefined;
    const made = withinPictureTime(3000, (given) => {
      time = given;
      return never();
    });
    await vi.advanceTimersByTimeAsync(3000);
    await made;
    expect(() => time?.check()).toThrow();
    expect(() => time?.stepSeconds()).toThrow();
    expect(time?.leftMs()).toBe(0);
  });

  it('no step may outlast the time that is left', async () => {
    const seen: number[] = [];
    const made = withinPictureTime(3000, async (time) => {
      seen.push(time.stepSeconds());
      await vi.advanceTimersByTimeAsync(1500);
      seen.push(time.stepSeconds());
      await vi.advanceTimersByTimeAsync(600);
      seen.push(time.stepSeconds());
      return 'made';
    });
    expect(await made).toBeUndefined();
    expect(seen).toEqual([2, 1]);
  });

  it('makes one alert’s pictures at a time, and a hung one holds nobody up for long', async () => {
    const order: string[] = [];
    const first = withinPictureTime(3000, () => {
      order.push('first');
      return never();
    });
    const second = withinPictureTime(5000, async () => {
      order.push('second');
      return 'second';
    });
    await vi.advanceTimersByTimeAsync(2900);
    expect(order).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toBeUndefined();
    expect(await second).toBe('second');
  });
});

describe('orNothing', () => {
  it('tells nothing found from a failed read', async () => {
    expect(await orNothing('x', async () => undefined)).toEqual({
      value: undefined,
      failed: false,
    });
    const broken = async () => {
      throw new Error('db down');
    };
    expect(await orNothing('x', broken)).toEqual({ failed: true });
  });
});
