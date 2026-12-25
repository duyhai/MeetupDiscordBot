import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OneAtATime } from '../../src/util/oneAtATime.js';

/** Work that ends when it is told to. */
function job(name: string, started: string[]) {
  let end: () => void;
  const done = new Promise<void>((resolve) => {
    end = resolve;
  });
  return {
    end: () => end(),
    run: vi.fn(async () => {
      started.push(name);
      await done;
      return name;
    }),
  };
}

describe('one at a time', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts each only when the one before has ended, in order, also after a failure', async () => {
    const turns = new OneAtATime(1000);
    const started: string[] = [];
    const [a, c] = [job('a', started), job('c', started)];
    const first = turns.run(a.run);
    const second = turns.run(async () => {
      started.push('b');
      throw new Error('made up');
    });
    second.catch(() => undefined);
    const third = turns.run(c.run);
    await vi.advanceTimersByTimeAsync(10);
    expect(started).toEqual(['a']);
    a.end();
    expect(await first).toBe('a');
    await expect(second).rejects.toThrow('made up');
    c.end();
    expect(await third).toBe('c');
    expect(started).toEqual(['a', 'b', 'c']);
  });

  it('one that waited too long never starts, and lets nobody past the one under way', async () => {
    const turns = new OneAtATime(1000);
    const started: string[] = [];
    const [a, b, c] = ['a', 'b', 'c'].map((name) => job(name, started));
    const first = turns.run(a.run);
    const second = turns.run(b.run);
    second.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(600);
    const third = turns.run(c.run);
    await vi.advanceTimersByTimeAsync(500);
    await expect(second).rejects.toThrow('1000 ms');
    expect(started).toEqual(['a']);
    a.end();
    await first;
    c.end();
    expect(await third).toBe('c');
    expect(b.run).not.toHaveBeenCalled();
  });
});
