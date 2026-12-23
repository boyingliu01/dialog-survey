import { describe, expect, it } from 'vitest';
import { ProcessMutex, UserLockRegistry } from '../src/utils/user-lock.js';

describe('M1b shared user lock and retention mutex', () => {
  it('serializes work per user while allowing other users independently', async () => {
    const locks = new UserLockRegistry();
    const events: string[] = [];
    let released = false;
    const first = locks.run('user-a', async () => {
      events.push('a-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      released = true;
      events.push('a-end');
    });
    const second = locks.run('user-a', async () => {
      expect(released).toBe(true);
      events.push('a2');
    });
    const other = locks.run('user-b', async () => {
      expect(released).toBe(false);
      events.push('b');
    });
    await Promise.all([first, second, other]);
    expect(events[0]).toBe('a-start');
    expect(events.indexOf('a-end')).toBeLessThan(events.indexOf('a2'));
    expect(events).toContain('b');
  });

  it('serializes exclusive retention work', async () => {
    const mutex = new ProcessMutex();
    const sequence: number[] = [];
    let active = 0;
    let max = 0;
    const run = (n: number) =>
      mutex.runExclusive(async () => {
        active++;
        max = Math.max(max, active);
        sequence.push(n);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
      });
    await Promise.all([run(1), run(2)]);
    expect(sequence).toEqual([1, 2]);
    expect(max).toBe(1);
  });
});
