import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boundedWait } from '../timeout';

describe('boundedWait', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns the value and leaves no timer behind', async () => {
    await expect(boundedWait(Promise.resolve(5), 1000)).resolves.toBe(5);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('gives up on a promise that never settles', async () => {
    const p = boundedWait(new Promise<number>(() => undefined), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(p).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('passes a rejection on and clears the timer', async () => {
    await expect(boundedWait(Promise.reject(new Error('x')), 1000)).rejects.toThrow('x');
    expect(vi.getTimerCount()).toBe(0);
  });
});
